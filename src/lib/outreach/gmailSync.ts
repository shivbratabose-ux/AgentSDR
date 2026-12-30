/**
 * Syncs one mailbox's new inbound mail and feeds each message through the
 * reply bridge. Gmail: called from the Pub/Sub push webhook (real-time) and
 * once a day after the watch renewal as a catch-up sweep (mailboxWatch.ts).
 * Microsoft 365: every couple of minutes (outlookInbox.ts).
 *
 * The cursor only moves past messages that were ingested, skipped, or given
 * up on: a message that fails is retried on the next sync, and after
 * MAX_INGEST_ATTEMPTS failures it is left in the inbound log (with its error)
 * instead of holding back every reply that arrives after it.
 */
import { and, count, eq, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { mailboxes } from "./schema";
import { inboundEvents } from "@/lib/inbox/schema";
import { fetchNewInboundMessages, isStaleHistoryCursorError, testMailboxConnection } from "./gmail";
import * as graphMail from "./graphMail";
import { MAIL_PROVIDER_LABEL } from "./mailProvider";
import { handledOutlookMessages, threadOfReferences } from "./outlookInbox";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { ingestGmailReply } from "./replyBridge";
import { createStepLogger } from "@/lib/debugLog";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";

/** Failed ingests of one message before the sync stops waiting for it. */
export const MAX_INGEST_ATTEMPTS = 3;
/** A Microsoft mailbox is read every couple of minutes, so its messages get more tries: about 20 minutes of them. */
export const MAX_OUTLOOK_INGEST_ATTEMPTS = 10;

type SyncMailboxOptions = {
  fetch?: typeof fetchNewInboundMessages;
  ingest?: typeof ingestGmailReply;
  testConnection?: typeof testMailboxConnection;
  /** How many failed ingests of this message are logged, this one included. */
  failedAttempts?: (gmailMessageId: string, source: string) => Promise<number>;
};

async function failedAttemptsInDb(gmailMessageId: string, source: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(inboundEvents)
    .where(and(
      inOrg(inboundEvents),
      eq(inboundEvents.source, source),
      eq(inboundEvents.processed, false),
      sql`${inboundEvents.payload} ->> 'gmailMessageId' = ${gmailMessageId}`,
    ));
  return Number(row?.n ?? 0);
}

/**
 * Runs inside the mailbox's organization scope — the Pub/Sub webhook resolves
 * the mailbox to its organization and opens the scope before calling this.
 * A mailbox of another organization is simply not found.
 */
export async function syncMailboxInbox(mailboxId: string, options: SyncMailboxOptions = {}) {
  const [mailbox] = await db.select().from(mailboxes).where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId))).limit(1);
  if (!mailbox || mailbox.status !== "connected") return { synced: 0 };
  if (!mailbox.lastHistoryId) return { synced: 0 }; // nothing to diff against yet
  if (!options.fetch && !(await isPlatformConnected(mailbox.provider))) {
    console.log(`[outreach/gmailSync] ${MAIL_PROVIDER_LABEL[mailbox.provider]} is not connected; inbox sync skipped`);
    return { synced: 0 };
  }
  const outlook = mailbox.provider === "microsoft";
  const source = outlook ? "outlook" : "gmail";
  const maxAttempts = outlook ? MAX_OUTLOOK_INGEST_ATTEMPTS : MAX_INGEST_ATTEMPTS;
  const fetchMessages = options.fetch ?? (outlook
    ? (address: string, cursor: string) => graphMail.fetchNewInboundMessages(address, cursor, (ids, since) => handledOutlookMessages(ids, since, maxAttempts))
    : fetchNewInboundMessages);

  let syncResult;
  try {
    syncResult = await fetchMessages(mailbox.emailAddress, mailbox.lastHistoryId);
  } catch (err) {
    // A stale cursor (Gmail's history retention window passed, or the
    // stored id predates it) means every future push would fail identically
    // forever unless we re-bootstrap — jump the cursor to "now" so future
    // pushes resume working. This does mean any mail that arrived between
    // the last successful sync and now is missed; there's no way to recover
    // that once the cursor itself is gone (Gmail's own limitation).
    // Microsoft has no such cursor: its position is a time, and a 404 there is a missing mailbox.
    if (!outlook && isStaleHistoryCursorError(err)) {
      const test = await (options.testConnection ?? testMailboxConnection)(mailbox.emailAddress);
      await db
        .update(mailboxes)
        .set({
          lastHistoryId: test.ok ? test.historyId : mailbox.lastHistoryId,
          lastError: "history cursor expired — re-bootstrapped to current inbox state; messages received during the gap were not synced",
        })
        .where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)));
      return { synced: 0, error: "stale_cursor_rebootstrapped" };
    }

    const message = err instanceof Error ? err.message : String(err);
    await db.update(mailboxes).set({ lastError: `sync failed: ${message}` }).where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)));
    throw err;
  }

  const { messages, newHistoryId } = syncResult;

  let synced = 0;
  const failures: string[] = [];
  const givenUp: string[] = [];
  for (const msg of messages) {
    const log = createStepLogger();
    log.info(`${outlook ? "Outlook" : "Gmail"} inbound message ${msg.gmailMessageId} — processing`);
    try {
      if (outlook) {
        const thread = await threadOfReferences(mailbox.emailAddress, [...(msg.references ?? []), ...(msg.inReplyTo ? [msg.inReplyTo] : [])]);
        if (thread) msg.threadId = thread;
      }
      const result = await (options.ingest ?? ingestGmailReply)(mailbox.emailAddress, msg, log);
      if ("erased" in result) {
        // Nothing of an erased sender is kept but the message's id: the
        // Microsoft sync reads this log to know what it is done with.
        await db.insert(inboundEvents).values({
          organizationId: currentOrganizationId(), source, eventType: "inbound_message", title: null, status: "skipped", steps: [],
          payload: { gmailMessageId: msg.gmailMessageId }, processed: true,
        });
        continue;
      }
      log.finish(result.skipped ? "skipped" : "ok");
      await db.insert(inboundEvents).values({
        organizationId: currentOrganizationId(),
        source,
        eventType: "inbound_message",
        title: msg.fromName || msg.fromEmail || null,
        status: log.status,
        steps: log.steps,
        payload: msg as unknown as object,
        processed: true,
      });
      if (!result.skipped) synced += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log.error(message);
      log.finish("error");
      await db.insert(inboundEvents).values({
        organizationId: currentOrganizationId(),
        source,
        eventType: "inbound_message",
        title: msg.fromName || msg.fromEmail || null,
        status: log.status,
        steps: log.steps,
        payload: msg as unknown as object,
        processed: false,
        error: message,
      });
      const attempts = await (options.failedAttempts ?? failedAttemptsInDb)(msg.gmailMessageId, source);
      if (attempts >= maxAttempts) {
        console.error(`[outreach/gmailSync] gave up on message ${msg.gmailMessageId} after ${attempts} failed attempts: ${message}`);
        givenUp.push(`${msg.gmailMessageId}: ${message}`);
      } else {
        failures.push(`${msg.gmailMessageId}: ${message}`);
      }
    }
  }

  if (failures.length > 0) {
    const message = `sync incomplete; ${failures.length} message(s) require retry: ${failures.join("; ")}`;
    await db.update(mailboxes).set({ lastError: message }).where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)));
    throw new Error(message);
  }

  // A quiet mailbox keeps its position, so an earlier read's error is cleared here too.
  const recovered = outlook && /^sync (failed|incomplete)/.test(mailbox.lastError ?? "");
  if (newHistoryId && (newHistoryId !== mailbox.lastHistoryId || givenUp.length > 0 || recovered)) {
    const lastError = givenUp.length > 0
      ? `skipped ${givenUp.length} message(s) after ${maxAttempts} failed attempts (see inbound log): ${givenUp.join("; ")}`
      : null;
    await db.update(mailboxes).set({ lastHistoryId: newHistoryId, lastError }).where(and(inOrg(mailboxes), eq(mailboxes.id, mailboxId)));
  }

  return { synced };
}
