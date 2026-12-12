import assert from "node:assert/strict";
import { test } from "node:test";
import { BraveSearchAdapter, SearchProviderError, scoreCandidate } from "../src/research/searchAdapter.ts";
import { SourceReader, SourceReaderError } from "../src/research/sourceReader.ts";
import { EvidenceLedger, calculateResearchQualityMetrics, findNumericEvidenceConflicts, synthesizeEvidenceClaims } from "../src/agent/evidence.ts";
import { CitationVerifier, buildGroundedReport } from "../src/research/citationVerifier.ts";
import { ResearchRepository } from "../src/research/ResearchRepository.ts";

const taskId = "11111111-1111-4111-8111-111111111111";

function page({ url = "https://docs.example.org/spec", title = "Specification", blocked = false } = {}) {
  return {
    url, resolvedUrl: url, title, retrievedAt: new Date().toISOString(), contentMethod: "browser_dom",
    sectionsRead: [
      { heading: "Performance", level: 2, text: "Battery life measured 12 hours in the browser workload.", locator: "Section: Performance > p 1", charOffset: 0 },
      { heading: "Limitations", level: 2, text: "Results vary with brightness.", locator: "Section: Limitations > p 1", charOffset: 51 },
    ],
    isPaywalledOrBlocked: blocked,
    ...(blocked ? { statusNotice: "Page access appears blocked or paywalled; extracted text may be incomplete." } : {}),
  };
}

test("Brave adapter returns scored candidate metadata and never treats snippets as evidence", async () => {
  let requestedUrl;
  let requestedHeaders;
  const adapter = new BraveSearchAdapter("brave-test-secret", {
    fetcher: async (input, init) => {
      requestedUrl = new URL(input.toString());
      requestedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ web: { results: [
        { url: "https://blog.example.com/guide", title: "Battery Guide", description: "battery endurance comparison" },
        { url: "https://developer.mozilla.org/en-US/docs/Web", title: "Battery endurance API reference", description: "Battery endurance browser platform" },
        { url: "javascript:alert(1)", title: "Bad result", description: "unsafe" },
      ] } }), { status: 200, headers: { "content-type": "application/json" } });
    },
  });
  const results = await adapter.search({ query: "battery endurance", freshnessDays: 14, maxResults: 5 });
  assert.equal(requestedUrl.searchParams.get("q"), "battery endurance");
  assert.equal(requestedUrl.searchParams.get("freshness"), "pm");
  assert.equal(requestedHeaders.get("x-subscription-token"), "brave-test-secret");
  assert.equal(results.length, 2);
  assert.equal(results[0].domain, "developer.mozilla.org");
  assert.ok(results.every((candidate) => candidate.qualityScore >= 0 && candidate.qualityScore <= 1));
  assert.equal(Object.hasOwn(results[0], "evidenceId"), false);
});

test("search filtering validates domains and provider errors do not leak credentials", async () => {
  const adapter = new BraveSearchAdapter("never-log-this", {
    fetcher: async () => new Response(JSON.stringify({ web: { results: [
      { url: "https://www.gov.example/report", title: "Official report", description: "approved result" },
      { url: "https://unrelated.example/page", title: "Other", description: "not allowed" },
    ] } }), { status: 200 }),
  });
  assert.deepEqual((await adapter.search({ query: "official report", allowedDomains: ["gov.example"] })).map((item) => item.domain), ["gov.example"]);
  const blocked = new BraveSearchAdapter("never-log-this", { fetcher: async () => new Response("", { status: 429 }) });
  await assert.rejects(blocked.search({ query: "rate limit" }), (error) => error instanceof SearchProviderError && error.code === "SEARCH_RATE_LIMITED" && !error.message.includes("never-log-this"));
  const unreachable = new BraveSearchAdapter("never-log-this", { fetcher: async () => { throw new Error("never-log-this socket text"); } });
  await assert.rejects(unreachable.search({ query: "network error" }), (error) => !error.message.includes("never-log-this"));
  assert.ok(scoreCandidate({ domain: "docs.rs", title: "Rust Reference", snippet: "memory safety", engineRank: 5, query: "memory safety" }) > scoreCandidate({ domain: "pinterest.com", title: "Ideas", snippet: "memory safety", engineRank: 1, query: "memory safety" }));
});

