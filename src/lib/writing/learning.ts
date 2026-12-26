/**
 * Learning how a person writes from the messages they send: what is kept,
 * with customer details removed, and which of it the writer is shown. Pure
 * and client-safe; the queries are in learning.server.ts.
 */
import { splitQuoted } from "@/lib/email/quoted";
import type { WritingChannel } from "./style";

/**
 * - edited: they changed the AI's draft before it was sent
 * - written: they wrote it themselves
 * - approved: they sent the AI's draft as it was
 */
export type LearnedKind = "edited" | "written" | "approved";
export const LEARNED_KIND_LABELS: Record<LearnedKind, string> = {
  edited: "You edited the draft",
  written: "You wrote it",
  approved: "You sent the draft as it was",
};

export type LearnedMessage = {
  kind: LearnedKind;
  /** What the AI had written; only for `edited`. */
  firstDraft: string | null;
  body: string;
};
export type LearnedMessageView = LearnedMessage & { id: string; channel: WritingChannel; createdAt: string };
export type LearnedResponse = { enabled: boolean; messages: LearnedMessageView[] };

/** "Thanks!" teaches nothing, and a very long message would crowd out the rest. */
export const MIN_LEARNED_LENGTH = 60;
export const MAX_LEARNED_LENGTH = 2_500;
/** Kept per person; older ones are dropped. */
export const MAX_LEARNED_KEPT = 40;
/** Shown to the writer for one message. */
export const MAX_LEARNED_USED = 3;

export type HiddenDetails = { names: (string | null | undefined)[]; companies: (string | null | undefined)[] };

const MARK = { name: "‹name›", company: "‹company›", email: "‹email›", link: "‹link›", number: "‹number›" } as const;
const ANY_MARK = /‹\s*(?:name|company|email|link|number)\s*›/i;

/** A stand-in for a removed detail, which must never appear in a message. */
export function hasHiddenMark(text: string | null | undefined): boolean {
  return ANY_MARK.test(text ?? "");
}

const LEGAL_SUFFIX = /[\s,]+(?:pvt|private|ltd|limited|llp|llc|inc|corp|corporation|co|company|gmbh|plc|fze|fzco|fzc|dmcc)\.?$/i;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
const wholeWord = (text: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escape(text)}(?![\\p{L}\\p{N}])`, "giu");
const GREETING = /(?:^|[\s,])(?:hi|hey|hello|dear|thanks|thank you|namaste)[\s,]+$/i;

/**
 * Replaces a single word of a name however it is capitalized, since imported
 * names are often "ASHA" or "asha". All in lowercase it may be an ordinary
 * word ("will"), so then only after a greeting. Scripts without case always match.
 */
function hideWord(text: string, word: string, mark: string): string {
  return text.replace(wholeWord(word), (found, offset: number) => {
    const ordinary = found === found.toLowerCase() && found !== found.toUpperCase();
    return ordinary && !GREETING.test(text.slice(Math.max(0, offset - 20), offset)) ? found : mark;
  });
}

function companyForms(company: string): string[] {
  const forms = [company];
  let short = company;
  while (LEGAL_SUFFIX.test(short)) short = short.replace(LEGAL_SUFFIX, "").trim();
  forms.push(short);
  return [...new Set(forms)].filter((form) => form.length >= 2);
}

/**
 * The text without what belongs to that customer: names, company, addresses,
 * links (placeholders included) and every figure. What is left is how the
 * person writes, which is all another customer's message may be based on.
 */
export function hideDetails(text: string, details: HiddenDetails): string {
  let out = text
    .replace(/\{\{[^{}]*\}\}/g, MARK.link)
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, MARK.email)
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi, MARK.link)
    .replace(/\b(?:[a-z0-9-]+\.)+(?:com|in|net|org|io|ai|co|app|dev|ae|eu|uk|de|biz|info)\b(?:\/[^\s<>"')\]]*)?/gi, MARK.link);
  const companies = details.companies.map((item) => item?.trim() ?? "").filter(Boolean);
  for (const form of companies.flatMap(companyForms).sort((a, b) => b.length - a.length)) {
    out = out.replace(wholeWord(form), MARK.company);
  }
  // The first word alone ("Delmos"), as people shorten it.
  for (const first of companies.map((company) => company.split(/[\s,]+/)[0]!)) {
    if (first.length >= 4) out = hideWord(out, first, MARK.company);
  }
  const names = details.names.map((item) => item?.trim() ?? "").filter((name) => name.length >= 2);
  const parts = names.flatMap((name) => [name, ...name.split(/\s+/).filter((part) => part.length >= 3)]);
  for (const name of [...new Set(parts)].sort((a, b) => b.length - a.length)) {
    out = /\s/.test(name) ? out.replace(wholeWord(name), MARK.name) : hideWord(out, name, MARK.name);
  }
  return out
    .replace(/\d+(?:[.,:/-]\d+)*/g, MARK.number)
    .replace(/‹number›(?:[ -]?‹number›)+/g, MARK.number);
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** Whether two versions of a message say the same, whatever their spacing and the quoted message under a reply. */
export function sameWords(before: string, after: string): boolean {
  return flat(splitQuoted(before).main) === flat(splitQuoted(after).main);
}

/**
 * What to keep of a sent message, or null when it teaches nothing.
 * `personWrote` is whether a signed-in person wrote its current text; text an
 * AI assistant wrote is neither theirs nor approved wording.
 */
export function learnedFrom(input: {
  aiText: string | null;
  sentText: string;
  personWrote: boolean;
  personApproved: boolean;
  details: HiddenDetails;
}): LearnedMessage | null {
  // The message quoted under an email reply is the customer's, not theirs.
  const sent = splitQuoted(input.sentText).main;
  if (sent.length < MIN_LEARNED_LENGTH || sent.length > MAX_LEARNED_LENGTH) return null;
  const body = hideDetails(sent, input.details);
  const ai = input.aiText?.trim() || null;
  if (!ai) return input.personWrote ? { kind: "written", firstDraft: null, body } : null;
  const firstDraft = hideDetails(ai, input.details);
  // A corrected name or price is not a change of style.
  if (flat(firstDraft) === flat(body)) return input.personApproved ? { kind: "approved", firstDraft: null, body } : null;
  if (!input.personWrote) return null;
  return { kind: "edited", firstDraft: ai.length <= MAX_LEARNED_LENGTH ? firstDraft : null, body };
}

/** What the writer is shown, given newest first: the person's own words before drafts they only accepted. */
export function pickLearned<T extends LearnedMessage>(messages: readonly T[], limit = MAX_LEARNED_USED): T[] {
  const own = messages.filter((message) => message.kind !== "approved");
  return [...own, ...messages.filter((message) => message.kind === "approved")].slice(0, limit);
}

/** The variables of the writing/learned prompt, or null when there is nothing to show (the prompt is then left out). */
export function learnedVariables(learned: readonly LearnedMessage[] | null | undefined): { messages: string; edited: boolean } | null {
  if (!learned?.length) return null;
  return {
    edited: learned.some((message) => message.firstDraft),
    messages: learned.map((message) => [
      "<message>",
      ...(message.firstDraft ? [`<first_draft>\n${message.firstDraft}\n</first_draft>`] : []),
      `<sent>\n${message.body}\n</sent>`,
      "</message>",
    ].join("\n")).join("\n"),
  };
}
