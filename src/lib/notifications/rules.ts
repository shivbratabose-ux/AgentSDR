/**
 * What people are told about, and in what words. Pure and client-safe: the
 * bell, the settings page and the job all read this; the queries are in the
 * `.server.ts` siblings.
 */
import { parseBriefingSettings, type BriefingSettings } from "@/lib/briefing/settings";

export const NOTIFICATION_KINDS = ["task_due", "follow_up_due", "reply_overdue", "approval_waiting", "approval_decided", "meeting_soon", "briefing", "automation"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];
/** The kinds with an on/off switch. The others come only to someone who asked for them, and are stopped where they were asked for. */
export const SWITCHABLE_KINDS = ["task_due", "follow_up_due", "reply_overdue", "approval_waiting", "approval_decided", "meeting_soon"] as const satisfies readonly NotificationKind[];
export type SwitchableKind = (typeof SWITCHABLE_KINDS)[number];

export const NOTIFICATION_KIND_INFO: Readonly<Record<SwitchableKind, { label: string; description: string }>> = {
  task_due: { label: "Task due", description: "A task assigned to you, or on a lead you own, reaches its due time." },
  follow_up_due: { label: "Follow-up due", description: "A lead you own reaches the day someone chose to follow up." },
  reply_overdue: { label: "Reply overdue", description: "An email from a lead you own has waited longer than your organization's reply time." },
  approval_waiting: { label: "Approval waiting", description: "Someone asks for a message to be approved before it is sent." },
  approval_decided: { label: "Decision on your message", description: "A message you sent for approval is approved, rejected or sent back." },
  meeting_soon: { label: "Meeting soon", description: "A meeting with a lead you own starts within 30 minutes. Opens what to know before it." },
};

export function isSwitchableKind(value: unknown): value is SwitchableKind {
  return (SWITCHABLE_KINDS as readonly unknown[]).includes(value);
}

/** Work that came due longer ago than this is on its page, not announced: the first run, or a week switched off, must not bring a flood. */
export const NOTIFY_WINDOW_DAYS = 7;
/** A notice older than this is not emailed any more. */
export const EMAIL_WINDOW_HOURS = 24;
/** At most one email per person in this time. */
export const EMAIL_GAP_MINUTES = 60;
/** How long notices are kept; longer than NOTIFY_WINDOW_DAYS, or a pruned one would be sent again. */
export const NOTIFICATION_RETENTION_DAYS = 90;
/** How many the bell lists, newest first. */
export const NOTIFICATION_LIST_LIMIT = 50;

export type NotificationItem = {
  id: string;
  kind: NotificationKind;
  title: string;
  body: string | null;
  href: string;
  createdAt: string;
  read: boolean;
};
export type NotificationListResponse = { items: NotificationItem[]; unread: number };

export type NotificationSettings = { off: SwitchableKind[]; email: boolean; briefing: BriefingSettings };
export type NotificationSettingsResponse = NotificationSettings & {
  /** False while this installation cannot send email, so the switch would do nothing. */
  emailAvailable: boolean;
  emailAddress: string;
  /** The organization's, which the briefing time is in. */
  timeZone: string;
  /** Whether this person can approve messages; the "Approval waiting" switch means nothing otherwise. */
  canReview: boolean;
};

/** The settings form's body, or null when it is not one. */
export function parseNotificationSettings(value: unknown): NotificationSettings | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { off, email, briefing: sent, ...rest } = value as Record<string, unknown>;
  if (Object.keys(rest).length || typeof email !== "boolean" || !Array.isArray(off) || !off.every(isSwitchableKind)) return null;
  const briefing = parseBriefingSettings(sent);
  return briefing && { off: SWITCHABLE_KINDS.filter((kind) => off.includes(kind)), email, briefing };
}

const TITLE_MAX = 160;
const BODY_MAX = 200;

