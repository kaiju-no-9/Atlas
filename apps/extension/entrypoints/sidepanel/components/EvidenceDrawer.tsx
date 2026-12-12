import { useEffect } from "react";
import type { EvidenceAuditTrail, ResearchQualityMetrics } from "../../../src/agent/evidence";
import type { GroundedReport } from "../../../src/research/citationVerifier";

type Props = { ledger: EvidenceAuditTrail | null; report: GroundedReport | null; quality: ResearchQualityMetrics | null; onClose: () => void };

export function EvidenceDrawer({ ledger, report, quality, onClose }: Props) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const sources = ledger?.sources ?? [];
  const claims = ledger?.claims ?? [];
  const sourceByEvidence = new Map(sources.flatMap((source) => source.evidence.map((snippet) => [snippet.evidenceId, source] as const)));

  return <div className="fixed inset-0 z-50 flex justify-end bg-black/30" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <aside className="flex h-full w-full max-w-md flex-col border-l border-line bg-canvas shadow-xl" role="dialog" aria-modal="true" aria-labelledby="evidence-title">
      <header className="flex items-center justify-between border-b border-line bg-white px-4 py-3">
        <div><h2 id="evidence-title" className="text-sm font-semibold">Research evidence</h2><p className="text-xs text-muted">{sources.length} visited sources · {claims.length} claims</p></div>
        <button className="button button-secondary" onClick={onClose}>Close</button>
      </header>
      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {quality && <section className="rounded-xl border border-line bg-white p-4" aria-label="Research quality metrics">
          <h3 className="text-sm font-semibold">Research quality</h3>
          <dl className="mt-3 grid grid-cols-2 gap-3 text-xs">
            <div><dt className="text-muted">Sources visited</dt><dd className="mt-1 font-semibold">{quality.totalSourcesVisited}</dd></div>
            <div><dt className="text-muted">Evidence excerpts</dt><dd className="mt-1 font-semibold">{quality.totalEvidenceSnippets}</dd></div>
            <div><dt className="text-muted">Citation grounding</dt><dd className="mt-1 font-semibold">{Math.round(quality.citationGroundingRate * 100)}%</dd></div>
            <div><dt className="text-muted">Unsupported claims</dt><dd className="mt-1 font-semibold">{Math.round(quality.unsupportedClaimRate * 100)}%</dd></div>
            <div><dt className="text-muted">Independent domains</dt><dd className="mt-1 font-semibold">{quality.independentDomainsCount}</dd></div>
            <div><dt className="text-muted">Conflicts detected</dt><dd className="mt-1 font-semibold">{quality.contradictionsDetectedCount}</dd></div>
            <div><dt className="text-muted">Blocked / partial</dt><dd className="mt-1 font-semibold">{quality.blockedOrPaywalledSourcesCount}</dd></div>
            <div><dt className="text-muted">Oldest source</dt><dd className="mt-1 font-semibold">{quality.totalSourcesVisited === 0 ? "No sources" : quality.oldestSourceAgeDays < 1 ? "<1 day" : `${quality.oldestSourceAgeDays.toFixed(1)} days`}</dd></div>
          </dl>
        </section>}
        {report && <section className="rounded-xl border border-line bg-white p-4" aria-label="Grounded research report">
          <div className="flex items-center justify-between gap-2"><h3 className="text-sm font-semibold">Research report</h3><span className={`rounded px-2 py-1 text-[10px] font-semibold ${!claims.length ? "bg-slate-100 text-slate-700" : report.verified ? "bg-green-100 text-green-800" : "bg-amber-100 text-amber-900"}`}>{!claims.length ? "No findings yet" : report.verified ? "Verified" : "Needs evidence"}</span></div>
          <p className="mt-1 text-[11px] text-muted">{report.verification.visitedCitations}/{report.verification.totalCitations} citations point to inspected sources.</p>
          <pre className="mt-3 whitespace-pre-wrap break-words font-sans text-xs leading-5 text-ink">{report.markdown}</pre>
          {report.verification.unsupportedClaims.length > 0 && <p className="mt-3 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">Unsupported claims: {report.verification.unsupportedClaims.join("; ")}</p>}
          {report.verification.unvisitedCitations.length > 0 && <p className="mt-2 rounded-lg bg-amber-50 p-2 text-xs text-amber-900">Unvisited citations: {report.verification.unvisitedCitations.join(", ")}</p>}
        </section>}
        {sources.length === 0 && <p className="rounded-xl border border-line bg-white p-4 text-sm text-muted">No inspected sources have been recorded for this task. Search result snippets are not evidence.</p>}
        {sources.map((source) => <article key={source.sourceId} className="rounded-xl border border-line bg-white p-4">
          <div className="flex items-start justify-between gap-2"><h3 className="text-sm font-medium">{source.title}</h3>{source.isBlockedOrPartial && <span className="rounded bg-amber-100 px-2 py-1 text-[10px] font-semibold text-amber-900">Partial / blocked</span>}</div>
          <a className="mt-1 block truncate text-xs text-accent underline" href={source.url} target="_blank" rel="noreferrer">{source.url}</a>
          <p className="mt-2 text-[11px] text-muted">Visited {new Date(source.retrievedAt).toLocaleString()} · {source.contentMethod}</p>
          {source.sectionsRead.length > 0 && <p className="mt-2 text-xs text-muted">Read: {source.sectionsRead.join(" · ")}</p>}
          <ul className="mt-3 space-y-2">{source.evidence.map((snippet) => <li key={snippet.evidenceId} className="rounded-lg bg-canvas p-2">
            <blockquote className="text-xs leading-5 text-ink">“{snippet.quoteOrSummary}”</blockquote>
            <p className="mt-1 text-[10px] text-muted">{snippet.locator}{snippet.charOffset === undefined ? "" : ` · offset ${snippet.charOffset}`}</p>
          </li>)}</ul>
          {source.evidence.length === 0 && <p className="mt-3 text-xs text-muted">No evidence excerpts recorded.</p>}
        </article>)}
        {claims.length > 0 && <section><h3 className="eyebrow mb-2">Claim map</h3><ul className="space-y-2">{claims.map((claim) => {
          const citedSources = [...new Set([...claim.supportingEvidenceIds, ...claim.contradictingEvidenceIds].map((id) => sourceByEvidence.get(id)).filter((source) => source !== undefined))];
          return <li key={claim.claimId} className="rounded-xl border border-line bg-white p-3">
            {claim.contradictingEvidenceIds.length > 0 && <p className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-amber-800">Conflicting evidence</p>}
            <p className="text-xs leading-5">{claim.claimText}</p>
            <p className="mt-1 text-[10px] text-muted">Confidence {Math.round(claim.confidenceScore * 100)}%{claim.synthesisNote ? ` · ${claim.synthesisNote}` : ""}</p>
            <div className="mt-2 flex flex-wrap gap-2">{citedSources.map((source) => <a key={source.sourceId} className="text-[10px] text-accent underline" href={source.url} target="_blank" rel="noreferrer">{source.title}</a>)}</div>
          </li>;
        })}</ul></section>}
      </div>
    </aside>
  </div>;
}
