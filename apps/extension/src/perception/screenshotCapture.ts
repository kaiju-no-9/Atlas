import { RuntimeResponseSchema } from "../../../../packages/contracts/src/messages.ts";
import type { StorageRepository } from "../storage/StorageRepository.ts";
import type { BoundingBox, OffscreenVisualRequest, RedactedPreview } from "./privacyTypes.ts";

interface PageGeometry {
  width: number;
  height: number;
  devicePixelRatio: number;
  boxes: BoundingBox[];
  targetBox?: BoundingBox;
}

function collectSensitiveGeometry(): PageGeometry {
  const viewport = { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio || 1 };
  const boxes: BoundingBox[] = [];
  const sensitiveName = /password|passcode|secret|token|credential|authorization|credit.?card|card.?number|cvv|cvc|ssn|social.?security|one.?time.?code|otp|email/iu;
  const visited = new Set<Document | ShadowRoot>();
  const scan = (root: Document | ShadowRoot) => {
    if (visited.has(root)) return;
    visited.add(root);
    for (const element of root.querySelectorAll("input, textarea, [contenteditable='true']")) {
      const field = element as HTMLInputElement | HTMLTextAreaElement;
      const autocomplete = field.getAttribute("autocomplete") ?? "";
      const identity = [field.getAttribute("name"), field.id, field.getAttribute("aria-label"), autocomplete].join(" ");
      const type = field instanceof HTMLInputElement ? field.type.toLowerCase() : "";
      const shouldMask = type === "password" || type === "email" || type === "tel"
        || /(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-name)/iu.test(autocomplete)
        || sensitiveName.test(identity);
      if (shouldMask) {
        const rect = element.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < viewport.height && rect.left < viewport.width) {
          boxes.push({ x: rect.left, y: rect.top, width: rect.width, height: rect.height });
        }
      }
      if (element.shadowRoot) scan(element.shadowRoot);
    }
  };
  scan(document);
  const active = document.activeElement;
  let targetBox: BoundingBox | undefined;
  if (active && active !== document.body && active !== document.documentElement) {
    const rect = active.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < viewport.height && rect.left < viewport.width) {
      targetBox = { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    }
  }
  return { ...viewport, boxes, ...(targetBox ? { targetBox } : {}) };
}

let offscreenCreation: Promise<void> | null = null;

async function ensureOffscreenDocument(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  if (!offscreenCreation) {
    offscreenCreation = chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: [chrome.offscreen.Reason.BLOBS, chrome.offscreen.Reason.WORKERS],
      justification: "Run local OCR and burn privacy masks into a temporary screenshot before the preview is returned.",
    }).finally(() => { offscreenCreation = null; });
  }
  await offscreenCreation;
}

export class ScreenshotCaptureService {
  private readonly storage: StorageRepository;

  constructor(storage: StorageRepository) {
    this.storage = storage;
  }

  async captureRedactedPreview(): Promise<RedactedPreview> {
    const settings = await this.storage.getSettings();
    if (!settings.enableVisualPerception) throw new Error("Enable visual perception in Settings before capturing a preview.");
    if (!settings.enableLocalOcrRedaction) throw new Error("Local OCR and redaction must be enabled before capturing a preview.");
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id || tab.windowId === undefined || !tab.url) throw new Error("No capturable active tab is available.");
    let parsedUrl: URL;
    try { parsedUrl = new URL(tab.url); } catch { throw new Error("This page cannot be captured."); }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") throw new Error("This browser page cannot be captured.");
    if (settings.restrictedDomains.some((domain) => parsedUrl.hostname === domain || parsedUrl.hostname.endsWith(`.${domain}`))) {
      throw new Error("Visual capture is blocked on this restricted site.");
    }

    let geometry: PageGeometry;
    let rawDataUrl: string;
    try {
      const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: collectSensitiveGeometry });
      geometry = result?.result as PageGeometry;
      if (!geometry || !Number.isFinite(geometry.width) || !Number.isFinite(geometry.height)
        || geometry.width < 1 || geometry.height < 1 || !Array.isArray(geometry.boxes)) {
        throw new Error("GEOMETRY_UNAVAILABLE");
      }
      rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
      if (!rawDataUrl.startsWith("data:image/png;base64,") || rawDataUrl.length > 32_000_000) {
        rawDataUrl = "";
        throw new Error("CAPTURE_TOO_LARGE");
      }
    } catch {
      throw new Error("Screenshot capture or local sensitive-field mapping failed; no image was retained.");
    }
    const [stillActive] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (stillActive?.id !== tab.id || stillActive.url !== tab.url) {
      throw new Error("The active page changed during capture; the screenshot was discarded.");
    }

    const request: OffscreenVisualRequest = {
      type: "PROCESS_VISUAL_CAPTURE",
      rawDataUrl,
      viewport: { width: geometry.width, height: geometry.height, devicePixelRatio: geometry.devicePixelRatio },
      sensitiveBoxes: geometry.boxes,
      tabId: tab.id,
      url: tab.url,
      ...(geometry.targetBox ? { cropToBoundingBox: geometry.targetBox, paddingPx: 40 } : {}),
    };
    try {
      await ensureOffscreenDocument();
      const response = RuntimeResponseSchema.parse(await chrome.runtime.sendMessage(request));
      if (!response.success || typeof response.data !== "object" || response.data === null) throw new Error("OFFSCREEN_PROCESSING_FAILED");
      const result = response.data as RedactedPreview;
      if (result.metadata?.isMasked !== true || result.metadata.tabId !== tab.id
        || result.metadata.url !== tab.url || result.metadata.origin !== parsedUrl.origin
        || !result.dataUrl?.startsWith("data:image/png;base64,") || result.dataUrl.length > 12_000_000) {
        throw new Error("OFFSCREEN_AUDIT_FAILED");
      }
      return result;
    } catch {
      throw new Error("Local OCR or redaction could not verify this capture. The screenshot was discarded; DOM-only mode remains available.");
    } finally {
      // The raw screenshot exists only for this request and is never persisted or logged.
      request.rawDataUrl = "";
      rawDataUrl = "";
    }
  }
}