test("source reader extracts only the requested tab and reports inaccessible or blocked pages", async () => {
  let injection;
  globalThis.chrome = { scripting: { executeScript: async (value) => {
    injection = value;
    return [{ result: { url: "https://news.example/article", title: "News", isPaywalledOrBlocked: true, sections: page().sectionsRead } }];
  } } };
  const result = await new SourceReader().readTabContent(9);
  assert.equal(injection.target.tabId, 9);
  assert.equal(injection.world, "ISOLATED");
  assert.equal(result.isPaywalledOrBlocked, true);
  assert.match(result.statusNotice, /blocked or paywalled/);
  globalThis.chrome = { scripting: { executeScript: async () => { throw new Error("internal browser error"); } } };
  await assert.rejects(new SourceReader().readTabContent(9), (error) => error instanceof SourceReaderError && error.code === "SOURCE_UNAVAILABLE");
  await assert.rejects(new SourceReader().readTabContent(-1), /valid browser tab/);
});

test("evidence ledger enforces task-scoped references and clips every excerpt to 300 characters", () => {
  const ledger = new EvidenceLedger(taskId);
  const source = ledger.recordSource(page());
  const snippet = ledger.addSnippet(source.sourceId, "x".repeat(500), "Section: Performance > p 1", 0);
  assert.equal(snippet.quoteOrSummary.length, 300);
  const claim = ledger.registerClaim("Battery life measured 12 hours.", [snippet.evidenceId]);
  assert.equal(claim.confidenceScore, 0.95);
  assert.throws(() => ledger.registerClaim("Broken reference", [crypto.randomUUID()]), /not recorded/);
  assert.throws(() => ledger.registerClaim("Unsupported fact", []), /labeled as inference/);
  assert.equal(EvidenceLedger.fromAuditTrail(ledger.exportAuditTrail()).getAllClaims().length, 1);
});

test("citation verifier accepts only inspected source links and flags unvisited or ungrounded claims", () => {
  const ledger = new EvidenceLedger(taskId);
  const source = ledger.recordSource(page());
  const snippet = ledger.addSnippet(source.sourceId, "Battery life measured 12 hours in the browser workload.", "Section: Performance > p 1", 0);
  const claim = ledger.registerClaim("Battery life measured 12 hours in the browser workload.", [snippet.evidenceId]);
  const report = `- ${claim.claimText} [Specification](${source.url})`;
  assert.equal(CitationVerifier.verifyReport(report, ledger).isValid, true);
  assert.equal(CitationVerifier.verifyReport(`- ${claim.claimText} [Outside](https://unvisited.example/news)`, ledger).unvisitedCitations.length, 1);
  assert.ok(CitationVerifier.verifyReport(`- A fabricated finding [Specification](${source.url})`, ledger).unsupportedClaims.length > 0);
  const generated = buildGroundedReport(ledger);
  assert.equal(generated.verified, true);
  assert.match(generated.markdown, /Disclosures & inaccessible sources/);
});

test("research quality metrics count independent domains, evidence and blocked sources", () => {
  const ledger = new EvidenceLedger(taskId);
  const first = ledger.recordSource(page({ url: "https://www.example.org/a" }));
  const second = ledger.recordSource(page({ url: "https://example.net/b", blocked: true }));
  const one = ledger.addSnippet(first.sourceId, "A measured result.", "Introduction > p 1");
  const two = ledger.addSnippet(second.sourceId, "A conflicting result.", "Introduction > p 1");
  ledger.registerClaim("Two sources disagree on the measured result.", [one.evidenceId], [two.evidenceId]);
  const metrics = calculateResearchQualityMetrics({ ledger, citationGroundingRate: 1, durationMs: 1200, totalTokensUsed: 240, estimatedCostUsd: 0.002 });
  assert.equal(metrics.totalSourcesVisited, 2);
  assert.equal(metrics.totalEvidenceSnippets, 2);
  assert.equal(metrics.independentDomainsCount, 2);
  assert.equal(metrics.blockedOrPaywalledSourcesCount, 1);
  assert.equal(metrics.contradictionsDetectedCount, 1);
});

