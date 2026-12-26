import "server-only";

import { and, asc, desc, eq, gt, inArray, isNull, lte, ne, notExists, sql } from "drizzle-orm";
import { listOrgMembers } from "@/lib/auth/members";
import { sendAuthEmail, type AuthEmail } from "@/lib/auth/email";
import { organizations } from "@/lib/auth/schema";
import { channelRules } from "@/lib/channels/rules.server";
import { afterParkedSql } from "@/lib/crm/actionGroups.server";
import { waitingRequests } from "@/lib/crm/approvals.server";
import { FOLLOW_UP_EVENT, followUpFromEventData, isFollowUpNoteCurrent } from "@/lib/crm/followUpNote";
import { personCrmRecordIdSql } from "@/lib/crm/records";
import { responsibleMembers } from "@/lib/crm/responsible";
import { crmEvents, crmRecords, crmRecordTasks, crmSequenceRuns } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { threadsNeedingReply } from "@/lib/inbox/attention.server";
import { inboxContacts, inboxMessages } from "@/lib/inbox/schema";
import { people } from "@/lib/leads/schema";
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { waitingNotices } from "./approvals.server";
import { noticeLeads, personName, type NoticeLead } from "./leads.server";
import {
  EMAIL_GAP_MINUTES, EMAIL_WINDOW_HOURS, NOTIFY_WINDOW_DAYS,
  followUpDueNotice, notificationEmail, replyOverdueNotice, taskDueNotice,
  type NewNotice, type NotificationKind,
} from "./rules";
import { notificationPreferences, notifications } from "./schema";
import { addNotices, loadAllSettings } from "./store.server";

/**
 * The `notifications` job (every 5 minutes): works out everything that is due
 * now and whose desk it is on, tells each person once, takes back unread
 * notices that are no longer true, then sends the emails.
 *
 * "Due now" is always the whole list, however old, because it also decides
 * which notices are still true. Only what came due in the last
 * NOTIFY_WINDOW_DAYS is announced.
 */

/** Something due now: who should know, and since when it is due. */
type DueNotice = NewNotice & { since: Date };
type Member = Awaited<ReturnType<typeof listOrgMembers>>[number];

function forDesk(candidates: (string | null)[], members: readonly Member[], since: Date, item: Omit<NewNotice, "userId">): DueNotice[] {
  return responsibleMembers(candidates, members).members.map(({ userId }) => ({ userId, since, ...item }));
}
const deskOf = (lead: NoticeLead) => [lead.ownerUserId, lead.pipelineOwnerUserId];

async function dueTasks(members: readonly Member[], now: Date): Promise<DueNotice[]> {
  const tasks = await db.select({
    id: crmRecordTasks.id, title: crmRecordTasks.title, dueAt: crmRecordTasks.dueAt,
    recordId: crmRecordTasks.crmRecordId, assigneeUserId: crmRecordTasks.assigneeUserId,
  }).from(crmRecordTasks)
    .innerJoin(crmRecords, eq(crmRecords.id, crmRecordTasks.crmRecordId))
    .where(and(
      inOrg(crmRecordTasks), inOrg(crmRecords), eq(crmRecordTasks.status, "open"), lte(crmRecordTasks.dueAt, now),
      ne(crmRecords.workflowState, "closed"),
      // "Follow up later" puts off what was already due, here as in Action required.
      afterParkedSql(sql`${crmRecordTasks.dueAt}`, sql`${crmRecordTasks.crmRecordId}`),
    ));
  const leads = await noticeLeads(tasks.map((task) => task.recordId));
  return tasks.flatMap((task) => {
    const lead = leads.get(task.recordId);
    return lead ? forDesk([task.assigneeUserId, ...deskOf(lead)], members, task.dueAt, taskDueNotice(task, lead)) : [];
  });
}

/**
 * Follow-ups on a person's desk: a date someone chose ("Follow up later"),
 * still so after the AI drafted the message for it, or another date the lead
 * was waiting for. A lead whose sequence is running is the sequence's.
 */
