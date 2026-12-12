import { z } from "zod";
import type { PageExtractionResult } from "../research/sourceReader.ts";

const MAX_QUOTE_CHARS = 300;
const EvidenceSnippetSchema = z.object({
  evidenceId: z.string().uuid(),
  quoteOrSummary: z.string().trim().min(1).max(MAX_QUOTE_CHARS),
  locator: z.string().trim().min(1).max(500),
  charOffset: z.number().int().nonnegative().optional(),
  recordedAt: z.string().datetime(),
}).strict();

export const EvidenceRecordSchema = z.object({
  sourceId: z.string().uuid(), taskId: z.string().uuid(),
  url: z.string().url().refine(isSafePageUrl, "Research sources must be HTTP(S) URLs without credentials"),
  title: z.string().trim().min(1).max(500), retrievedAt: z.string().datetime(),
  contentMethod: z.enum(["browser_dom", "reader_view"]),
  sectionsRead: z.array(z.string().trim().min(1).max(500)).max(150),
  isBlockedOrPartial: z.boolean(), evidence: z.array(EvidenceSnippetSchema).max(500),
}).strict();

export const ClaimRecordSchema = z.object({
  claimId: z.string().uuid(), taskId: z.string().uuid(), claimText: z.string().trim().min(1).max(1000),
  supportingEvidenceIds: z.array(z.string().uuid()).max(100),
  contradictingEvidenceIds: z.array(z.string().uuid()).max(100).default([]),
  confidenceScore: z.number().min(0).max(1), isDirectQuote: z.boolean(),
  synthesisNote: z.string().max(1000).optional(),
}).strict().superRefine((claim, context) => {
  if (claim.supportingEvidenceIds.length === 0 && !claim.synthesisNote?.trim()) {
    context.addIssue({ code: "custom", path: ["synthesisNote"], message: "Unsupported claims must be explicitly labeled as inference." });
  }
});

export const EvidenceAuditTrailSchema = z.object({
  taskId: z.string().uuid(), sources: z.array(EvidenceRecordSchema).max(100), claims: z.array(ClaimRecordSchema).max(200),
}).strict();

export const ResearchQualityMetricsSchema = z.object({
  taskId: z.string().uuid(), totalSourcesVisited: z.number().int().nonnegative(),
  totalEvidenceSnippets: z.number().int().nonnegative(), citationGroundingRate: z.number().min(0).max(1),
  unsupportedClaimRate: z.number().min(0).max(1), contradictionsDetectedCount: z.number().int().nonnegative(),
  blockedOrPaywalledSourcesCount: z.number().int().nonnegative(), independentDomainsCount: z.number().int().nonnegative(),
  oldestSourceAgeDays: z.number().nonnegative().default(0),
  durationMs: z.number().nonnegative(), totalTokensUsed: z.number().int().nonnegative(), estimatedCostUsd: z.number().nonnegative(),
}).strict();

export type EvidenceSnippet = z.infer<typeof EvidenceSnippetSchema>;
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;
export type ClaimRecord = z.infer<typeof ClaimRecordSchema>;
export type EvidenceAuditTrail = z.infer<typeof EvidenceAuditTrailSchema>;
export type ResearchQualityMetrics = z.infer<typeof ResearchQualityMetricsSchema>;
export interface NumericEvidenceConflict {
  unit: string;
  values: Array<{ value: number; sourceDomains: string[]; evidenceIds: string[] }>;
}

/** Append-only, task-scoped evidence records. Search metadata cannot be recorded as source evidence. */
export class EvidenceLedger {
  private readonly sources = new Map<string, EvidenceRecord>();
  private readonly claims = new Map<string, ClaimRecord>();
  readonly taskId: string;

  constructor(taskId: string) {
    if (!z.string().uuid().safeParse(taskId).success) throw new Error("Evidence ledger requires a valid task ID.");
    this.taskId = taskId;
  }

