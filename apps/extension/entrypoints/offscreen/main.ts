import { processVisualCapture } from "./offscreenProcessor.ts";
import type { OffscreenVisualRequest } from "../../src/perception/privacyTypes.ts";

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("background.js")
    || typeof message !== "object" || message === null
    || !("type" in message) || message.type !== "PROCESS_VISUAL_CAPTURE") return false;
  void processVisualCapture(message as OffscreenVisualRequest)
    .then((preview) => sendResponse({ success: true, data: preview }))
    .catch(() => sendResponse({ success: false, error: "Local OCR or bitmap redaction could not verify the screenshot." }));
  return true;
});
