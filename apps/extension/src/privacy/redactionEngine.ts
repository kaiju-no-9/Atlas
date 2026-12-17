import type { BoundingBox } from "../perception/privacyTypes.ts";

export interface RedactionResult {
  success: true;
  maskedCount: number;
  boxes: BoundingBox[];
}

const MASK_PADDING_PX = 8;
const MAX_BOXES = 5000;

function validateBox(box: BoundingBox): boolean {
  return [box.x, box.y, box.width, box.height].every(Number.isFinite)
    && box.width > 0 && box.height > 0;
}

function intersectsOrTouches(a: BoundingBox, b: BoundingBox): boolean {
  return a.x <= b.x + b.width && b.x <= a.x + a.width
    && a.y <= b.y + b.height && b.y <= a.y + a.height;
}

function union(a: BoundingBox, b: BoundingBox): BoundingBox {
  const left = Math.min(a.x, b.x);
  const top = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export class RedactionEngine {
  static mergeBoundingBoxes(boxes: BoundingBox[], padding = MASK_PADDING_PX): BoundingBox[] {
    if (boxes.length > MAX_BOXES || !Number.isFinite(padding) || padding < 0 || padding > 64) {
      throw new Error("REDACTION_INVALID_INPUT");
    }
    const pending = boxes.map((box) => {
      if (!validateBox(box)) throw new Error("REDACTION_INVALID_BOX");
      return {
        x: box.x - padding,
        y: box.y - padding,
        width: box.width + padding * 2,
        height: box.height + padding * 2,
      };
    });
    const merged: BoundingBox[] = [];
    while (pending.length > 0) {
      let current = pending.pop();
      if (!current) break;
      let didMerge = true;
      while (didMerge) {
        didMerge = false;
        for (let index = pending.length - 1; index >= 0; index -= 1) {
          const candidate = pending[index];
          if (candidate && intersectsOrTouches(current, candidate)) {
            current = union(current, candidate);
            pending.splice(index, 1);
            didMerge = true;
          }
        }
      }
      merged.push(current);
    }
    return merged;
  }

  static applyOpaqueMasks(canvas: HTMLCanvasElement, detectedRegions: BoundingBox[]): RedactionResult {
    if (!Number.isInteger(canvas.width) || !Number.isInteger(canvas.height) || canvas.width < 1 || canvas.height < 1) {
      throw new Error("REDACTION_INVALID_CANVAS");
    }
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("REDACTION_CANVAS_UNAVAILABLE");
    const mergedBoxes = this.mergeBoundingBoxes(detectedRegions);
    context.save();
    try {
      context.fillStyle = "#000000";
      for (const box of mergedBoxes) {
        const left = Math.max(0, Math.floor(box.x));
        const top = Math.max(0, Math.floor(box.y));
        const right = Math.min(canvas.width, Math.ceil(box.x + box.width));
        const bottom = Math.min(canvas.height, Math.ceil(box.y + box.height));
        if (right <= left || bottom <= top) throw new Error("REDACTION_BOX_OUTSIDE_IMAGE");
        context.fillRect(left, top, right - left, bottom - top);

        // Read back representative pixels after drawing to prove the mask is burned in.
        const samplePoints = [
          [left, top],
          [right - 1, top],
          [left, bottom - 1],
          [right - 1, bottom - 1],
          [Math.floor((left + right - 1) / 2), Math.floor((top + bottom - 1) / 2)],
        ];
        for (const [x, y] of samplePoints) {
          if (x === undefined || y === undefined) throw new Error("REDACTION_AUDIT_FAILED");
          const pixel = context.getImageData(x, y, 1, 1).data;
          if (pixel[0] !== 0 || pixel[1] !== 0 || pixel[2] !== 0 || pixel[3] !== 255) {
            throw new Error("REDACTION_AUDIT_FAILED");
          }
        }
      }
      return { success: true, maskedCount: mergedBoxes.length, boxes: mergedBoxes };
    } finally {
      context.restore();
    }
  }
}
