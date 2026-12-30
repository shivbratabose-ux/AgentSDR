/**
 * What the AI summary of an email conversation is: the text the model reads,
 * the shape of its answer, and when it is out of date. Pure and client-safe;
 * the database and the AI call are in ./threadSummary.server.ts.
 */
import { splitQuoted } from "@/lib/email/quoted";
import { URGENCIES, type Urgency } from "./attention";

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
  /** What is still unanswered or promised, each one line. */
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
};

export type SummaryMessage = { id: string; from: "them" | "us"; sender: string | null; at: Date; subject: string | null; text: string };

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/** Is a summary worth an AI call without anyone asking for it? */
export function worthSummarizing(messages: readonly { bodyText: string | null }[]): boolean {
  return messages.length > 1 || splitQuoted(messages[0]?.bodyText ?? "").main.length >= SUMMARY_MIN_CHARS;
}

/** The conversation as the model reads it, oldest first, without quoted history. */
export function summaryContext(
  messages: readonly SummaryMessage[],
  now: Date,
  /** The kept summary, when a person corrected it: what they know must survive the next one. */
  corrected: Pick<ThreadSummaryContent, "summary" | "openPoints"> | null = null,
): string {
  const kept = [...messages].sort((a, b) => a.at.getTime() - b.at.getTime()).slice(-SUMMARY_MESSAGES_MAX);
  return JSON.stringify({
    today: now.toISOString().slice(0, 10),
    earlierMessagesLeftOut: messages.length - kept.length,
    ...(corrected ? { lastSummaryCorrectedByAPerson: corrected } : {}),
    messages: kept.map((message) => ({
      from: message.from,
      sender: message.sender,
      sentAt: message.at.toISOString(),
      subject: message.subject,
      text: cut(splitQuoted(message.text).main, SUMMARY_MESSAGE_CHARS),
    })),
  }, null, 2);
}

export function summaryJsonSchema(): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    required: ["summary", "openPoints", "urgency", "urgencyReason"],
    properties: {
      summary: { type: "string", minLength: 1, maxLength: SUMMARY_MAX },
      openPoints: { type: "array", maxItems: OPEN_POINTS_MAX, items: { type: "string", minLength: 1, maxLength: OPEN_POINT_MAX } },
      urgency: { type: "string", enum: [...URGENCIES] },
      urgencyReason: { type: "string", minLength: 1, maxLength: URGENCY_REASON_MAX },
    },
  };
}

/** The model's answer, cleaned; throws when it is unusable, and the attempt is retried. */
export function readThreadSummary(answer: string): ThreadSummaryContent {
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
  };
}
