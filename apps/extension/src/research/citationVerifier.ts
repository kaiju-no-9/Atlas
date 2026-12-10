import type { ClaimRecord, EvidenceLedger, EvidenceRecord } from "../agent/evidence.ts";

export interface GroundingVerificationResult {
  isValid: boolean;
  totalCitations: number;
  visitedCitations: number;
  unvisitedCitations: string[];
  unsupportedClaims: string[];
  groundingRate: number;
}

export interface GroundedReport {
  markdown: string;
  verification: GroundingVerificationResult;
  verified: boolean;
}

const citationPattern = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

/** Only citations grounded in a recorded, inspected source may appear in a verified report. */
export class CitationVerifier {
  static verifyReport(reportMarkdown: string, ledger: EvidenceLedger): GroundingVerificationResult {
    const sources = ledger.getAllSources();
    const claims = ledger.getAllClaims();
    const citations = collectCitations(reportMarkdown);
    const visited = new Set(sources.map((source) => normalizeCitationUrl(source.url)));
    const unvisitedCitations = [...new Set(citations.map((item) => item.url).filter((url) => !visited.has(normalizeCitationUrl(url))))];
    const unsupportedClaims = new Set<string>();
    const lines = reportMarkdown.split(/\r?\n/);

    for (const claim of claims) {
      const line = lines.find((candidate) => normalizeClaimText(candidate).includes(normalizeClaimText(claim.claimText)));
      if (!line) {
        unsupportedClaims.add(claim.claimText);
        continue;
      }
      const lineUrls = collectCitations(line).map((citation) => normalizeCitationUrl(citation.url));
      const requiredSources = sourceUrlsForClaim(claim, ledger).map((url) => normalizeCitationUrl(url));
      if (claim.supportingEvidenceIds.length === 0) {
        if (!claim.synthesisNote?.toLowerCase().includes("inference") || !line.includes("[Inference / Synthesis]")) unsupportedClaims.add(claim.claimText);
      } else if (!requiredSources.length || requiredSources.some((url) => !lineUrls.includes(url))) {
        unsupportedClaims.add(claim.claimText);
      }
    }

    for (const citation of citations) {
      const line = lines.find((candidate) => candidate.includes(citation.markdown));
      if (!line) continue;
      if (/access was blocked or partial/i.test(line)) continue;
      const lineText = normalizeClaimText(stripCitations(line));
      const matchedClaim = claims.some((claim) => lineText.includes(normalizeClaimText(claim.claimText)));
      if (!matchedClaim) unsupportedClaims.add(stripCitations(line).trim().slice(0, 500) || citation.label);
    }

    const visitedCitations = citations.filter((item) => visited.has(normalizeCitationUrl(item.url))).length;
    const groundingRate = citations.length ? visitedCitations / citations.length : claims.length ? 0 : 1;
    const unsupported = [...unsupportedClaims];
    return {
      isValid: unvisitedCitations.length === 0 && unsupported.length === 0 && (claims.length === 0 || groundingRate === 1),
      totalCitations: citations.length, visitedCitations, unvisitedCitations, unsupportedClaims: unsupported, groundingRate,
    };
  }
}

/** Renders a report from ledger claims only; unsupported items are labeled as inference and blocked from verified status. */
export function buildGroundedReport(ledger: EvidenceLedger): GroundedReport {
  const claims = ledger.getAllClaims();
  const sources = new Map(ledger.getAllSources().map((source) => [source.sourceId, source]));
  const findings = claims.map((claim) => renderClaim(claim, sources));
  const blockedSources = [...sources.values()].filter((source) => source.isBlockedOrPartial);
  const sections = [
    "# Research findings",
    findings.length ? findings.join("\n\n") : "No supported findings have been recorded.",
    "## Disclosures & inaccessible sources",
    blockedSources.length
      ? blockedSources.map((source) => `- ${source.title}: access was blocked or partial; no full-page claim is made. [${safeLabel(source.title)}](${source.url})`).join("\n")
      : "No blocked or paywalled sources were recorded.",
  ];
  const markdown = sections.join("\n\n");
  const verification = CitationVerifier.verifyReport(markdown, ledger);
  return { markdown, verification, verified: verification.isValid };
}

function renderClaim(claim: ClaimRecord, sources: Map<string, EvidenceRecord>): string {
  const sourceRefs = [...new Set([...claim.supportingEvidenceIds, ...claim.contradictingEvidenceIds])]
    .map((id) => findSourceBySnippet(id, sources)).filter((source): source is EvidenceRecord => source !== null);
  const citations = sourceRefs.map((source) => `[${safeLabel(source.title)}](${source.url})`).join(" ");
  if (!claim.supportingEvidenceIds.length) return `- [Inference / Synthesis] ${claim.claimText}${citations ? ` ${citations}` : ""}`;
  const text = claim.isDirectQuote ? `“${claim.claimText}”` : claim.claimText;
  if (claim.contradictingEvidenceIds.length) return `- **Conflicting evidence:** ${text}${citations ? ` ${citations}` : ""}`;
  return `- ${text}${citations ? ` ${citations}` : ""}`;
}

function findSourceBySnippet(evidenceId: string, sources: Map<string, EvidenceRecord>): EvidenceRecord | null {
  for (const source of sources.values()) if (source.evidence.some((snippet) => snippet.evidenceId === evidenceId)) return source;
  return null;
}

function sourceUrlsForClaim(claim: ClaimRecord, ledger: EvidenceLedger): string[] {
  return [...new Set([...claim.supportingEvidenceIds, ...claim.contradictingEvidenceIds])]
    .map((id) => ledger.findSnippet(id)?.source.url)
    .filter((url): url is string => !!url);
}

function collectCitations(markdown: string): Array<{ markdown: string; label: string; url: string }> {
  const citations: Array<{ markdown: string; label: string; url: string }> = [];
  for (const match of markdown.matchAll(citationPattern)) {
    const label = match[1];
    const url = match[2];
    if (label && url) citations.push({ markdown: match[0], label, url });
  }
  return citations;
}

function normalizeCitationUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.hash = "";
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/$/, "");
    return url.toString();
  } catch { return raw; }
}

function normalizeClaimText(raw: string): string {
  return raw.replace(citationPattern, "").replace(/^\s{0,3}(?:[-*+]\s+|\d+\.\s+|#+\s*)/, "")
    .replace(/\*\*/g, "").replace(/`/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function stripCitations(raw: string): string { return raw.replace(citationPattern, ""); }
function safeLabel(label: string): string { return label.replace(/[\[\]]/g, "").slice(0, 200); }
