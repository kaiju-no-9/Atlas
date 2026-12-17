export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SensitiveRegionType = "email" | "phone" | "credit_card" | "api_key" | "password_field" | "ssn";

export interface DetectedSensitiveRegion {
  type: SensitiveRegionType;
  box: BoundingBox;
  confidence: number;
}

export interface ScreenshotMetadata {
  captureId: string;
  tabId: number;
  url: string;
  origin: string;
  timestamp: number;
  viewportDimensions: { width: number; height: number; devicePixelRatio: number };
  cropRect: BoundingBox;
  isMasked: true;
  maskCount: number;
  detectionCount: number;
}

export interface RedactedPreview {
  dataUrl: string;
  metadata: ScreenshotMetadata;
}

export interface OffscreenVisualRequest {
  type: "PROCESS_VISUAL_CAPTURE";
  rawDataUrl: string;
  viewport: { width: number; height: number; devicePixelRatio: number };
  sensitiveBoxes: BoundingBox[];
  tabId: number;
  url: string;
  cropToBoundingBox?: BoundingBox;
  paddingPx?: number;
}

export interface OffscreenVisualResponse {
  success: true;
  preview: RedactedPreview;
}