  recordSource(page: PageExtractionResult): EvidenceRecord {
    if (this.sources.size >= 100) throw new Error("The evidence ledger has reached its 100 source limit.");
    const source = EvidenceRecordSchema.parse({
      sourceId: crypto.randomUUID(), taskId: this.taskId,
      url: page.resolvedUrl, title: page.title || "Untitled source", retrievedAt: page.retrievedAt,
      contentMethod: page.contentMethod, sectionsRead: page.sectionsRead.map((section) => section.heading).filter(Boolean).slice(0, 150),
      isBlockedOrPartial: page.isPaywalledOrBlocked, evidence: [],
    });
    this.sources.set(source.sourceId, source);
    return clone(source);
  }

  addSnippet(sourceId: string, quoteOrSummary: string, locator: string, charOffset?: number): EvidenceSnippet {
    const source = this.sources.get(sourceId);
    if (!source) throw new Error("The evidence source has not been recorded in this ledger.");
    if (source.evidence.length >= 500) throw new Error("The source has reached its 500 snippet limit.");
    const snippet = EvidenceSnippetSchema.parse({
      evidenceId: crypto.randomUUID(), quoteOrSummary: quoteOrSummary.trim().slice(0, MAX_QUOTE_CHARS),
      locator, ...(charOffset === undefined ? {} : { charOffset }), recordedAt: new Date().toISOString(),
    });
    source.evidence = [...source.evidence, snippet];
    return clone(snippet);
  }

  registerClaim(claimText: string, supportingEvidenceIds: string[], contradictingEvidenceIds: string[] = [], synthesisNote?: string, isDirectQuote = false): ClaimRecord {
    if (this.claims.size >= 200) throw new Error("The evidence ledger has reached its 200 claim limit.");
    const references = [...supportingEvidenceIds, ...contradictingEvidenceIds];
    for (const id of references) {
      const match = this.findSnippet(id);
      if (!match || match.source.taskId !== this.taskId) throw new Error(`Evidence reference is not recorded in this task: ${id}`);
    }
    for (const id of supportingEvidenceIds) {
      const match = this.findSnippet(id);
      if (match?.source.isBlockedOrPartial) throw new Error("Blocked or partial sources cannot support a verified claim.");
    }
    if (!supportingEvidenceIds.length && !synthesisNote?.trim()) throw new Error("Claims without evidence must be labeled as inference in a synthesis note.");
    const uniqueSupports = [...new Set(supportingEvidenceIds)];
    const detectedConflicts = findNumericEvidenceConflicts(this, uniqueSupports, claimText).flatMap((conflict) => conflict.values.flatMap((item) => item.evidenceIds));
    const uniqueConflicts = [...new Set([...contradictingEvidenceIds, ...detectedConflicts])];
    const claim = ClaimRecordSchema.parse({
      claimId: crypto.randomUUID(), taskId: this.taskId, claimText,
      supportingEvidenceIds: uniqueSupports, contradictingEvidenceIds: uniqueConflicts,
      confidenceScore: uniqueConflicts.length ? 0.5 : uniqueSupports.length ? 0.95 : 0.3,
      isDirectQuote, ...(synthesisNote ? { synthesisNote } : {}),
    });
    this.claims.set(claim.claimId, claim);
    return clone(claim);
  }

  findSnippet(evidenceId: string): { source: EvidenceRecord; snippet: EvidenceSnippet } | null {
    for (const source of this.sources.values()) {
      const snippet = source.evidence.find((item) => item.evidenceId === evidenceId);
      if (snippet) return { source: clone(source), snippet: clone(snippet) };
    }
    return null;
  }

  getAllSources(): EvidenceRecord[] { return [...this.sources.values()].map(clone); }
  getAllClaims(): ClaimRecord[] { return [...this.claims.values()].map(clone); }

  exportAuditTrail(): EvidenceAuditTrail {
    return EvidenceAuditTrailSchema.parse({ taskId: this.taskId, sources: this.getAllSources(), claims: this.getAllClaims() });
  }

  static fromAuditTrail(input: unknown): EvidenceLedger {
    const trail = EvidenceAuditTrailSchema.parse(input);
    const ledger = new EvidenceLedger(trail.taskId);
    for (const source of trail.sources) {
      if (source.taskId !== trail.taskId) throw new Error("Evidence source belongs to another task.");
      ledger.sources.set(source.sourceId, clone(source));
    }
    for (const claim of trail.claims) {
      if (claim.taskId !== trail.taskId) throw new Error("Evidence claim belongs to another task.");
      for (const id of [...claim.supportingEvidenceIds, ...claim.contradictingEvidenceIds]) {
        if (!ledger.findSnippet(id)) throw new Error(`Evidence claim references an unknown snippet: ${id}`);
      }
      ledger.claims.set(claim.claimId, clone(claim));
    }
    return ledger;
  }
}

