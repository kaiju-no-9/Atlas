import { z } from "zod";

const SearchQueryOptionsSchema = z.object({
  query: z.string().trim().min(2).max(300),
  freshnessDays: z.number().int().min(1).max(3650).optional(),
  maxResults: z.number().int().min(1).max(20).default(10),
  allowedDomains: z.array(z.string().trim().min(1).max(253)).max(50).optional(),
  blockedDomains: z.array(z.string().trim().min(1).max(253)).max(50).optional(),
}).strict();

export const SearchCandidateSchema = z.object({
  url: z.string().url().refine(isSafeSearchUrl, "Search candidates must use HTTPS without embedded credentials"),
  title: z.string().trim().min(1).max(500),
  snippet: z.string().max(1500),
  engineRank: z.number().int().positive(),
  publishedDate: z.string().datetime().optional(),
  domain: z.string().min(1).max(253),
  qualityScore: z.number().min(0).max(1),
}).strict();

export type SearchCandidate = z.infer<typeof SearchCandidateSchema>;
export type SearchQueryOptions = z.input<typeof SearchQueryOptionsSchema>;
export interface SearchProvider { search(options: SearchQueryOptions): Promise<SearchCandidate[]> }

type SearchFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type BraveResult = { url?: unknown; title?: unknown; description?: unknown; page_age?: unknown };

const authoritativeSuffixes = [".gov", ".gov.uk", ".edu"];
const primaryDocumentationHosts = new Set([
  "developer.chrome.com", "developer.mozilla.org", "docs.rs", "go.dev", "kubernetes.io",
  "nodejs.org", "react.dev", "rust-lang.org", "typescriptlang.org", "web.dev",
]);
const lowQualityHosts = new Set(["pinterest.com", "quora.com", "medium.com"]);

/** Search results are discovery metadata only and must never be treated as visited evidence. */
export class BraveSearchAdapter implements SearchProvider {
  private readonly apiKey: string;
  private readonly fetcher: SearchFetch;
  private readonly endpoint: URL;

  constructor(apiKey: string, options: { fetcher?: SearchFetch; endpoint?: string } = {}) {
    if (!apiKey.trim()) throw new Error("A Brave Search API key is required.");
    this.apiKey = apiKey.trim();
    this.fetcher = options.fetcher ?? fetch;
    this.endpoint = new URL(options.endpoint ?? "https://api.search.brave.com/res/v1/web/search");
    if (this.endpoint.protocol !== "https:") throw new Error("Search provider endpoints must use HTTPS.");
  }

  async search(rawOptions: SearchQueryOptions): Promise<SearchCandidate[]> {
    const options = SearchQueryOptionsSchema.parse(rawOptions);
    const endpoint = new URL(this.endpoint);
    endpoint.searchParams.set("q", options.query);
    endpoint.searchParams.set("count", String(options.maxResults));
    if (options.freshnessDays) endpoint.searchParams.set("freshness", freshnessWindow(options.freshnessDays));

    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: "GET",
        redirect: "error",
        headers: { Accept: "application/json", "X-Subscription-Token": this.apiKey },
      });
    } catch {
      throw new Error("Search provider request failed before a response was received.");
    }
    if (response.status === 429) throw new SearchProviderError("SEARCH_RATE_LIMITED", "The search provider rate limit was reached.", true);
    if (!response.ok) throw new SearchProviderError("SEARCH_REQUEST_FAILED", `Search provider returned HTTP ${response.status}.`, response.status >= 500);

    let payload: unknown;
    try { payload = await response.json(); }
    catch { throw new SearchProviderError("SEARCH_INVALID_RESPONSE", "Search provider returned invalid JSON.", false); }
    const rawResults = readBraveResults(payload);
    if (!rawResults.length) return [];

    const allowed = normalizeDomainSet(options.allowedDomains);
    const blocked = normalizeDomainSet(options.blockedDomains);
    const candidates = rawResults.slice(0, options.maxResults).flatMap((raw, index) => {
      const candidate = parseCandidate(raw, index + 1, options.query);
      if (!candidate) return [];
      if (allowed.size && !matchesDomain(candidate.domain, allowed)) return [];
      if (matchesDomain(candidate.domain, blocked)) return [];
      return [candidate];
    });
    return candidates.sort((a, b) => b.qualityScore - a.qualityScore || a.engineRank - b.engineRank);
  }
}

