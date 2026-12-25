/**
 * Approving messages before they reach a lead: the pure rules. The
 * organization switches it on in Settings → General ("Approve messages before
 * they are sent", src/lib/channels/rules.ts); src/lib/crm/approvals.server.ts
 * enforces it inside every send.
 *
 * Client-safe: no database or server imports.
 */

/** The meeting a draft books, moves or cancels as it is sent, as the reviewer approves it. */
export type ApprovalMeeting = {
  action: string;
  startAt: string | null;
  timeZone: string;
  attendeeEmail: string | null;
  fromBookingUid: string | null;
};

/** Everything about a send that a reviewer approves. Text is as written, before links are filled in. */
export type ApprovalContent = {
  channel: string;
  /** Our mailbox, LinkedIn account or WhatsApp number. */
  accountRef: string;
  /** The thread or chat it goes into, and the person's id there. */
  threadId: string | null;
  contactId: string | null;
  toEmail: string | null;
  toPhone: string | null;
  cc: string[];
  bcc: string[];
  subject: string | null;
  bodyText: string;
  bodyHtml: string | null;
  meeting: ApprovalMeeting | null;
};

const address = (value: string | null): string | null => value?.trim().toLowerCase() || null;
const addresses = (values: string[]): string[] =>
  [...new Set(values.map((value) => value.trim().toLowerCase()).filter(Boolean))].sort();
const instant = (value: string | null): string | null => {
  if (!value) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? value : new Date(at).toISOString();
};

/**
 * The text a send's fingerprint is taken of. Two sends that reach the same
 * people from the same account with the same words agree; the order or case
 * of addresses and how a date is written do not matter.
 */
export function approvalFingerprintText(content: ApprovalContent): string {
  const { meeting } = content;
  return JSON.stringify([
    content.channel,
    content.accountRef,
    content.threadId,
    content.contactId,
    address(content.toEmail),
    content.toPhone?.trim() || null,
    addresses(content.cc),
    addresses(content.bcc),
    content.subject?.trim() || null,
    content.bodyText.trim(),
    content.bodyHtml?.trim() || null,
    meeting
      ? [meeting.action, instant(meeting.startAt), meeting.timeZone, address(meeting.attendeeEmail), meeting.fromBookingUid]
      : null,
  ]);
}

/**
 * Who is sending. `system` is the automatic follow-up sender. `assistant` is
 * an AI assistant or API key: it may ask, but never counts as the reviewer,
 * even when it acts for one.
 */
export type CrmSender =
  | { kind: "person"; userId: string; name: string; canReview: boolean }
  | { kind: "assistant"; userId: string | null; name: string }
  | { kind: "system" };

export type SendGate = "send" | "send_and_record_approval" | "needs_approval";

/**
 * Whether a send may go out now.
 * - Approval off, or this exact content already approved: send.
 * - A reviewer sending it themselves has approved it by doing so; recorded.
 * - The automatic sender may send what its sequence wrote, since a reviewer
 *   switched that on. Once anyone has edited or rewritten the draft
 *   (revision above 1) it is a person's message and needs approval.
 */
export function sendGate(input: { required: boolean; approved: boolean; sender: CrmSender; revision: number }): SendGate {
  if (!input.required || input.approved) return "send";
  if (input.sender.kind === "person" && input.sender.canReview) return "send_and_record_approval";
  if (input.sender.kind === "system" && input.revision === 1) return "send";
  return "needs_approval";
}

export const APPROVAL_DECISIONS = ["approve", "reject", "request_changes"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const APPROVAL_NOTE_MAX = 4_000;

/** Why a decision cannot be recorded, or null. Sending something back needs a reason; approving does not. */
export function approvalNoteError(decision: ApprovalDecision, note: string | null): string | null {
  if (decision === "request_changes" && !note?.trim()) return "Say what should change";
  if (decision === "reject" && !note?.trim()) return "Say why this is rejected";
  if (note && note.length > APPROVAL_NOTE_MAX) return `The note can be at most ${APPROVAL_NOTE_MAX} characters`;
  return null;
}

export const SENT_FOR_APPROVAL = "Sent for approval. It goes out once a reviewer approves it.";

export type ApprovalPolicy = { required: boolean; canReview: boolean };

/** GET /api/crm/approvals. */
export type ApprovalItem = {
  id: string;
  draftId: string;
  recordId: string;
  status: "pending" | "approved" | "rejected" | "changes_requested" | "cancelled";
  /** The draft's own status, e.g. "sent" once an approved message went out. */
  draftStatus: string;
  person: { name: string; title: string | null; company: string | null };
  content: ApprovalContent;
  closesLead: boolean;
  /** The lead's latest message, which this answers. */
  latestInbound: { text: string; at: string | null } | null;
  requestedBy: string;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  note: string | null;
  /** Whether the AI can rewrite it from the reviewer's note (a hand-written draft it cannot). */
  canRewrite: boolean;
};
export type ApprovalsResponse = { policy: ApprovalPolicy; approvals: ApprovalItem[]; pending: number };

/** POST /api/crm/approvals/:id/decision. The decision stands even when `problem` says the next step failed. */
export type ApprovalDecisionResponse = {
  decision: ApprovalDecision;
  sent: boolean;
  /** The provider never confirmed the send: it may have arrived, so it must be checked, not sent again. */
  deliveryUnconfirmed: boolean;
  rewritten: boolean;
  problem: string | null;
};