/** Adds exact excerpt claims and conservative cross-domain numeric discrepancy claims. */
export function synthesizeEvidenceClaims(ledger: EvidenceLedger): ClaimRecord[] {
  const created: ClaimRecord[] = [];
  const sources = ledger.getAllSources().filter((source) => !source.isBlockedOrPartial);
  const snippets = sources.flatMap((source) => source.evidence.map((snippet) => ({ source, snippet })));
  const referenced = new Set(ledger.getAllClaims().flatMap((claim) => claim.supportingEvidenceIds));

  for (const { source, snippet } of snippets) {
    if (ledger.getAllClaims().length >= 200) break;
    if (referenced.has(snippet.evidenceId) || /\[[^\]]+\]\(https?:\/\/[^)]+\)/.test(snippet.quoteOrSummary)) continue;
    created.push(ledger.registerClaim(snippet.quoteOrSummary, [snippet.evidenceId], [], "Exact excerpt recorded from an inspected page.", true));
  }

  const existingPairs = new Set(ledger.getAllClaims()
    .filter((claim) => claim.synthesisNote?.startsWith("Automated cross-source numeric comparison"))
    .flatMap((claim) => claim.contradictingEvidenceIds.map((id) => pairKey(claim.supportingEvidenceIds[0] ?? "", id))));
  for (let leftIndex = 0; leftIndex < snippets.length && ledger.getAllClaims().length < 200; leftIndex += 1) {
    const left = snippets[leftIndex];
    if (!left) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < snippets.length && ledger.getAllClaims().length < 200; rightIndex += 1) {
      const right = snippets[rightIndex];
      if (!right || left.source.sourceId === right.source.sourceId || domainOf(left.source.url) === domainOf(right.source.url)) continue;
      const commonTerms = [...claimTerms(left.snippet.quoteOrSummary)].filter((term) => claimTerms(right.snippet.quoteOrSummary).has(term));
      if (commonTerms.length < 2) continue;
      const differences = numericTokens(left.snippet.quoteOrSummary).flatMap((leftToken) =>
        numericTokens(right.snippet.quoteOrSummary)
          .filter((rightToken) => leftToken.unit !== "number" && rightToken.unit === leftToken.unit && rightToken.value !== leftToken.value)
          .map((rightToken) => ({ leftToken, rightToken })),
      );
      for (const difference of differences) {
        const key = pairKey(left.snippet.evidenceId, right.snippet.evidenceId);
        if (existingPairs.has(key) || ledger.getAllClaims().length >= 200) continue;
        const topic = commonTerms.slice(0, 3).join(" ");
        created.push(ledger.registerClaim(
          `Potentially conflicting ${difference.leftToken.unit} reports for ${topic}: ${difference.leftToken.value} vs ${difference.rightToken.value}.`,
          [left.snippet.evidenceId], [right.snippet.evidenceId],
          "Automated cross-source numeric comparison; source methods or conditions may differ.",
        ));
        existingPairs.add(key);
      }
    }
  }
  return created;
}

/** Flags different numeric values found in separate domains for excerpts relevant to one claim. */
export function findNumericEvidenceConflicts(ledger: EvidenceLedger, evidenceIds: string[], claimText: string): NumericEvidenceConflict[] {
  const claimTerms = new Set(claimText.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3 && !commonClaimWord(term)));
  const byUnit = new Map<string, Map<number, { domains: Set<string>; evidenceIds: Set<string> }>>();
  for (const evidenceId of new Set(evidenceIds)) {
    const match = ledger.findSnippet(evidenceId);
    if (!match) continue;
    const text = match.snippet.quoteOrSummary;
    if (claimTerms.size && ![...claimTerms].some((term) => text.toLowerCase().includes(term))) continue;
    const domain = new URL(match.source.url).hostname.toLowerCase().replace(/^www\./, "");
    for (const token of numericTokens(text)) {
      const values = byUnit.get(token.unit) ?? new Map();
      const record = values.get(token.value) ?? { domains: new Set<string>(), evidenceIds: new Set<string>() };
      record.domains.add(domain);
      record.evidenceIds.add(evidenceId);
      values.set(token.value, record);
      byUnit.set(token.unit, values);
    }
  }
  return [...byUnit.entries()].flatMap(([unit, values]) => {
    const domains = new Set([...values.values()].flatMap((item) => [...item.domains]));
    if (values.size < 2 || domains.size < 2) return [];
    return [{ unit, values: [...values.entries()].map(([value, item]) => ({ value, sourceDomains: [...item.domains], evidenceIds: [...item.evidenceIds] })) }];
  });
}

