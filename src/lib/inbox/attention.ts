/**
 * Which emails wait for an answer, which have waited too long, and which to
 * answer first (the Master Inbox's "Needs reply" folder and its flags).
 *
 * Pure and client-safe. The facts come from the database
 * (./attention.server.ts); everything here is computed when it is read, so a
 * flag can never be out of date. It needs no AI: with a current AI summary
 * the urgency the AI read moves the order a little, and never decides whether
 * an email needs a reply. The text of an email is written by a stranger, who
 * must not be able to talk their message off the list.
 */
import { isAutomatedSender, isAutoReplySubject, isAutoReplyText, type MachineMail } from "@/lib/email/machineMail";
import { splitQuoted } from "@/lib/email/quoted";

export const URGENCIES = ["high", "normal", "low"] as const;
export type Urgency = (typeof URGENCIES)[number];

/** An email nobody answered in this long is no longer called unanswered. */
export const NEEDS_REPLY_WINDOW_DAYS = 60;

export type AttentionFacts = {
  /** The conversation's latest received email. */
  receivedAt: Date;
  fromEmail: string | null;
  subject: string | null;
  bodyText: string | null;
  machine: MachineMail | null;
  starred: boolean;
  /** Something went out to them after it, from the inbox or on any CRM channel. */
  answered: boolean;
  /** A person marked this very email "no reply needed". */
  handled: boolean;
  doNotContact: boolean;
  /** Null when the sender is not in the CRM. */
  crm: { workflowState: string; categoryKey: string | null; subcategoryKey: string | null } | null;
  /** The lead score's tier, when the person was scored. */
  leadTier: string | null;
  /** What the AI read, only while its summary covers the latest email. */
  aiUrgency: Urgency | null;
};

export type Attention = {
  needsReply: boolean;
  overdue: boolean;
  /** A program sent it: an auto-reply, a newsletter, a delivery report. */
  automated: boolean;
  /** 0 to 100; orders the folder. */
  score: number;
  level: Urgency;
  /** Plain words for why, most important first. */
  reasons: string[];
  /** ISO time the wait started. */
  waitingSince: string;
};

/** A new reply leaves the stage of the previous one in place until it is classified; these states say so. */
const STAGE_NOT_READ_YET = new Set(["unclassified", "classifying", "error"]);

const URGENT_WORDS = /\b(urgent|urgently|asap|as soon as possible|immediately|deadline|by (today|tomorrow|end of (the )?day|eod))\b/i;

const HOUR_MS = 60 * 60 * 1000;

function level(score: number): Urgency {
  return score >= 60 ? "high" : score >= 30 ? "normal" : "low";
}

const sentByProgram = (facts: AttentionFacts) => Boolean(facts.machine) || isAutoReplySubject(facts.subject) || isAutoReplyText(facts.bodyText) || isAutomatedSender(facts.fromEmail, facts.subject);

/** Whether a person should answer at all. */
function wantsReply(facts: AttentionFacts, now: Date): boolean {
  if (facts.answered || facts.handled || facts.doNotContact) return false;
  if (now.getTime() - facts.receivedAt.getTime() > NEEDS_REPLY_WINDOW_DAYS * 24 * HOUR_MS) return false;
  if (sentByProgram(facts)) return false;
  if (facts.crm) {
    if (facts.crm.workflowState === "closed") return false;
    // A stage given to an earlier reply says nothing about this one.
    if (!STAGE_NOT_READ_YET.has(facts.crm.workflowState)
      && (facts.crm.categoryKey === "not_interested" || facts.crm.subcategoryKey === "out_of_office")) return false;
  }
  return true;
}

export function judgeAttention(facts: AttentionFacts, options: { now: Date; replyWithinHours: number }): Attention {
  const waitedHours = Math.max(0, (options.now.getTime() - facts.receivedAt.getTime()) / HOUR_MS);
  const needsReply = wantsReply(facts, options.now);
  const overdue = needsReply && waitedHours > options.replyWithinHours;
  const reasons: string[] = [];
  let score = 30;
  const add = (points: number, reason?: string) => {
    score += points;
    if (reason) reasons.push(reason);
  };

  // Only what they wrote now: our own quoted questions are not theirs.
  const written = splitQuoted(facts.bodyText ?? "").main;
  if (facts.crm?.categoryKey === "interested") add(30, "Interested lead");
  else if (facts.crm?.categoryKey === "customer") add(25, "Customer");
  if (facts.aiUrgency === "high") add(20, "AI reads it as urgent");
  if (URGENT_WORDS.test(`${facts.subject ?? ""}\n${written}`)) add(15, "Mentions a deadline or urgency");
  if (overdue) add(waitedHours > options.replyWithinHours * 2 ? 20 : 15, `Waiting longer than ${options.replyWithinHours} ${options.replyWithinHours === 1 ? "hour" : "hours"}`);
  if (facts.starred) add(15, "Starred");
  // Links carry question marks of their own.
  if (written.replace(/https?:\/\/\S+/g, "").includes("?")) add(10, "Asks a question");
  if (facts.leadTier === "A") add(10, "Strong lead score");
  if (!facts.crm) add(-10, "Sender is not in the CRM");
  if (facts.aiUrgency === "low") add(-15, "AI reads it as not urgent");

  score = Math.min(100, Math.max(0, score));
  return { needsReply, overdue, automated: sentByProgram(facts), score, level: level(score), reasons, waitingSince: facts.receivedAt.toISOString() };
}

/** Highest priority first; among equals, whoever has waited longest. */
export function byPriority(a: Attention, b: Attention): number {
  return b.score - a.score || a.waitingSince.localeCompare(b.waitingSince);
}

/** "3h", "2d": how long an email has waited, for a badge. */
export function waitedLabel(waitingSince: string, now: Date): string {
  const hours = Math.floor((now.getTime() - Date.parse(waitingSince)) / HOUR_MS);
  if (hours < 1) return "under 1h";
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
