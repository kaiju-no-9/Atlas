export type PerceptionConfidence = "HIGH" | "MEDIUM" | "LOW";

export interface PerceptionResolution {
  confidence: PerceptionConfidence;
  targetId: string;
  actionPermittedWithoutApproval: boolean;
  explanation: string;
}

export interface PerceptionTargetEvidence {
  targetId: string;
  domElementAvailable: boolean;
  hasAccessibleName: boolean;
  visualGroundingConfidence: number;
  actionTier: number;
}

export class PerceptionResolver {
  static resolveTarget(evidence: PerceptionTargetEvidence): PerceptionResolution {
    if (!Number.isFinite(evidence.visualGroundingConfidence) || evidence.visualGroundingConfidence < 0
      || evidence.visualGroundingConfidence > 1 || !Number.isInteger(evidence.actionTier) || evidence.actionTier < 0) {
      throw new Error("PERCEPTION_EVIDENCE_INVALID");
    }
    if (evidence.domElementAvailable && evidence.hasAccessibleName) {
      return {
        confidence: "HIGH",
        targetId: evidence.targetId,
        actionPermittedWithoutApproval: evidence.actionTier <= 1,
        explanation: "Target is grounded in a named DOM element.",
      };
    }
    if (!evidence.domElementAvailable || evidence.visualGroundingConfidence < 0.75) {
      return {
        confidence: "LOW",
        targetId: evidence.targetId,
        actionPermittedWithoutApproval: false,
        explanation: "Visual-only or low-confidence targets require user approval.",
      };
    }
    return {
      confidence: "MEDIUM",
      targetId: evidence.targetId,
      actionPermittedWithoutApproval: evidence.actionTier === 0,
      explanation: "Visual evidence is corroborated but still requires approval for actions.",
    };
  }
}
