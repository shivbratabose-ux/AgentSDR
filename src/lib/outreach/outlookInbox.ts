/**
 * What reading a Microsoft 365 inbox needs from the database, and the job
 * that reads them. Microsoft can push new mail only to a public address, so
 * these mailboxes are read every couple of minutes instead: replies arrive on
 * an install that has no public address too.
 */
import { and, asc, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { crmConversationMessages, crmConversations } from "@/lib/crm/schema";
import { inboundEvents } from "@/lib/inbox/schema";
import { inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { syncMailboxInbox } from "./gmailSync";
import { mailboxes, outreachEmails } from "./schema";

/** Of these message ids, the ones the inbox sync is done with: ingested, or given up on after `maxAttempts`. */
export async function handledOutlookMessages(ids: string[], since: Date, maxAttempts: number): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const id = sql<string>`${inboundEvents.payload} ->> 'gmailMessageId'`;
  const rows = await db.select({ id }).from(inboundEvents)
    .where(and(
      inOrg(inboundEvents),
      eq(inboundEvents.source, "outlook"),
      // An event is logged after its message arrived.
      sql`${inboundEvents.createdAt} >= ${since.toISOString()}::timestamptz`,
      inArray(id, ids),
    ))
    .groupBy(id)
    .having(sql`bool_or(${inboundEvents.processed}) or count(*) >= ${maxAttempts}`);
  return new Set(rows.map((row) => row.id));
}

/**
 * The thread a message answers, read from the Message-IDs it refers to.
 * Exchange can give a reply a conversation id of its own, so the message we
 * sent decides. Null when it refers to nothing we know.
 */
export async function threadOfReferences(mailboxAddress: string, references: readonly string[]): Promise<string | null> {
  const ids = [...new Set(references)].slice(-50);
  if (ids.length === 0) return null;
  const address = mailboxAddress.toLowerCase();
  const [campaignEmail] = await db.select({ threadId: outreachEmails.threadId }).from(outreachEmails)
    .innerJoin(mailboxes, eq(outreachEmails.mailboxId, mailboxes.id))
    .where(and(inOrg(mailboxes), sql`lower(${mailboxes.emailAddress}) = ${address}`, inArray(outreachEmails.messageId, ids), isNotNull(outreachEmails.threadId)))
    .orderBy(desc(outreachEmails.createdAt)).limit(1);
  if (campaignEmail?.threadId) return campaignEmail.threadId;
  const [message] = await db.select({ threadId: crmConversations.providerThreadId }).from(crmConversationMessages)
    .innerJoin(crmConversations, eq(crmConversationMessages.conversationId, crmConversations.id))
    .where(and(
      inOrg(crmConversations),
      eq(crmConversations.channel, "email"),
      sql`lower(${crmConversations.accountRef}) = ${address}`,
      isNotNull(crmConversations.providerThreadId),
      or(inArray(crmConversationMessages.providerMessageId, ids), inArray(sql`${crmConversationMessages.raw} ->> 'messageId'`, ids)),
    ))
    .orderBy(desc(crmConversationMessages.sentAt)).limit(1);
  return message?.threadId ?? null;
}

export type OutlookInboxSummary = { mailboxes: number; replies: number; failed: number };

/** Reads every connected Microsoft 365 mailbox, each in its organization's scope. One that fails says so on itself and does not stop the rest. */
export async function syncOutlookInboxes(options: Parameters<typeof syncMailboxInbox>[1] = {}): Promise<OutlookInboxSummary> {
  const rows = await db.select({ id: mailboxes.id, organizationId: mailboxes.organizationId, emailAddress: mailboxes.emailAddress })
    .from(mailboxes)
    .where(and(eq(mailboxes.provider, "microsoft"), eq(mailboxes.status, "connected")))
    .orderBy(asc(mailboxes.createdAt));
  const summary: OutlookInboxSummary = { mailboxes: rows.length, replies: 0, failed: 0 };
  for (const row of rows) {
    try {
      const { synced } = await runInOrganization(row.organizationId, () => syncMailboxInbox(row.id, options));
      summary.replies += synced;
    } catch (error) {
      summary.failed += 1;
      console.error(`[outreach/outlookInbox] ${row.emailAddress} could not be read:`, error);
    }
  }
  return summary;
}
