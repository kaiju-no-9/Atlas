import Tesseract from "tesseract.js";
import type { BoundingBox, DetectedSensitiveRegion, SensitiveRegionType } from "../../src/perception/privacyTypes.ts";

const MIN_LINE_CONFIDENCE = 60;
const PII_PATTERNS: Array<{ type: SensitiveRegionType; test: (text: string) => boolean }> = [
  { type: "email", test: (text) => /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/iu.test(text) },
  { type: "phone", test: (text) => /(?<!\w)(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?)\d{3,4}[\s.-]?\d{3,4}(?!\w)/u.test(text) },
  { type: "credit_card", test: (text) => {
    const digits = text.replace(/\D/gu, "");
    return /(?:\d[ -]?){13,19}/u.test(text) && digits.length >= 13 && digits.length <= 19;
  } },
  { type: "api_key", test: (text) => /(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16})/u.test(text) },
  { type: "ssn", test: (text) => /\b\d{3}-\d{2}-\d{4}\b/u.test(text) },
];

export function detectSensitiveRegions(lines: Array<{ text: string; confidence: number; bbox: { x0: number; y0: number; x1: number; y1: number } }>): DetectedSensitiveRegion[] {
  const visibleLines = lines.filter((line) => line.text.trim().length > 0);
  if (visibleLines.length === 0 || visibleLines.some((line) => !Number.isFinite(line.confidence) || line.confidence < MIN_LINE_CONFIDENCE)) {
    throw new Error("OCR_CONFIDENCE_TOO_LOW");
  }
  const regions: DetectedSensitiveRegion[] = [];
  for (const line of visibleLines) {
    const box: BoundingBox = {
      x: line.bbox.x0,
      y: line.bbox.y0,
      width: line.bbox.x1 - line.bbox.x0,
      height: line.bbox.y1 - line.bbox.y0,
    };
    if (![box.x, box.y, box.width, box.height].every(Number.isFinite) || box.width <= 0 || box.height <= 0) {
      throw new Error("OCR_INVALID_BOUNDS");
    }
    for (const pattern of PII_PATTERNS) {
      if (pattern.test(line.text)) regions.push({ type: pattern.type, box, confidence: line.confidence / 100 });
    }
  }
  return regions;
}

function extensionAsset(path: string): string {
  const runtime = globalThis.chrome?.runtime;
  if (!runtime?.getURL) throw new Error("OCR_EXTENSION_ASSETS_UNAVAILABLE");
  return runtime.getURL(path);
}

export async function scanImageForSensitiveText(image: HTMLCanvasElement): Promise<DetectedSensitiveRegion[]> {
  if (image.width < 1 || image.height < 1) throw new Error("OCR_INVALID_IMAGE");
  const worker = await Tesseract.createWorker("eng", Tesseract.OEM.LSTM_ONLY, {
    workerPath: extensionAsset("tesseract/worker.min.js"),
    corePath: extensionAsset("tesseract/tesseract-core.wasm.js"),
    langPath: extensionAsset("tesseract/"),
    gzip: true,
    workerBlobURL: false,
    cacheMethod: "none",
    logger: () => undefined,
  });
  try {
    const result = await worker.recognize(image, {}, { blocks: true });
    const lines = (result.data.blocks ?? []).flatMap((block) => block.paragraphs.flatMap((paragraph) => paragraph.lines));
    return detectSensitiveRegions(lines);
  } catch {
    // Never include OCR text or worker errors in extension diagnostics.
    throw new Error("LOCAL_OCR_FAILED");
  } finally {
    await worker.terminate().catch(() => undefined);
  }
}
