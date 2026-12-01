import { useEffect } from "react";
import type { EvidenceAuditTrail } from "../../../src/agent/evidence";

type Props = { ledger: EvidenceAuditTrail | null; onClose: () => void };

export function EvidenceDrawer({ ledger, onClose }: Props) {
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