/** One line, cut to `max`: titles and subjects come from leads and may hold anything. */
export function oneLine(text: string, max: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1).trimEnd()}…`;
}

/** One thing to tell one person. */
export type NewNotice = { userId: string; kind: NotificationKind; dedupeKey: string; title: string; body: string | null; href: string };

export type LeadLabel = { name: string; company: string | null };
const leadLine = (lead: LeadLabel) => (lead.company ? `${lead.name} · ${lead.company}` : lead.name);

function notice(kind: NotificationKind, dedupeKey: string, title: string, body: string | null, href: string): Omit<NewNotice, "userId"> {
  return { kind, dedupeKey, title: oneLine(title, TITLE_MAX), body: body ? oneLine(body, BODY_MAX) || null : null, href };
}

const recordHref = (recordId: string) => `/crm/records/${recordId}`;

/** The due time is part of the key, so a task moved to a new time is announced again. */
export function taskDueNotice(task: { id: string; title: string; dueAt: Date; recordId: string }, lead: LeadLabel) {
  return notice("task_due", `task:${task.id}:${task.dueAt.toISOString()}`, `Task due: ${task.title}`, leadLine(lead), recordHref(task.recordId));
}

export function followUpDueNotice(followUp: { recordId: string; dueAt: Date; note: string | null }, lead: LeadLabel) {
  return notice("follow_up_due", `follow_up:${followUp.recordId}:${followUp.dueAt.toISOString()}`, `Follow up with ${leadLine(lead)}`, followUp.note, recordHref(followUp.recordId));
}

export function replyOverdueNotice(email: { messageId: string; subject: string | null; recordId: string | null }, lead: LeadLabel) {
  return notice("reply_overdue", `reply:${email.messageId}`, `Reply overdue: ${leadLine(lead)}`, email.subject, email.recordId ? recordHref(email.recordId) : "/outreach/inbox");
}

export const approvalWaitingKey = (approvalId: string) => `approval:${approvalId}`;

export function approvalWaitingNotice(approval: { id: string; requestedBy: string }, lead: LeadLabel) {
  return notice("approval_waiting", approvalWaitingKey(approval.id), `${approval.requestedBy} asks you to approve a message`, `To ${leadLine(lead)}`, "/crm/approvals");
}

export type ApprovalResult = {
  decision: "approve" | "reject" | "request_changes" | "outdated";
  sent: boolean;
  deliveryUnconfirmed: boolean;
  rewritten: boolean;
  problem: string | null;
};

/** What became of a request, for the person who made it. An approval that did not go out must not read as sent. */
export function approvalDecidedNotice(
  approval: { id: string; recordId: string; decidedBy: string; note: string | null },
  result: ApprovalResult,
  lead: LeadLabel,
) {
  const { decidedBy } = approval;
  const said = approval.note?.trim() ? `${decidedBy}: ${approval.note.trim()}` : null;
  const [title, body] = ((): [string, string | null] => {
    if (result.decision === "outdated") return [`Ask again: your message to ${lead.name} was not decided`, "The message, its recipient or the conversation changed after you asked."];
    if (result.decision === "reject") return [`${decidedBy} rejected your message to ${lead.name}`, said];
    if (result.decision === "request_changes") {
      return result.rewritten
        ? [`${decidedBy} asked for changes to your message to ${lead.name}`, `${said ? `${said} ` : ""}The AI rewrote it and it is waiting for approval again.`]
        : [`${decidedBy} asked for changes to your message to ${lead.name}`, said ?? "Edit it and send it for approval again."];
    }
    if (result.sent) return [`${decidedBy} approved your message to ${lead.name}, and it was sent`, result.problem ?? said];
    if (result.deliveryUnconfirmed) return [`${decidedBy} approved your message to ${lead.name}, but it may not have been delivered`, "Check the lead before sending it again."];
    return [`${decidedBy} approved your message to ${lead.name}, but it was not sent`, result.problem];
  })();
  return notice("approval_decided", `decision:${approval.id}`, title, body, recordHref(approval.recordId));
}

export const MEETING_SOON_MINUTES = 30;

/** The start is part of the key, so a meeting moved to a new time is announced again. */
export function meetingSoonNotice(meeting: { id: string; startAt: string; title: string | null }, lead: LeadLabel) {
  return notice("meeting_soon", `meeting:${meeting.id}:${meeting.startAt}`, `Meeting soon: ${leadLine(lead)}`, meeting.title, `/crm/meetings?m=mt:${meeting.id}`);
}

/** How a run went; `null` when it failed. Counts only: the page shows who. */
export function automationNotice(automation: { id: string; name: string; runId: string }, result: { found: number; tasks: number | null } | null) {
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const outcome = !result ? "It did not run. It is tried again at its next time."
    : result.tasks === null ? `${count(result.found, "lead")} found` : `${count(result.tasks, "task")} added`;
  return notice("automation", `automation:${automation.runId}`, automation.name, outcome, `/crm/automations?show=${automation.id}`);
}

/** "just now", "5 min ago", "3 h ago", "2 days ago". */
export function agoLabel(iso: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - Date.parse(iso)) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? "yesterday" : `${days} days ago`;
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** The frame every email to a colleague shares; the arguments are HTML. */
export function emailPage(title: string, rows: string, footer: string): string {
  return `<!doctype html><html><body style="margin:0;background:#f5f7fa;font-family:Inter,Arial,sans-serif;color:#0e121b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:40px 16px">
<table role="presentation" width="100%" style="max-width:520px;background:#ffffff;border-radius:16px;padding:32px" cellpadding="0" cellspacing="0">
<tr><td style="font-size:20px;font-weight:600;padding-bottom:16px">${title}</td></tr>
${rows}
<tr><td style="padding-top:20px;border-top:1px solid #e1e4ea;font-size:13px;line-height:1.6;color:#99a0ae">${footer}</td></tr>
</table></td></tr></table></body></html>`;
}

const EMAIL_ITEMS = 10;

/** One email for everything unread since the last one. */
export function notificationEmail(input: { to: string; baseUrl: string; items: readonly Pick<NotificationItem, "title" | "body" | "href">[] }) {
  const { items, baseUrl } = input;
  const shown = items.slice(0, EMAIL_ITEMS);
  const more = items.length - shown.length;
  const subject = items.length === 1 ? items[0]!.title : `${items.length} things need you in AgentSDR`;
  const settings = `${baseUrl}/settings/notifications`;
  const text = [
    ...shown.map((item) => [item.title, item.body, `${baseUrl}${item.href}`].filter(Boolean).join("\n")),
    ...(more ? [`And ${more} more in AgentSDR: ${baseUrl}`] : []),
    `Choose what you are told about: ${settings}`,
  ].join("\n\n");
  const rows = shown.map((item) => `<tr><td style="padding:14px 0;border-top:1px solid #e1e4ea;font-size:15px;line-height:1.5"><a href="${escapeHtml(`${baseUrl}${item.href}`)}" style="color:#335cff;font-weight:600;text-decoration:none">${escapeHtml(item.title)}</a>${item.body ? `<div style="color:#525866;padding-top:2px">${escapeHtml(item.body)}</div>` : ""}</td></tr>`).join("");
  const html = emailPage("AgentSDR", rows, `${more ? `And ${more} more in AgentSDR.<br>` : ""}<a href="${escapeHtml(settings)}" style="color:#99a0ae">Choose what you are told about</a>`);
  return { to: input.to, subject, text, html };
}