export class SearchProviderError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = "SearchProviderError";
    this.code = code;
    this.retryable = retryable;
  }
}

function isSafeSearchUrl(raw: string): boolean {
  try { const url = new URL(raw); return url.protocol === "https:" && !url.username && !url.password; }
  catch { return false; }
}

function readBraveResults(payload: unknown): BraveResult[] {
  if (typeof payload !== "object" || payload === null || !("web" in payload)) return [];
  const web = (payload as { web?: unknown }).web;
  if (typeof web !== "object" || web === null || !("results" in web) || !Array.isArray((web as { results?: unknown }).results)) return [];
  return (web as { results: unknown[] }).results as BraveResult[];
}

function parseCandidate(raw: BraveResult, engineRank: number, query: string): SearchCandidate | null {
  if (typeof raw.url !== "string" || !isSafeSearchUrl(raw.url)) return null;
  try {
    const url = new URL(raw.url);
    const domain = url.hostname.toLowerCase().replace(/^www\./, "");
    const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 500) : "";
    if (!title) return null;
    const publishedDate = parseDate(raw.page_age);
    return SearchCandidateSchema.parse({
      url: url.toString(), title,
      snippet: typeof raw.description === "string" ? raw.description.slice(0, 1500) : "",
      engineRank, ...(publishedDate ? { publishedDate } : {}), domain,
      qualityScore: scoreCandidate({ domain, title, snippet: typeof raw.description === "string" ? raw.description : "", engineRank, publishedDate, query }),
    });
  } catch { return null; }
}

export function scoreCandidate(input: { domain: string; title: string; snippet: string; engineRank: number; publishedDate?: string; query: string; now?: number }): number {
  const normalizedDomain = input.domain.toLowerCase().replace(/^www\./, "");
  const rankScore = 1 / (1 + Math.max(0, input.engineRank - 1) * 0.12);
  const queryTerms = new Set(input.query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2));
  const textTerms = new Set(`${input.title} ${input.snippet}`.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2));
  const relevance = queryTerms.size ? [...queryTerms].filter((term) => textTerms.has(term)).length / queryTerms.size : 0;
  const authority = authoritativeSuffixes.some((suffix) => normalizedDomain.endsWith(suffix)) || primaryDocumentationHosts.has(normalizedDomain) ? 1 :
    normalizedDomain.endsWith(".org") ? 0.72 : 0.5;
  const spamPenalty = lowQualityHosts.has(normalizedDomain) ? 0.35 : 0;
  let recency = 0.5;
  if (input.publishedDate) {
    const ageDays = Math.max(0, (input.now ?? Date.now()) - Date.parse(input.publishedDate)) / 86_400_000;
    recency = Math.max(0, 1 - Math.min(ageDays, 3650) / 3650);
  }
  return clamp(0.55 * rankScore + 0.25 * relevance + 0.15 * authority + 0.05 * recency - spamPenalty);
}

function parseDate(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? undefined : date.toISOString();
}

function freshnessWindow(days: number): string {
  if (days <= 1) return "pd";
  if (days <= 7) return "pw";
  if (days <= 31) return "pm";
  if (days <= 366) return "py";
  return "py";
}

function normalizeDomainSet(domains?: string[]): Set<string> {
  return new Set((domains ?? []).map((domain) => domain.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/$/, "")).filter(Boolean));
}

function matchesDomain(domain: string, patterns: Set<string>): boolean {
  return [...patterns].some((pattern) => domain === pattern || domain.endsWith(`.${pattern}`));
}

function clamp(score: number): number { return Math.max(0, Math.min(1, score)); }
