import "server-only";

import { and, count, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { channelRules } from "@/lib/channels/rules.server";
import { personCrmRecordIdSql } from "@/lib/crm/records";
import { crmConversationMessages, crmConversations, crmPersonContactPolicies, crmRecords, crmSubcategories } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import type { MachineMail } from "@/lib/email/machineMail";
import { people } from "@/lib/leads/schema";
import { leadScores } from "@/lib/scoring/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { judgeAttention, NEEDS_REPLY_WINDOW_DAYS, type Attention } from "./attention";
import { inboxContacts, inboxMessages, inboxThreadInsights } from "./schema";

/** The most unanswered conversations read at once; the newest win. */
const MAX_THREADS = 2_000;
const BODY_CHARS = 4_000;

export type ThreadAttention = Attention & {
  contactId: string;
  /** The latest received email, which the flags are about. */
  messageId: string;
  handled: boolean;
};

const receivedAt = sql`coalesce(${inboxMessages.sentAt}, ${inboxMessages.createdAt})`;

/** The conversation's newest received email. */
const isLatestInbound = sql`${inboxMessages.id} = (
  SELECT latest.id FROM ${inboxMessages} latest
  WHERE latest.lead_id = ${inboxContacts.id} AND latest.direction = 'inbound'
  ORDER BY coalesce(latest.sent_at, latest.created_at) DESC, latest.id DESC
  LIMIT 1
)`;

/** The newest message either way is what a summary must cover to be current. */
const latestMessageId = sql<string>`(
  SELECT newest.id FROM ${inboxMessages} newest
  WHERE newest.lead_id = ${inboxContacts.id}
  ORDER BY coalesce(newest.sent_at, newest.created_at) DESC, newest.id DESC
  LIMIT 1
)`;

/**
 * Whether something went out to them after it: from this inbox, or on any
 * channel the CRM records (a WhatsApp message answers an email too). It must
 * also have been recorded later, so an email that synced late is not called
 * answered by something sent before anyone could see it (the same rule as
 * inboundAnsweredSince, src/lib/crm/manualOutbound.ts).
 *
 * A reply typed in Gmail or Outlook itself is recorded nowhere, so the person
 * marks that email "no reply needed".
 */
const answered = sql<boolean>`(
  EXISTS (
    SELECT 1 FROM ${inboxMessages} sent
    WHERE sent.lead_id = ${inboxContacts.id} AND sent.direction = 'outbound'
      AND coalesce(sent.sent_at, sent.created_at) >= ${receivedAt} AND sent.created_at > ${inboxMessages.createdAt}
  ) OR EXISTS (
    SELECT 1 FROM ${crmConversationMessages} said
    JOIN ${crmConversations} talk ON talk.id = said.conversation_id
    WHERE talk.person_id = ${people.id} AND said.direction = 'outbound'
      AND said.sent_at >= ${receivedAt} AND said.created_at > ${inboxMessages.createdAt}
  )
)`;

const handled = sql<boolean>`coalesce(${inboxThreadInsights.handledMessageId} = ${inboxMessages.id}, false)`;

/**
 * The flags of the conversations `where` selects, each judged on its latest
 * received email. The conditions may name inbox_contacts, inbox messages, the
 * person's CRM record and its stage, all of which are joined.
 */
async function judgeThreads(where: SQL[], now: Date): Promise<ThreadAttention[]> {
  const { replyWithinHours } = await channelRules("general");
  const rows = await db
    .select({
      contactId: inboxContacts.id,
      messageId: inboxMessages.id,
      at: sql<Date>`${receivedAt}`.mapWith(inboxMessages.createdAt),
      fromEmail: sql<string | null>`coalesce(${inboxMessages.fromEmail}, ${inboxContacts.email})`,
      subject: inboxMessages.subject,
      bodyText: sql<string | null>`left(${inboxMessages.bodyText}, ${BODY_CHARS})`,
      machine: sql<MachineMail | null>`${inboxMessages.raw} ->> 'machine'`,
      starred: inboxMessages.important,
      answered,
      handled,
      doNotContact: sql<boolean>`coalesce(${crmPersonContactPolicies.doNotContact}, false)`,
      workflowState: crmRecords.workflowState,
      categoryKey: crmRecords.categoryKey,
      subcategoryKey: crmSubcategories.key,
      leadTier: leadScores.tier,
      urgency: inboxThreadInsights.urgency,
      summaryCurrent: sql<boolean>`coalesce(${inboxThreadInsights.coveredMessageId} = ${latestMessageId}, false)`,
    })
    .from(inboxMessages)
    .innerJoin(inboxContacts, eq(inboxMessages.contactId, inboxContacts.id))
    .leftJoin(people, and(inOrg(people), sql`lower(${people.email}) = lower(${inboxContacts.email})`))
    .leftJoin(crmRecords, eq(crmRecords.id, personCrmRecordIdSql(people.id)))
    .leftJoin(crmSubcategories, eq(crmSubcategories.id, crmRecords.subcategoryId))
    .leftJoin(crmPersonContactPolicies, eq(crmPersonContactPolicies.personId, people.id))
    .leftJoin(leadScores, and(inOrg(leadScores), eq(leadScores.personId, people.id)))
    .leftJoin(inboxThreadInsights, and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.contactId, inboxContacts.id)))
    .where(and(inOrg(inboxContacts), eq(inboxMessages.direction, "inbound"), isLatestInbound, ...where))
    .orderBy(desc(receivedAt))
    .limit(MAX_THREADS);

  return rows.map((row) => ({
    contactId: row.contactId,
    messageId: row.messageId,
    handled: row.handled,
    ...judgeAttention({
      receivedAt: row.at,
      fromEmail: row.fromEmail,
      subject: row.subject,
      bodyText: row.bodyText,
      machine: row.machine,
      starred: row.starred,
      answered: row.answered,
      handled: row.handled,
      doNotContact: row.doNotContact,
      crm: row.workflowState ? { workflowState: row.workflowState, categoryKey: row.categoryKey, subcategoryKey: row.subcategoryKey } : null,
      leadTier: row.leadTier,
      aiUrgency: row.summaryCurrent ? row.urgency : null,
    }, { now, replyWithinHours }),
  }));
}

