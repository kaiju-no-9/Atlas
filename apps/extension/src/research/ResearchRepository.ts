import { WriteQueue } from "../storage/WriteQueue.ts";
import {
  EvidenceAuditTrailSchema, EvidenceLedger, ResearchQualityMetricsSchema,
  type EvidenceAuditTrail, type ResearchQualityMetrics,
} from "../agent/evidence.ts";

const ledgerKey = (taskId: string) => `atlas_research_ledger_${taskId}`;
const metricsKey = (taskId: string) => `atlas_research_metrics_${taskId}`;

/** Trusted extension storage for bounded, append-only research evidence. */
export class ResearchRepository {
  private readonly writes = new WriteQueue();

  async getLedger(taskId: string): Promise<EvidenceLedger> {
    const key = ledgerKey(taskId);
    const stored = await chrome.storage.local.get(key);
    const parsed = EvidenceAuditTrailSchema.safeParse(stored[key]);
    if (!parsed.success) {
      if (stored[key] !== undefined) throw new Error("The persisted research evidence ledger is invalid.");
      return new EvidenceLedger(taskId);
    }
    if (parsed.data.taskId !== taskId) throw new Error("The persisted evidence ledger belongs to a different task.");
    return EvidenceLedger.fromAuditTrail(parsed.data);
  }

  async getAuditTrail(taskId: string): Promise<EvidenceAuditTrail | null> {
    const key = ledgerKey(taskId);
    const stored = await chrome.storage.local.get(key);
    const parsed = EvidenceAuditTrailSchema.safeParse(stored[key]);
    if (!parsed.success) {
      if (stored[key] !== undefined) throw new Error("The persisted research evidence ledger is invalid.");
      return null;
    }
    if (parsed.data.taskId !== taskId) throw new Error("The persisted evidence ledger belongs to a different task.");
    return parsed.data;
  }

  async saveLedger(ledger: EvidenceLedger): Promise<EvidenceAuditTrail> {
    const trail = EvidenceAuditTrailSchema.parse(ledger.exportAuditTrail());
    const key = ledgerKey(trail.taskId);
    return this.writes.run(key, async () => {
      const previous = await this.getAuditTrail(trail.taskId);
      if (previous) assertAppendOnly(previous, trail);
      await chrome.storage.local.set({ [key]: trail });
      return trail;
    });
  }

  async saveQualityMetrics(metrics: ResearchQualityMetrics): Promise<void> {
    const parsed = ResearchQualityMetricsSchema.parse(metrics);
    await chrome.storage.local.set({ [metricsKey(parsed.taskId)]: parsed });
  }

  async getQualityMetrics(taskId: string): Promise<ResearchQualityMetrics | null> {
    const key = metricsKey(taskId);
    const stored = await chrome.storage.local.get(key);
    const parsed = ResearchQualityMetricsSchema.safeParse(stored[key]);
    if (!parsed.success) {
      if (stored[key] !== undefined) throw new Error("The persisted research quality metrics are invalid.");
      return null;
    }
    if (parsed.data.taskId !== taskId) throw new Error("The persisted quality metrics belong to a different task.");
    return parsed.data;
  }
}

function assertAppendOnly(previous: EvidenceAuditTrail, next: EvidenceAuditTrail): void {
  if (previous.taskId !== next.taskId) throw new Error("Cannot change the task ID of an evidence ledger.");
  const nextSources = new Map(next.sources.map((source) => [source.sourceId, source]));
  for (const prior of previous.sources) {
    const updated = nextSources.get(prior.sourceId);
    if (!updated) throw new Error("Evidence sources cannot be removed from the ledger.");
    const { evidence: oldEvidence, ...oldMetadata } = prior;
    const { evidence: newEvidence, ...newMetadata } = updated;
    if (JSON.stringify(oldMetadata) !== JSON.stringify(newMetadata) || newEvidence.length < oldEvidence.length) {
      throw new Error("Recorded source metadata and evidence cannot be rewritten.");
    }
    for (let index = 0; index < oldEvidence.length; index += 1) {
      if (JSON.stringify(oldEvidence[index]) !== JSON.stringify(newEvidence[index])) throw new Error("Recorded evidence snippets cannot be rewritten.");
    }
  }
  const nextClaims = new Map(next.claims.map((claim) => [claim.claimId, claim]));
  for (const prior of previous.claims) {
    const updated = nextClaims.get(prior.claimId);
    if (!updated || JSON.stringify(prior) !== JSON.stringify(updated)) throw new Error("Recorded claims cannot be removed or rewritten.");
  }
}
