/**
 * What the AI summary of an email conversation is: the text the model reads,
 * the shape of its answer, and when it is out of date. Pure and client-safe;
 * the database and the AI call are in ./threadSummary.server.ts.
 */
import { splitQuoted } from "@/lib/email/quoted";
import { URGENCIES, type Urgency } from "./attention";
import { localDay, promisesJsonSchema, readPromises, type FoundPromise, type PromiseSource, type PromiseView } from "./promises";

export const SUMMARY_MAX = 700;
export const OPEN_POINTS_MAX = 5;
export const OPEN_POINT_MAX = 200;
export const URGENCY_REASON_MAX = 160;
/** How much of a conversation the model reads: the newest messages, each up to a limit. */
export const SUMMARY_MESSAGES_MAX = 25;
export const SUMMARY_MESSAGE_CHARS = 3_000;
/** One email shorter than this is quicker to read than its summary. */
export const SUMMARY_MIN_CHARS = 600;

export type ThreadSummaryContent = {
  summary: string;
  /** What is still unanswered or unsettled, each one line. Promises have their own list. */
  openPoints: string[];
  urgency: Urgency;
  urgencyReason: string;
};

export type ThreadSummary = ThreadSummaryContent & {
  /** The newest message it was written from. */
  coveredMessageId: string;
  /** A message arrived or was sent since. */
  stale: boolean;
  createdAt: string;
  /** Open promises of both sides; null when the summary was written before promises were looked for. */
  promises: PromiseView[] | null;
};

export type SummaryMessage = { id: string; from: "them" | "us"; sender: string | null; at: Date; subject: string | null; text: string };

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** Is a summary worth an AI call without anyone asking for it? */
export function worthSummarizing(messages: readonly { bodyText: string | null }[]): boolean {
  return messages.length > 1 || splitQuoted(messages[0]?.bodyText ?? "").main.length >= SUMMARY_MIN_CHARS;
}

/** The messages the model reads: the newest ones, oldest first, without quoted history. */
export function readableMessages(messages: readonly SummaryMessage[], timeZone: string): (PromiseSource & { message: SummaryMessage })[] {
  return [...messages].sort((a, b) => a.at.getTime() - b.at.getTime()).slice(-SUMMARY_MESSAGES_MAX).map((message, index) => ({
    ref: `m${index + 1}`, id: message.id, from: message.from, saidOn: localDay(timeZone, message.at),
    text: cut(splitQuoted(message.text).main, SUMMARY_MESSAGE_CHARS), message,
  }));
}

/** The conversation as the model reads it. Times carry the weekday, so "by Friday" counts from the day it was written. */
export function summaryContext(
  messages: readonly SummaryMessage[],
  now: Date,
  /** The kept summary, when a person corrected it: what they know must survive the next one. */
  corrected: Pick<ThreadSummaryContent, "summary" | "openPoints"> | null = null,
  timeZone = "UTC",
): string {
  const day = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const time = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
  const kept = readableMessages(messages, timeZone);
  return JSON.stringify({
    today: day.format(now),
    earlierMessagesLeftOut: messages.length - kept.length,
    ...(corrected ? { lastSummaryCorrectedByAPerson: corrected } : {}),
    messages: kept.map(({ ref, text, message }) => ({
      id: ref,
      from: message.from,
      sender: message.sender,
      sentAt: `${day.format(message.at)}, ${time.format(message.at)}`,
      subject: message.subject,
      text,
    })),
  }, null, 2);
}

export function summaryJsonSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["summary", "openPoints", "urgency", "urgencyReason", "promises"],
    properties: {
      summary: { type: "string", minLength: 1, maxLength: SUMMARY_MAX },
      openPoints: { type: "array", maxItems: OPEN_POINTS_MAX, items: { type: "string", minLength: 1, maxLength: OPEN_POINT_MAX } },
      urgency: { type: "string", enum: [...URGENCIES] },
      urgencyReason: { type: "string", minLength: 1, maxLength: URGENCY_REASON_MAX },
      promises: promisesJsonSchema(),
    },
  };
}

/** The model's answer, cleaned; throws when it is unusable, and the attempt is retried. */
export function readThreadSummary(answer: string, sources: readonly PromiseSource[] = []): ThreadSummaryContent & { promises: FoundPromise[] } {
  const raw = JSON.parse(answer) as Record<string, unknown> | null;
  const line = (value: unknown, max: number) => (typeof value === "string" ? cut(value.replace(/\s+/g, " ").trim(), max) : "");
  const summary = line(raw?.summary, SUMMARY_MAX);
  if (!summary) throw new Error("the summary is empty");
  const urgency = URGENCIES.find((item) => item === raw?.urgency);
  if (!urgency) throw new Error("urgency must be high, normal or low");
  if (!Array.isArray(raw?.openPoints)) throw new Error("openPoints must be a list");
  return {
    summary,
    openPoints: raw.openPoints.map((item) => line(item, OPEN_POINT_MAX)).filter(Boolean).slice(0, OPEN_POINTS_MAX),
    urgency,
    urgencyReason: line(raw?.urgencyReason, URGENCY_REASON_MAX),
    promises: readPromises(raw.promises, sources),
  };
}