async function dueFollowUps(members: readonly Member[], now: Date): Promise<DueNotice[]> {
  const [scheduled, waiting] = await Promise.all([
    db.selectDistinctOn([crmRecords.id], {
      recordId: crmRecords.id, recordContextVersion: crmRecords.contextVersion, workflowState: crmRecords.workflowState,
      nextActionAt: crmRecords.nextActionAt, eventContextVersion: crmEvents.contextVersion, toData: crmEvents.toData,
      actorRef: crmEvents.actorRef, createdAt: crmEvents.createdAt,
      hasOpenDraft: sql<boolean>`${crmRecords.id} in (select open_draft.crm_record_id from crm_drafts open_draft
        where open_draft.status in ('generating', 'awaiting_review', 'failed', 'delivery_uncertain'))`,
    }).from(crmRecords)
      .innerJoin(crmEvents, eq(crmEvents.crmRecordId, crmRecords.id))
      .where(and(
        inOrg(crmRecords), inOrg(crmEvents), ne(crmRecords.workflowState, "closed"),
        eq(crmEvents.eventType, FOLLOW_UP_EVENT), eq(crmEvents.contextVersion, crmRecords.contextVersion),
      ))
      .orderBy(crmRecords.id, desc(crmEvents.createdAt)),
    db.select({ recordId: crmRecords.id, dueAt: crmRecords.nextActionAt }).from(crmRecords)
      .where(and(
        inOrg(crmRecords), eq(crmRecords.workflowState, "waiting"), lte(crmRecords.nextActionAt, now),
        notExists(db.select({ one: sql`1` }).from(crmSequenceRuns)
          .where(and(eq(crmSequenceRuns.crmRecordId, crmRecords.id), eq(crmSequenceRuns.status, "active")))),
      )),
  ]);
  const due = new Map<string, { recordId: string; dueAt: Date; note: string | null }>();
  for (const row of waiting) if (row.dueAt) due.set(row.recordId, { recordId: row.recordId, dueAt: row.dueAt, note: null });
  for (const row of scheduled) {
    const followUp = followUpFromEventData(row.toData, row);
    if (!followUp || new Date(followUp.dueAt) > now || !isFollowUpNoteCurrent({ ...row, dueAt: followUp.dueAt })) continue;
    due.set(row.recordId, { recordId: row.recordId, dueAt: new Date(followUp.dueAt), note: followUp.note });
  }
  const leads = await noticeLeads([...due.keys()]);
  return [...due.values()].flatMap((followUp) => {
    const lead = leads.get(followUp.recordId);
    return lead ? forDesk(deskOf(lead), members, followUp.dueAt, followUpDueNotice(followUp, lead)) : [];
  });
}

async function overdueReplies(members: readonly Member[], now: Date): Promise<DueNotice[]> {
  const threads = (await threadsNeedingReply([], now)).filter((thread) => thread.overdue);
  if (!threads.length) return [];
  const [{ replyWithinHours }, contacts] = await Promise.all([
    channelRules("general"),
    db.select({
      id: inboxContacts.id, email: inboxContacts.email, firstName: inboxContacts.firstName, lastName: inboxContacts.lastName, company: inboxContacts.company,
      messageId: inboxMessages.id, subject: inboxMessages.subject, recordId: crmRecords.id,
    }).from(inboxMessages)
      .innerJoin(inboxContacts, eq(inboxContacts.id, inboxMessages.contactId))
      .leftJoin(people, and(inOrg(people), sql`lower(${people.email}) = lower(${inboxContacts.email})`))
      .leftJoin(crmRecords, eq(crmRecords.id, personCrmRecordIdSql(people.id)))
      .where(and(inOrg(inboxContacts), inArray(inboxMessages.id, threads.map((thread) => thread.messageId)))),
  ]);
  const leads = await noticeLeads(contacts.flatMap((contact) => contact.recordId ?? []));
  const byMessage = new Map(contacts.map((contact) => [contact.messageId, contact]));
  return threads.flatMap((thread) => {
    const contact = byMessage.get(thread.messageId);
    if (!contact) return [];
    const lead = contact.recordId ? leads.get(contact.recordId) : undefined;
    const overdueSince = new Date(Date.parse(thread.waitingSince) + replyWithinHours * 3_600_000);
    return forDesk(lead ? deskOf(lead) : [], members, overdueSince, replyOverdueNotice(contact, lead ?? { name: personName(contact), company: contact.company }));
  });
}

async function approvalsWaiting(): Promise<DueNotice[]> {
  const requests = await waitingRequests();
  const since = new Map(requests.map((request) => [`approval:${request.id}`, request.createdAt]));
  return (await waitingNotices(requests)).map((item) => ({ ...item, since: since.get(item.dedupeKey)! }));
}

type Unread = { id: string; userId: string; dedupeKey: string };

function unreadNotices(kinds: readonly NotificationKind[]): Promise<Unread[]> {
  return db.select({ id: notifications.id, userId: notifications.userId, dedupeKey: notifications.dedupeKey }).from(notifications)
    .where(and(inOrg(notifications), isNull(notifications.readAt), inArray(notifications.kind, [...kinds])));
}

/**
 * Unread notices that are not due any more: the work was done, moved, or given
 * to someone else. Deleted, not marked read, so that work which becomes due
 * again (a task reopened, or handed back) is announced again.
 */
async function takeBack(unread: readonly Unread[], due: readonly DueNotice[]): Promise<number> {
  const current = new Set(due.map((item) => `${item.userId} ${item.dedupeKey}`));
  const stale = unread.filter((row) => !current.has(`${row.userId} ${row.dedupeKey}`)).map((row) => row.id);
  if (stale.length) await db.delete(notifications).where(and(inOrg(notifications), inArray(notifications.id, stale), isNull(notifications.readAt)));
  return stale.length;
}

