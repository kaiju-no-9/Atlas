import { RedactionEngine } from "../../src/privacy/redactionEngine.ts";
import type { OffscreenVisualRequest, RedactedPreview, BoundingBox } from "../../src/perception/privacyTypes.ts";
import { scanImageForSensitiveText } from "./ocrProcessor.ts";

const MAX_IMAGE_PIXELS = 16_000_000;
const MAX_OUTPUT_DATA_URL_LENGTH = 12_000_000;

function validateRequest(request: OffscreenVisualRequest): void {
  if (request.type !== "PROCESS_VISUAL_CAPTURE" || !request.rawDataUrl.startsWith("data:image/png;base64,")) {
    throw new Error("VISUAL_INPUT_INVALID");
  }
  if (request.rawDataUrl.length > 32_000_000 || request.sensitiveBoxes.length > 5000) {
    throw new Error("VISUAL_INPUT_TOO_LARGE");
  }
  if (![request.viewport.width, request.viewport.height, request.viewport.devicePixelRatio].every(Number.isFinite)
    || request.viewport.width < 1 || request.viewport.height < 1
    || request.viewport.devicePixelRatio <= 0) {
    throw new Error("VISUAL_VIEWPORT_INVALID");
  }
}

function resolveCrop(request: OffscreenVisualRequest, image: HTMLImageElement, scaleX: number, scaleY: number): BoundingBox {
  const target = request.cropToBoundingBox;
  if (!target) return { x: 0, y: 0, width: image.naturalWidth, height: image.naturalHeight };
  if (![target.x, target.y, target.width, target.height].every(Number.isFinite) || target.width <= 0 || target.height <= 0) {
    throw new Error("VISUAL_CROP_INVALID");
  }
  const padding = request.paddingPx ?? 40;
  if (!Number.isFinite(padding) || padding < 0 || padding > 256) throw new Error("VISUAL_CROP_INVALID");
  const left = Math.max(0, Math.floor(target.x * scaleX - padding * scaleX));
  const top = Math.max(0, Math.floor(target.y * scaleY - padding * scaleY));
  const right = Math.min(image.naturalWidth, Math.ceil((target.x + target.width) * scaleX + padding * scaleX));
  const bottom = Math.min(image.naturalHeight, Math.ceil((target.y + target.height) * scaleY + padding * scaleY));
  if (right <= left || bottom <= top) throw new Error("VISUAL_CROP_OUTSIDE_VIEWPORT");
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function loadImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("VISUAL_IMAGE_DECODE_FAILED"));
    image.src = dataUrl;
  });
}

export async function processVisualCapture(request: OffscreenVisualRequest): Promise<RedactedPreview> {
  validateRequest(request);
  let temporaryRawDataUrl = request.rawDataUrl;
  request.rawDataUrl = "";
  let image: HTMLImageElement;
  try {
    image = await loadImage(temporaryRawDataUrl);
  } finally {
    temporaryRawDataUrl = "";
  }
  if (image.naturalWidth < 1 || image.naturalHeight < 1 || image.naturalWidth * image.naturalHeight > MAX_IMAGE_PIXELS) {
    throw new Error("VISUAL_IMAGE_DIMENSIONS_INVALID");
  }
  const scaleX = image.naturalWidth / request.viewport.width;
  const scaleY = image.naturalHeight / request.viewport.height;
  const cropRect = resolveCrop(request, image, scaleX, scaleY);
  const canvas = document.createElement("canvas");
  canvas.width = cropRect.width;
  canvas.height = cropRect.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("VISUAL_CANVAS_UNAVAILABLE");
  context.drawImage(image, cropRect.x, cropRect.y, cropRect.width, cropRect.height, 0, 0, cropRect.width, cropRect.height);
  // Force a read before OCR so a tainted or inaccessible canvas fails closed.
  context.getImageData(0, 0, canvas.width, canvas.height);
  const ocrRegions = await scanImageForSensitiveText(canvas);
  const domRegions = request.sensitiveBoxes.map((box): BoundingBox => ({
    x: box.x * scaleX - cropRect.x,
    y: box.y * scaleY - cropRect.y,
    width: box.width * scaleX,
    height: box.height * scaleY,
  })).filter((box) => box.x + box.width > 0 && box.y + box.height > 0 && box.x < canvas.width && box.y < canvas.height);
  const redaction = RedactionEngine.applyOpaqueMasks(canvas, [
    ...ocrRegions.map((region) => region.box),
    ...domRegions,
  ]);
  const dataUrl = canvas.toDataURL("image/png");
  if (!dataUrl.startsWith("data:image/png;base64,") || dataUrl.length > MAX_OUTPUT_DATA_URL_LENGTH) {
    throw new Error("VISUAL_EXPORT_AUDIT_FAILED");
  }
  return {
    dataUrl,
    metadata: {
      captureId: crypto.randomUUID(),
      tabId: request.tabId,
      url: request.url,
      origin: new URL(request.url).origin,
      timestamp: Date.now(),
      viewportDimensions: request.viewport,
      cropRect,
      isMasked: true,
      maskCount: redaction.maskedCount,
      detectionCount: ocrRegions.length + domRegions.length,
    },
  };
}
