import "server-only";

import { and, asc, desc, eq, isNotNull, lt, sql } from "drizzle-orm";
import { orgMemberName } from "@/lib/auth/members";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { crmConversationMessages, crmConversations, crmRecords, crmRecordTasks, crmSubcategories } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { openPromises } from "@/lib/inbox/promises";
import { inboxContacts, inboxThreadInsights } from "@/lib/inbox/schema";
import { companies, people } from "@/lib/leads/schema";
import { personName } from "@/lib/notifications/leads.server";
import { leadScores } from "@/lib/scoring/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { whyContact } from "@/lib/today/rules";
import { buildBrief, type MeetingBrief } from "./briefRules";
import { readStoredNotes } from "./notesRules";
import { callRecordings } from "./schema";

const MESSAGES = 4;
const TASKS = 5;

/** What is known about a lead before a meeting at `before`. Read when it is opened, so it is never out of date. */
export async function meetingBrief(recordId: string, before: Date): Promise<MeetingBrief> {
  const [lead] = await db.select({
    personId: people.id, fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email,
    title: people.title, linkedinUrl: people.linkedinUrl, company: companies.name, domain: companies.domain,
    stage: crmSubcategories.name, ownerUserId: crmRecords.ownerUserId, score: leadScores.score, tier: leadScores.tier, reasons: leadScores.reasons,
  }).from(crmRecords)
    .innerJoin(people, and(inOrg(people), eq(people.id, crmRecords.personId)))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .leftJoin(crmSubcategories, eq(crmSubcategories.id, crmRecords.subcategoryId))
    .leftJoin(leadScores, and(inOrg(leadScores), eq(leadScores.personId, people.id)))
    .where(and(inOrg(crmRecords), eq(crmRecords.id, recordId))).limit(1);
  if (!lead) throw new CrmNotFoundError("CRM record", recordId);

  const [messages, insight, recordings, tasks, owner] = await Promise.all([
    db.select({
      direction: crmConversationMessages.direction, channel: crmConversationMessages.channel, subject: crmConversationMessages.subject,
      text: crmConversationMessages.bodyText, at: crmConversationMessages.sentAt,
    }).from(crmConversationMessages)
      .innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
      .where(and(inOrg(crmConversations), eq(crmConversations.crmRecordId, recordId), isNotNull(crmConversationMessages.sentAt)))
      .orderBy(desc(crmConversationMessages.sentAt)).limit(MESSAGES),
    lead.email ? db.select({ summary: inboxThreadInsights.summary, openPoints: inboxThreadInsights.openPoints, promises: inboxThreadInsights.promises, at: inboxThreadInsights.summarizedAt }).from(inboxThreadInsights)
      .innerJoin(inboxContacts, eq(inboxContacts.id, inboxThreadInsights.contactId))
      .where(and(inOrg(inboxThreadInsights), isNotNull(inboxThreadInsights.summary), isNotNull(inboxThreadInsights.summarizedAt), sql`lower(${inboxContacts.email}) = lower(${lead.email})`)).limit(1) : [],
    db.select({ id: callRecordings.id, notes: callRecordings.aiNotes, at: sql<string>`coalesce(${callRecordings.recordingStartAt}, ${callRecordings.scheduledStartAt}, ${callRecordings.createdAt})` }).from(callRecordings)
      .where(and(
        inOrg(callRecordings), eq(callRecordings.crmRecordId, recordId), eq(callRecordings.aiNotesStatus, "ready"),
        lt(sql`coalesce(${callRecordings.recordingStartAt}, ${callRecordings.scheduledStartAt}, ${callRecordings.createdAt})`, sql`${before.toISOString()}::timestamptz`),
      ))
      .orderBy(desc(sql`coalesce(${callRecordings.recordingStartAt}, ${callRecordings.scheduledStartAt}, ${callRecordings.createdAt})`)).limit(1),
    db.select({ title: crmRecordTasks.title, dueAt: crmRecordTasks.dueAt }).from(crmRecordTasks)
      .where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.crmRecordId, recordId), eq(crmRecordTasks.status, "open"))).orderBy(asc(crmRecordTasks.dueAt)).limit(TASKS),
    lead.ownerUserId ? orgMemberName(lead.ownerUserId) : null,
  ]);
  const notes = readStoredNotes(recordings[0]?.notes);
  const known = insight[0];

  return buildBrief({
    person: { name: personName(lead), title: lead.title, linkedinUrl: lead.linkedinUrl },
    company: lead.company || lead.domain ? { name: lead.company, domain: lead.domain } : null,
    stage: lead.stage, owner,
    score: lead.tier && lead.score !== null ? { tier: lead.tier, score: lead.score, why: whyContact(lead.reasons ?? []) } : null,
    conversation: known?.summary && known.at ? { summary: known.summary, openPoints: known.openPoints, promises: openPromises(known.promises), at: known.at } : null,
    messages: messages.flatMap((message) => (message.at ? [{ inbound: message.direction === "inbound", channel: message.channel, subject: message.subject, text: message.text ?? "", at: message.at }] : [])),
    lastMeeting: notes && recordings[0] ? {
      recordingId: recordings[0].id, at: new Date(recordings[0].at), summary: notes.summary, needs: notes.needs, objections: notes.objections, promises: notes.promises, pricing: notes.pricing,
    } : null,
    tasks,
  }, recordId);
}