test("numeric differences across independent source domains are retained as conflicts", () => {
  const ledger = new EvidenceLedger(taskId);
  const first = ledger.recordSource(page({ url: "https://review-a.example/report" }));
  const second = ledger.recordSource(page({ url: "https://review-b.example/report" }));
  const one = ledger.addSnippet(first.sourceId, "Battery life measured 12 hours in the browser workload.", "Performance > p 1");
  const two = ledger.addSnippet(second.sourceId, "Battery life measured 8.5 hours in the browser workload.", "Performance > p 1");
  assert.equal(findNumericEvidenceConflicts(ledger, [one.evidenceId, two.evidenceId], "Battery life hours").length, 1);
  const claim = ledger.registerClaim("Battery life varied across reviews.", [one.evidenceId, two.evidenceId]);
  assert.deepEqual(new Set(claim.contradictingEvidenceIds), new Set([one.evidenceId, two.evidenceId]));
  assert.equal(claim.confidenceScore, 0.5);
});

test("claim synthesis cites exact inspected excerpts, flags cross-domain values, skips blocked pages, and is idempotent", () => {
  const ledger = new EvidenceLedger(taskId);
  const first = ledger.recordSource(page({ url: "https://review-a.example/report" }));
  const second = ledger.recordSource(page({ url: "https://review-b.example/report" }));
  const blocked = ledger.recordSource(page({ url: "https://review-c.example/report", blocked: true }));
  const firstSnippet = ledger.addSnippet(first.sourceId, "Battery runtime measured 12 hours under browsing.", "Performance > p 1");
  const secondSnippet = ledger.addSnippet(second.sourceId, "Battery runtime measured 8.5 hours under browsing.", "Performance > p 1");
  ledger.addSnippet(blocked.sourceId, "Battery runtime measured 20 hours under browsing.", "Performance > p 1");

  const created = synthesizeEvidenceClaims(ledger);
  assert.equal(created.filter((claim) => claim.isDirectQuote).length, 2);
  const conflict = created.find((claim) => claim.contradictingEvidenceIds.length > 0);
  assert.ok(conflict);
  assert.deepEqual(conflict.supportingEvidenceIds, [firstSnippet.evidenceId]);
  assert.deepEqual(conflict.contradictingEvidenceIds, [secondSnippet.evidenceId]);
  assert.equal(synthesizeEvidenceClaims(ledger).length, 0);
  const report = buildGroundedReport(ledger);
  assert.equal(report.verified, true);
  assert.match(report.markdown, /Conflicting evidence/);
  assert.match(report.markdown, /blocked or partial/);
});

test("research repository preserves existing sources, snippets and claims as append-only records", async () => {
  const values = new Map();
  globalThis.chrome = { storage: { local: {
    get: async (key) => typeof key === "string" ? { [key]: values.get(key) } : Object.fromEntries(key.map((item) => [item, values.get(item)])),
    set: async (entries) => { for (const [key, value] of Object.entries(entries)) values.set(key, value); },
  } } };
  const repository = new ResearchRepository();
  const ledger = await repository.getLedger(taskId);
  const source = ledger.recordSource(page());
  const snippet = ledger.addSnippet(source.sourceId, "A verified sentence.", "Introduction > p 1");
  ledger.registerClaim("A verified sentence.", [snippet.evidenceId]);
  await repository.saveLedger(ledger);
  assert.equal((await repository.getLedger(taskId)).getAllSources().length, 1);
  // Forged snapshots cannot remove records already persisted in the ledger.
  const stored = await repository.getAuditTrail(taskId);
  await assert.rejects(repository.saveLedger({ exportAuditTrail: () => ({ ...stored, sources: [] }) }), /sources cannot be removed/);
  await assert.rejects(repository.saveLedger({ exportAuditTrail: () => ({ ...stored, claims: [] }) }), /claims cannot be removed/);
});
