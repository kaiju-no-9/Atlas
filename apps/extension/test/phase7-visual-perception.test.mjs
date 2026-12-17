import assert from "node:assert/strict";
import { test } from "node:test";
import { detectSensitiveRegions } from "../entrypoints/offscreen/ocrProcessor.ts";
import { RedactionEngine } from "../src/privacy/redactionEngine.ts";
import { PerceptionResolver } from "../src/perception/perceptionResolver.ts";
import { ScreenshotCaptureService } from "../src/perception/screenshotCapture.ts";

const line = (text, confidence = 96, x0 = 10) => ({ text, confidence, bbox: { x0, y0: 12, x1: x0 + 120, y1: 30 } });

test("local OCR pattern pass detects synthetic email, phone, card, API key, and SSN cases", () => {
  const samples = [
    ["email", ["jane.doe@example.com", "support+atlas@example.co", "a_b-2@sub.example.org"]],
    ["phone", ["+1 (415) 555-0132", "415.555.0199", "(212) 555 0100", "+44 20 7123 4567"]],
    ["credit_card", ["4111 1111 1111 1111", "4111-1111-1111-1111", "378282246310005"]],
    ["api_key", ["sk-1234567890abcdef123456", "ghp_123456789012345678901234", "AIza123456789012345678901234567890"]],
    ["ssn", ["123-45-6789", "987-65-4321", "111-22-3333"]],
  ];
  let checks = 0;
  for (const [expectedType, values] of samples) {
    for (const value of values) {
      const detections = detectSensitiveRegions([line(`Private value: ${value}`)]);
      assert.ok(detections.some((region) => region.type === expectedType), `${expectedType} should be detected in ${value}`);
      checks += 1;
    }
  }
  assert.equal(checks, 16);
  assert.throws(() => detectSensitiveRegions([]), /OCR_CONFIDENCE_TOO_LOW/);
  assert.throws(() => detectSensitiveRegions([line("possibly sensitive text", 40)]), /OCR_CONFIDENCE_TOO_LOW/);
});

test("redaction expands and merges touching regions, then audits burned black pixels", () => {
  const pixels = new Uint8ClampedArray(20 * 20 * 4).fill(255);
  const context = {
    save() {}, restore() {}, fillStyle: "",
    fillRect(x, y, width, height) {
      for (let row = y; row < y + height; row += 1) for (let col = x; col < x + width; col += 1) {
        const index = (row * 20 + col) * 4;
        pixels[index] = pixels[index + 1] = pixels[index + 2] = 0;
        pixels[index + 3] = 255;
      }
    },
    getImageData(x, y) { const index = (y * 20 + x) * 4; return { data: pixels.slice(index, index + 4) }; },
  };
  const canvas = { width: 20, height: 20, getContext: () => context };
  const result = RedactionEngine.applyOpaqueMasks(canvas, [
    { x: 2, y: 2, width: 3, height: 4 },
    { x: 6, y: 3, width: 3, height: 4 },
  ]);
  assert.equal(result.success, true);
  assert.equal(result.maskedCount, 1);
  assert.deepEqual([...pixels.slice((2 * 20 + 2) * 4, (2 * 20 + 2) * 4 + 4)], [0, 0, 0, 255]);
  assert.throws(() => RedactionEngine.applyOpaqueMasks(canvas, [{ x: 1, y: 1, width: Number.NaN, height: 2 }]), /REDACTION_INVALID_BOX/);
});

test("visual-only low-confidence targets always require approval", () => {
  const low = PerceptionResolver.resolveTarget({ targetId: "visual-1", domElementAvailable: false, hasAccessibleName: false, visualGroundingConfidence: 0.99, actionTier: 0 });
  assert.equal(low.confidence, "LOW");
  assert.equal(low.actionPermittedWithoutApproval, false);
  const medium = PerceptionResolver.resolveTarget({ targetId: "hybrid-1", domElementAvailable: true, hasAccessibleName: false, visualGroundingConfidence: 0.8, actionTier: 1 });
  assert.equal(medium.actionPermittedWithoutApproval, false);
  const named = PerceptionResolver.resolveTarget({ targetId: "dom-1", domElementAvailable: true, hasAccessibleName: true, visualGroundingConfidence: 0, actionTier: 1 });
  assert.equal(named.confidence, "HIGH");
  assert.equal(named.actionPermittedWithoutApproval, true);
});

test("restricted-origin screenshot gate blocks before the browser capture API", async () => {
  let screenshotCalls = 0;
  globalThis.chrome = {
    tabs: { query: async () => [{ id: 3, windowId: 1, url: "https://login.accounts.google.com/", active: true }] },
    scripting: { executeScript: async () => [{ result: { width: 1280, height: 800, devicePixelRatio: 2, boxes: [] } }] },
  };
  chrome.tabs.captureVisibleTab = async () => { screenshotCalls += 1; return "data:image/png;base64,raw"; };
  const service = new ScreenshotCaptureService({ getSettings: async () => ({
    enableVisualPerception: true, enableLocalOcrRedaction: true,
    restrictedDomains: ["accounts.google.com"],
  }) });
  await assert.rejects(service.captureRedactedPreview(), /restricted site/);
  assert.equal(screenshotCalls, 0);
});

test("OCR or redaction failure discards raw screenshots without returning image data", async () => {
  const rawSecret = "data:image/png;base64,raw-sensitive-pixels";
  let sentRawCapture = false;
  globalThis.chrome = {
    tabs: {
      query: async () => [{ id: 7, windowId: 2, url: "https://example.org/form", active: true }],
      captureVisibleTab: async () => rawSecret,
    },
    scripting: { executeScript: async () => [{ result: { width: 800, height: 600, devicePixelRatio: 2, boxes: [] } }] },
    offscreen: { hasDocument: async () => true },
    runtime: { sendMessage: async (request) => {
      sentRawCapture = request.rawDataUrl === rawSecret;
      return { success: false, error: "OCR failure" };
    } },
  };
  const service = new ScreenshotCaptureService({ getSettings: async () => ({
    enableVisualPerception: true, enableLocalOcrRedaction: true, restrictedDomains: [],
  }) });
  await assert.rejects(service.captureRedactedPreview(), (error) => {
    assert.match(error.message, /screenshot was discarded/);
    assert.equal(error.message.includes(rawSecret), false);
    return true;
  });
  assert.equal(sentRawCapture, true);
});