/** `replies` reads every unanswered email, so the job asks for it every third run. */
export async function sweepOrganization(options: { now?: Date; replies?: boolean } = {}): Promise<{ added: number; takenBack: number }> {
  const now = options.now ?? new Date();
  const replies = options.replies ?? true;
  const kinds: NotificationKind[] = ["task_due", "follow_up_due", "approval_waiting", ...(replies ? ["reply_overdue" as const] : [])];
  // Read before what is due: a request made meanwhile is then not mistaken for one that is over.
  const unread = await unreadNotices(kinds);
  const members = await listOrgMembers();
  const due = (await Promise.all([
    dueTasks(members, now), dueFollowUps(members, now), approvalsWaiting(), replies ? overdueReplies(members, now) : [],
  ])).flat();
  const takenBack = await takeBack(unread, due);
  const from = now.getTime() - NOTIFY_WINDOW_DAYS * 86_400_000;
  const added = await addNotices(due.filter((item) => item.since.getTime() >= from));
  return { added, takenBack };
}

export type NoticeMailer = { baseUrl: string; send: (email: AuthEmail) => Promise<void> };

/**
 * How notification emails go out, or null when this installation cannot send
 * any. sendAuthEmail writes the message to the log instead when it has no key;
 * lead names must not end up there, nor the notices be marked as emailed.
 */
export function noticeMailer(env: Record<string, string | undefined> = process.env): NoticeMailer | null {
  const baseUrl = publicAppUrl();
  return env.RESEND_API_KEY && env.AUTH_EMAIL_FROM && baseUrl ? { baseUrl, send: sendAuthEmail } : null;
}

/** One email per person who asked for them, with everything still unread that was not emailed before. */
export async function emailNotices(mailer: NoticeMailer | null, now = new Date()): Promise<{ sent: number; failed: number }> {
  const summary = { sent: 0, failed: 0 };
  if (!mailer) return summary;
  const settings = await loadAllSettings();
  for (const member of await listOrgMembers()) {
    const wants = settings.get(member.userId);
    if (!wants?.email || !member.email) continue;
    if (wants.lastEmailedAt && wants.lastEmailedAt.getTime() > now.getTime() - EMAIL_GAP_MINUTES * 60_000) continue;
    const own = and(inOrg(notifications), eq(notifications.userId, member.userId));
    const items = (await db.select().from(notifications).where(and(
      own, isNull(notifications.readAt), isNull(notifications.emailedAt),
      gt(notifications.createdAt, new Date(now.getTime() - EMAIL_WINDOW_HOURS * 3_600_000)),
    )).orderBy(asc(notifications.createdAt))).filter((item) => !wants.off.includes(item.kind));
    if (!items.length) continue;
    try {
      await mailer.send(notificationEmail({ to: member.email, baseUrl: mailer.baseUrl, items }));
      await db.update(notifications).set({ emailedAt: now }).where(and(own, inArray(notifications.id, items.map((item) => item.id))));
      await db.update(notificationPreferences).set({ lastEmailedAt: now })
        .where(and(inOrg(notificationPreferences), eq(notificationPreferences.userId, member.userId)));
      summary.sent += 1;
    } catch (error) {
      // Tried again next time, until the notices are too old to email.
      summary.failed += 1;
      console.error(`[notifications] email to member ${member.userId} failed:`, error instanceof Error ? error.message : error);
    }
  }
  return summary;
}

export type NotificationJobSummary = { organizations: number; added: number; takenBack: number; emailed: number; failed: number };

export async function runNotifications(now = new Date()): Promise<NotificationJobSummary> {
  const summary: NotificationJobSummary = { organizations: 0, added: 0, takenBack: 0, emailed: 0, failed: 0 };
  if (isMigrationControlPaused("notifications")) return summary;
  // Emails go with the full check, so they never name a reply that was answered since.
  const full = now.getMinutes() % 15 < 5;
  // Platform-wide on purpose: this is how the job finds which organizations to visit.
  for (const { id } of await db.select({ id: organizations.id }).from(organizations)) {
    summary.organizations += 1;
    try {
      await runInOrganization(id, async () => {
        const swept = await sweepOrganization({ now, replies: full });
        summary.added += swept.added;
        summary.takenBack += swept.takenBack;
        if (!full) return;
        const mail = await emailNotices(noticeMailer(), now);
        summary.emailed += mail.sent;
        summary.failed += mail.failed;
      });
    } catch (error) {
      summary.failed += 1;
      console.error(`[notifications] organization ${id}:`, error instanceof Error ? error.message : error);
    }
  }
  return summary;
}