/** The conversations waiting for an answer, narrowed by the inbox's own filters. */
export async function threadsNeedingReply(filters: SQL[] = [], now = new Date()): Promise<ThreadAttention[]> {
  const threads = await judgeThreads([
    sql`${receivedAt} >= ${new Date(now.getTime() - NEEDS_REPLY_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString()}::timestamptz`,
    sql`NOT ${answered}`,
    sql`NOT ${handled}`,
    ...filters,
  ], now);
  return threads.filter((thread) => thread.needsReply);
}

/** Who sent these emails, and their CRM record when they have one. */
export async function threadSenders(messageIds: readonly string[]) {
  if (!messageIds.length) return [];
  return db.select({
    id: inboxContacts.id, email: inboxContacts.email, firstName: inboxContacts.firstName, lastName: inboxContacts.lastName, company: inboxContacts.company,
    messageId: inboxMessages.id, subject: inboxMessages.subject, recordId: crmRecords.id,
  }).from(inboxMessages)
    .innerJoin(inboxContacts, eq(inboxContacts.id, inboxMessages.contactId))
    .leftJoin(people, and(inOrg(people), sql`lower(${people.email}) = lower(${inboxContacts.email})`))
    .leftJoin(crmRecords, eq(crmRecords.id, personCrmRecordIdSql(people.id)))
    .where(and(inOrg(inboxContacts), inArray(inboxMessages.id, [...messageIds])));
}

/** Flags for the rows of one page, keyed by the email they belong to. */
export async function attentionByMessage(contactIds: string[]): Promise<Map<string, ThreadAttention>> {
  if (!contactIds.length) return new Map();
  const threads = await threadsNeedingReply([inArray(inboxContacts.id, [...new Set(contactIds)])]);
  return new Map(threads.map((thread) => [thread.messageId, thread]));
}

/** The open conversation's flags, also when it needs no reply; null when nothing was received. */
export async function attentionForContact(contactId: string): Promise<ThreadAttention | null> {
  return (await judgeThreads([eq(inboxContacts.id, contactId)], new Date()))[0] ?? null;
}

/**
 * Marks one received email "no reply needed", or takes the mark back. It is
 * kept for that email only, so the next one they send needs a reply again.
 * False when the email is not in this organization's inbox.
 */
export async function setNoReplyNeeded(contactId: string, messageId: string, noReplyNeeded: boolean, userId: string): Promise<boolean> {
  const [found] = await db.select({ total: count() }).from(inboxMessages)
    .innerJoin(inboxContacts, eq(inboxContacts.id, inboxMessages.contactId))
    .where(and(inOrg(inboxContacts), eq(inboxContacts.id, contactId), eq(inboxMessages.id, messageId), eq(inboxMessages.direction, "inbound")));
  if (!found?.total) return false;
  const now = new Date();
  if (!noReplyNeeded) {
    await db.update(inboxThreadInsights)
      .set({ handledMessageId: null, handledByUserId: null, handledAt: null, updatedAt: now })
      .where(and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.contactId, contactId), eq(inboxThreadInsights.handledMessageId, messageId)));
    return true;
  }
  const mark = { handledMessageId: messageId, handledByUserId: userId, handledAt: now, updatedAt: now };
  await db.insert(inboxThreadInsights).values({ organizationId: currentOrganizationId(), contactId, ...mark })
    .onConflictDoUpdate({ target: inboxThreadInsights.contactId, set: mark });
  return true;
}
