/**
 * The follow-up email a person asks for after a meeting: when it can be
 * written and what the AI is told about the meeting. It becomes an ordinary
 * draft, reviewed and sent like any other. Pure and client-safe; the draft is
 * written by src/lib/crm/meetingFollowUp.server.ts.
 */
import { meetingAnswerLabel } from "@/lib/crm/meetingAnswerRules";
import type { MeetingLogEntry } from "./types";

export const FOLLOW_UP_MENTION_MAX = 2_000;
const SUMMARY_MAX = 4_000;

/** Stored with the draft, so "Rewrite" is still about this meeting. */
export type MeetingRecap = {
  title: string | null;
  /** When it took place, in the organization's time zone. */
  heldOn: string;
  summary: string | null;
  theyNeed: string[];
  wePromised: string[];
  nextSteps: { who: "us" | "them"; what: string }[];
  /** What a colleague wrote down for our own team. */
  internalNotes: string | null;
  /** What the person asking wants in the email. */
  mention: string | null;
};

type Entry = Pick<MeetingLogEntry, "status" | "endAt" | "meetingId" | "outcome" | "answerNotes"> & {
  lead: object | null;
  recording: { summaryMarkdown: string | null; notes: { summary: string } | null } | null;
};

/** Whether this meeting can have a follow-up email at all: it took place, with a known lead. */
export function canFollowUp(entry: Entry, now: Date): boolean {
  if (entry.status === "cancelled" || !entry.lead || new Date(entry.endAt) > now) return false;
  // Without a CRM meeting nobody is asked what happened; its recording shows it took place.
  return entry.meetingId ? entry.outcome === "showed" : entry.recording !== null;
}

/** Whether anything is known about what was said. Without it the person has to say. */
export const hasMeetingContent = (entry: Entry): boolean =>
  Boolean(entry.recording?.notes?.summary.trim() || entry.recording?.summaryMarkdown?.trim() || entry.answerNotes?.trim());

export function buildMeetingRecap(
  entry: MeetingLogEntry,
  mention: string | null,
  timeZone: string,
  /** Fathom's summary as plain text; used only without our own notes. */
  recordedSummary: string | null,
): MeetingRecap {
  const notes = entry.recording?.notes ?? null;
  const answer = meetingAnswerLabel(entry.answer);
  return {
    title: entry.title?.trim() || null,
    heldOn: new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(new Date(entry.startAt)),
    summary: (notes?.summary ?? recordedSummary)?.trim().slice(0, SUMMARY_MAX) || null,
    theyNeed: notes?.needs ?? [],
    wePromised: notes?.promises ?? [],
    nextSteps: (notes?.nextSteps ?? []).map((step) => ({ who: step.owner, what: step.title })),
    internalNotes: [answer && `Outcome: ${answer}`, entry.answerNotes?.trim()].filter(Boolean).join("\n") || null,
    mention: mention?.trim() || null,
  };
}

export type FollowUpEmailRequest = { mention: string | null; mailbox: string | null };

/** POST /api/meetings/log/:id/follow-up-email { mention?, mailbox? } */
export function parseFollowUpEmailRequest(value: unknown): { value: FollowUpEmailRequest } | { error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { error: "Request body must be a JSON object" };
  const { mention = null, mailbox = null, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length) return { error: `Unknown field: ${Object.keys(rest)[0]}` };
  if (mention !== null && typeof mention !== "string") return { error: "mention must be text" };
  if (mailbox !== null && typeof mailbox !== "string") return { error: "mailbox must be an email address" };
  if (mention && mention.length > FOLLOW_UP_MENTION_MAX) return { error: `Keep it under ${FOLLOW_UP_MENTION_MAX} characters` };
  return { value: { mention: mention?.trim() || null, mailbox: mailbox?.trim().toLowerCase() || null } };
}

/**
 * What came of asking for the email. `written`: a new draft waits for review.
 * `waiting`: the lead already has an open draft, which is not replaced.
 * `choose_mailbox`: nobody emailed this person yet and several mailboxes could.
 */
export type FollowUpEmailResult =
  | { status: "written" | "waiting"; recordId: string }
  | { status: "choose_mailbox"; mailboxes: string[] };

export const MEETING_FOLLOW_UP_INSTRUCTIONS = [
  "Write the follow-up email to the meeting in meetingRecap, which has taken place.",
  "Thank them in a few words, then say plainly what was discussed, what we said we would do, what they said they would do,",
  "and the next step. Keep it short; use a list only when there are several points.",
  "Take these facts only from meetingRecap: leave out what is not there, and never invent a decision, date, price or attachment.",
  "Restating what we said at the meeting is not a new promise.",
  "Cover what meetingRecap.mention asks for: the colleague sending this email wrote it.",
  "meetingRecap.internalNotes were written for our own team: use the facts in them, but never quote them, mention them,",
  "or repeat an opinion about the person or how likely a sale is.",
].join(" ");
