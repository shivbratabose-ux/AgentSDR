/**
 * The rewrite tools: what each does, and what every version the AI returns is
 * checked for before a person sees it. Pure and client-safe.
 *
 * A rewrite works on the text in the editor and saves nothing: the person
 * picks a version, which goes through the draft's normal save, send and
 * approval (src/lib/writing/rewrite.server.ts).
 */
export const REWRITE_TOOLS = [
  { key: "rewrite", label: "Rewrite", hint: "Same message, better written, in your style" },
  { key: "shorten", label: "Shorten", hint: "Cut it down, keep every point that matters" },
  { key: "expand", label: "Expand", hint: "Add explanation without new facts" },
  { key: "grammar", label: "Fix grammar", hint: "Correct mistakes and change nothing else" },
  { key: "draft", label: "Write from notes", hint: "Turn rough notes into a message" },
] as const;
export type RewriteTool = (typeof REWRITE_TOOLS)[number]["key"];

export const MAX_REWRITE_TEXT = 20_000;
export const MAX_REWRITE_BRIEF = 2_000;
/** "Several options" is three; anything else is one version. */
export const REWRITE_OPTION_COUNT = 3;
/** Below this a text may have nothing left to cut, so "shorter" is not enforced. */
const SHORTEN_CHECK_FROM = 160;

export type RewriteVersion = {
  /** What sets this version apart, in a few words. */
  label: string;
  /** Only when a subject was given to rewrite, or an email is written from notes. */
  subject: string | null;
  text: string;
};
export type RewriteResponse = { versions: RewriteVersion[] };

/** "{{booking_link}}" and the like: replaced when the message is sent, so they must survive as written. */
const TOKEN = /\{\{[^{}]*\}\}/g;
const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

function found(text: string, pattern: RegExp): Set<string> {
  return new Set([...text.matchAll(pattern)].map((match) => match[0].replace(/[.,;:!?]+$/, "")));
}

/** Everything in a message that is a destination rather than wording. */
export function linksOf(text: string): Set<string> {
  return new Set([...found(text, TOKEN), ...found(text, URL_PATTERN), ...found(text, EMAIL)]);
}

/**
 * Why a version cannot be offered, or null. Links and addresses must be
 * exactly those of the original, plus any the person gave in their brief.
 */
export function rewriteProblem(tool: RewriteTool, source: string, version: string, brief: string | null = null): string | null {
  if (!version.trim()) return "the text is empty";
  const before = linksOf(source);
  const after = linksOf(version);
  const lost = [...before].find((link) => !after.has(link));
  if (lost) return `it dropped or changed ${lost}`;
  const allowed = new Set([...before, ...linksOf(brief ?? "")]);
  const added = [...after].find((link) => !allowed.has(link));
  if (added) return `it added ${added}`;
  if (tool === "shorten" && source.trim().length >= SHORTEN_CHECK_FROM && version.trim().length >= source.trim().length) return "it is not shorter";
  if (tool === "expand" && version.trim().length <= source.trim().length) return "it is not longer";
  return null;
}

const NUMBER = /\d+(?:[.,:]\d+)*/g;

/**
 * Figures (prices, times, dates) one text has and the other does not. Not a
 * reason to refuse a version, since "3" may rightly become "three", but the
 * person is shown them before using it.
 */
export function changedFigures(source: string, version: string): { added: string[]; removed: string[] } {
  const before = found(source, NUMBER);
  const after = found(version, NUMBER);
  return { added: [...after].filter((n) => !before.has(n)), removed: [...before].filter((n) => !after.has(n)) };
}