export function calculateResearchQualityMetrics(input: {
  ledger: EvidenceLedger; citationGroundingRate: number; durationMs: number; totalTokensUsed: number; estimatedCostUsd: number;
}): ResearchQualityMetrics {
  const trail = input.ledger.exportAuditTrail();
  const sourceDomains = new Set(trail.sources.map((source) => new URL(source.url).hostname.toLowerCase().replace(/^www\./, "")));
  const unsupported = trail.claims.filter((claim) => claim.supportingEvidenceIds.length === 0);
  const conflicts = trail.claims.filter((claim) => claim.contradictingEvidenceIds.length > 0);
  const claimsRate = trail.claims.length ? unsupported.length / trail.claims.length : 0;
  const oldestSourceAgeDays = trail.sources.reduce((oldest, source) =>
    Math.max(oldest, Math.max(0, (Date.now() - Date.parse(source.retrievedAt)) / 86_400_000)), 0);
  return ResearchQualityMetricsSchema.parse({
    taskId: trail.taskId, totalSourcesVisited: trail.sources.length,
    totalEvidenceSnippets: trail.sources.reduce((total, source) => total + source.evidence.length, 0),
    citationGroundingRate: input.citationGroundingRate, unsupportedClaimRate: claimsRate,
    contradictionsDetectedCount: conflicts.length,
    blockedOrPaywalledSourcesCount: trail.sources.filter((source) => source.isBlockedOrPartial).length,
    independentDomainsCount: sourceDomains.size, oldestSourceAgeDays, durationMs: input.durationMs,
    totalTokensUsed: input.totalTokensUsed, estimatedCostUsd: input.estimatedCostUsd,
  });
}

function isSafePageUrl(raw: string): boolean {
  try { const url = new URL(raw); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
}

function clone<T>(input: T): T { return structuredClone(input); }

function claimTerms(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3 && !commonClaimWord(term) && !/^\d+$/.test(term)));
}

function domainOf(rawUrl: string): string { return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, ""); }
function pairKey(left: string, right: string): string { return [left, right].sort().join(":"); }

function numericTokens(text: string): Array<{ value: number; unit: string }> {
  const pattern = /(?:(\$|€|£)\s*)?\b(\d[\d,]*(?:\.\d+)?)\s*(%|hours?|hrs?|h|minutes?|mins?|min|days?|weeks?|years?|months?|gb|mb|kg|g|wh|mah|mm|cm|inches|inch)?\b/gi;
  return [...text.matchAll(pattern)].flatMap((match) => {
    const numericValue = match[2];
    if (!numericValue) return [];
    const value = Number(numericValue.replace(/,/g, ""));
    if (!Number.isFinite(value)) return [];
    const rawUnit = match[1] ? `currency:${match[1]}` : (match[3] ?? "number").toLowerCase();
    const unit = normalizeUnit(rawUnit);
    return [{ value, unit }];
  });
}

function normalizeUnit(unit: string): string {
  const aliases: Record<string, string> = {
    hrs: "hours", hr: "hours", h: "hours", min: "minutes", mins: "minutes", minute: "minutes",
    day: "days", week: "weeks", year: "years", month: "months", inch: "inches",
  };
  return aliases[unit] ?? unit;
}

function commonClaimWord(term: string): boolean { return new Set(["that", "this", "with", "from", "under", "result", "results", "source", "sources", "reported", "measured"]).has(term); }
