import { z } from "zod";

export const PageSectionSchema = z.object({
  heading: z.string().max(300),
  level: z.number().int().min(1).max(6),
  text: z.string().max(5000),
  locator: z.string().max(500),
  charOffset: z.number().int().nonnegative(),
}).strict();

export const PageExtractionResultSchema = z.object({
  url: z.string().url(),
  resolvedUrl: z.string().url(),
  title: z.string().max(500),
  retrievedAt: z.string().datetime(),
  contentMethod: z.enum(["browser_dom", "reader_view"]),
  sectionsRead: z.array(PageSectionSchema).max(150),
  isPaywalledOrBlocked: z.boolean(),
  statusNotice: z.string().max(500).optional(),
}).strict();

export type PageSection = z.infer<typeof PageSectionSchema>;
export type PageExtractionResult = z.infer<typeof PageExtractionResultSchema>;

const MAX_TOTAL_CHARS = 50_000;
const MAX_SECTIONS = 150;

/** Extracts visible semantic text from a visited tab; it never follows links or submits forms. */
export class SourceReader {
  async readTabContent(tabId: number): Promise<PageExtractionResult> {
    if (!Number.isInteger(tabId) || tabId < 0) throw new Error("A valid browser tab is required.");
    let results: chrome.scripting.InjectionResult<ExtractedPage>[];
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId }, world: "ISOLATED", func: extractVisiblePage,
        args: [MAX_TOTAL_CHARS, MAX_SECTIONS],
      });
    } catch {
      throw new SourceReaderError("SOURCE_UNAVAILABLE", "The page could not be inspected in this tab.");
    }
    const extracted = results[0]?.result;
    if (!extracted) throw new SourceReaderError("SOURCE_UNAVAILABLE", "The page did not return readable content.");
    const resolvedUrl = safePageUrl(extracted.url);
    if (!resolvedUrl) throw new SourceReaderError("SOURCE_UNSUPPORTED_URL", "Only HTTP and HTTPS pages can be recorded as research sources.");
    const sectionsRead = extracted.sections.map((section) => PageSectionSchema.parse(section));
    const blocked = extracted.isPaywalledOrBlocked;
    return PageExtractionResultSchema.parse({
      url: resolvedUrl,
      resolvedUrl,
      title: extracted.title.slice(0, 500),
      retrievedAt: new Date().toISOString(),
      contentMethod: "browser_dom",
      sectionsRead,
      isPaywalledOrBlocked: blocked,
      ...(blocked ? { statusNotice: "Page access appears blocked or paywalled; extracted text may be incomplete." } : {}),
    });
  }
}

export class SourceReaderError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "SourceReaderError"; this.code = code; }
}

type ExtractedPage = {
  url: string; title: string; isPaywalledOrBlocked: boolean; sections: PageSection[];
};

function extractVisiblePage(maxChars: number, maxSections: number): ExtractedPage {
  const url = window.location.href;
  const title = (document.title || "Untitled page").trim().slice(0, 500);
  const root = document.querySelector("main, article, [role='main']") ?? document.body;
  const bodyText = ((root as HTMLElement | null)?.innerText ?? "").slice(0, 12_000).toLowerCase();
  const blockedIndicators = [
    "subscribe to read", "subscribe to continue", "please subscribe to continue", "paywall",
    "access denied", "you have been blocked", "verify you are human", "complete the captcha",
    "enable javascript and cookies to continue", "create a free account to continue",
    "please disable your ad blocker",
  ];
  const isPaywalledOrBlocked = blockedIndicators.some((indicator) => bodyText.includes(indicator));
  const sections: PageSection[] = [];
  let currentHeading = "Introduction";
  let currentLevel = 1;
  let currentParagraph = 0;
  let offset = 0;
  let totalChars = 0;

  const isVisible = (element: Element): boolean => {
    const node = element as HTMLElement;
    if (!node.getClientRects().length) return false;
    for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0" || parent.hidden || parent.getAttribute("aria-hidden") === "true") return false;
    }
    return true;
  };

  for (const element of root?.querySelectorAll("h1,h2,h3,h4,h5,h6,p,li,blockquote,td,th") ?? []) {
    if (sections.length >= maxSections || totalChars >= maxChars || !isVisible(element)) continue;
    const text = (element as HTMLElement).innerText.replace(/\s+/g, " ").trim();
    if (!text || text.length < 2) continue;
    const tag = element.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) {
      currentHeading = text.slice(0, 300);
      currentLevel = Number(tag.slice(1));
      currentParagraph = 0;
      continue;
    }
    currentParagraph += 1;
    const boundedText = text.slice(0, Math.min(5000, maxChars - totalChars));
    sections.push({
      heading: currentHeading, level: currentLevel, text: boundedText,
      locator: `Section: ${currentHeading} > ${tag} ${currentParagraph}`,
      charOffset: offset,
    });
    offset += boundedText.length + 1;
    totalChars += boundedText.length;
  }
  return { url, title, isPaywalledOrBlocked, sections };
}

function safePageUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url.toString();
  } catch { return null; }
}
