import "server-only";

import { and, asc, eq, sql } from "drizzle-orm";
import { completeStructuredWithOpenRouter, type StructuredCompletionInput } from "@/lib/ai/server/structuredCompletion";
import { CrmRequestError } from "@/lib/crm/http";
import { crmConversationMessages } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { getPrompt } from "@/lib/observability/langfuse";
import { fillPrompt } from "@/lib/prompts/template";
import { resolveTemplates } from "@/lib/prompts/templates.server";
import { correctedModel, wasCorrected } from "@/lib/memory/rules";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { findCrmConversationForInboxContact } from "./crmContext.server";
import { inboxContacts, inboxMessages, inboxThreadInsights } from "./schema";
import { readThreadSummary, summaryContext, summaryJsonSchema, type SummaryMessage, type ThreadSummary } from "./threadSummary";

const TIMEOUT_MS = 45_000;
const MAX_OUTPUT_TOKENS = 4_000;
const SUMMARY_PROMPTS = ["inbox/thread-summary-system", "inbox/thread-summary-user"] as const;

export type SummaryCompletion = (input: StructuredCompletionInput) => Promise<{ text: string; model?: string }>;

type ThreadMessages = { messages: SummaryMessage[]; newest: { id: string; at: Date } };

/**
 * The whole conversation. The inbox stores what was received and what was sent
 * from the CRM; the campaign emails that started it are only on the CRM
 * conversation, so those are added. Null when the contact is not in this
 * organization or has no messages.
 */
async function loadThread(contactId: string): Promise<ThreadMessages | null> {
  const rows = await db.select({
    id: inboxMessages.id, direction: inboxMessages.direction, key: inboxMessages.providerMessageKey, fromEmail: inboxMessages.fromEmail,
    subject: inboxMessages.subject, bodyText: inboxMessages.bodyText, sentAt: inboxMessages.sentAt, createdAt: inboxMessages.createdAt,
    crmMessageId: sql<string | null>`${inboxMessages.raw} ->> 'crmConversationMessageId'`,
  }).from(inboxMessages)
    .innerJoin(inboxContacts, eq(inboxContacts.id, inboxMessages.contactId))
    .where(and(inOrg(inboxContacts), eq(inboxContacts.id, contactId)))
    .orderBy(asc(sql`coalesce(${inboxMessages.sentAt}, ${inboxMessages.createdAt})`), asc(inboxMessages.id));
  const last = rows.at(-1);
  if (!last) return null;
  const at = (row: (typeof rows)[number]) => row.sentAt ?? row.createdAt ?? new Date(0);
  const messages: SummaryMessage[] = rows.map((row) => ({
    id: row.id, from: row.direction === "inbound" ? "them" : "us", sender: row.fromEmail, at: at(row), subject: row.subject, text: row.bodyText ?? "",
  }));

  const conversation = await findCrmConversationForInboxContact(contactId);
  if (conversation) {
    const known = new Set(rows.flatMap((row) => [row.key, row.crmMessageId]));
    const sameText = new Set(messages.map((message) => message.text.trim()));
    const sent = await db.select({
      id: crmConversationMessages.id, key: crmConversationMessages.idempotencyKey, accountRef: crmConversationMessages.accountRef,
      subject: crmConversationMessages.subject, bodyText: crmConversationMessages.bodyText, sentAt: crmConversationMessages.sentAt,
    }).from(crmConversationMessages)
      .where(and(eq(crmConversationMessages.conversationId, conversation.id), eq(crmConversationMessages.direction, "outbound")));
    for (const row of sent) {
      if (known.has(row.id) || known.has(row.key) || sameText.has(row.bodyText.trim())) continue;
      messages.push({ id: row.id, from: "us", sender: row.accountRef, at: row.sentAt, subject: row.subject, text: row.bodyText });
    }
  }
  return { messages, newest: { id: last.id, at: at(last) } };
}

/** The stored summary, or null when there is none. `newestMessageId` is the conversation's newest message now. */
export async function loadThreadSummary(contactId: string, newestMessageId: string | null): Promise<ThreadSummary | null> {
  const [row] = await db.select().from(inboxThreadInsights)
    .where(and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.contactId, contactId))).limit(1);
  if (!row?.summary || !row.coveredMessageId || !row.urgency || !row.summarizedAt) return null;
  return {
    summary: row.summary,
    openPoints: row.openPoints,
    urgency: row.urgency,
    urgencyReason: row.urgencyReason ?? "",
    coveredMessageId: row.coveredMessageId,
    stale: row.coveredMessageId !== newestMessageId,
    createdAt: row.summarizedAt.toISOString(),
  };
}

/** Two people opening the same conversation share one AI call. */
const running = new Map<string, Promise<void>>();

/**
 * Summarizes the conversation and stores the result, unless a current one is
 * there already (`again` asks for a new one anyway). A summary written from an
 * older message never replaces one written from a newer message.
 */
export async function summarizeThread(
  contactId: string,
  options: { again?: boolean; complete?: SummaryCompletion } = {},
): Promise<ThreadSummary> {
  const thread = await loadThread(contactId);
  if (!thread) throw new CrmRequestError("This conversation was not found.", 404, "NOT_FOUND");
  const current = await loadThreadSummary(contactId, thread.newest.id);
  if (current && !current.stale && !options.again) return current;

  const key = `${currentOrganizationId()}:${contactId}:${thread.newest.id}`;
  let work = running.get(key);
  if (!work) {
    work = writeSummary(contactId, thread, options.complete).finally(() => running.delete(key));
    running.set(key, work);
  }
  await work;

  const [newest] = await db.select({ id: inboxMessages.id }).from(inboxMessages).where(eq(inboxMessages.contactId, contactId))
    .orderBy(sql`coalesce(${inboxMessages.sentAt}, ${inboxMessages.createdAt}) DESC`, sql`${inboxMessages.id} DESC`).limit(1);
  const saved = await loadThreadSummary(contactId, newest?.id ?? null);
  if (!saved) throw new CrmRequestError("This conversation was not found.", 404, "NOT_FOUND");
  return saved;
}

async function writeSummary(contactId: string, thread: ThreadMessages, complete: SummaryCompletion = completeStructuredWithOpenRouter): Promise<void> {
  const { templates, prompts } = await resolveTemplates(SUMMARY_PROMPTS);
  const tool = await getPrompt("inbox/thread-summary-tool");
  const [kept] = await db.select({ summary: inboxThreadInsights.summary, openPoints: inboxThreadInsights.openPoints, model: inboxThreadInsights.model })
    .from(inboxThreadInsights).where(and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.contactId, contactId))).limit(1);
  const corrected = kept?.summary && wasCorrected(kept.model) ? { summary: kept.summary, openPoints: kept.openPoints } : null;
  let content: ReturnType<typeof readThreadSummary>;
  let model: string | null = null;
  try {
    const answer = await complete({
      systemPrompt: fillPrompt(templates["inbox/thread-summary-system"], {}),
      userPrompt: fillPrompt(templates["inbox/thread-summary-user"], { context_json: summaryContext(thread.messages, new Date(), corrected) }),
      jsonSchema: summaryJsonSchema(),
      schemaName: "thread_summary",
      schemaDescription: tool.text,
      timeoutMs: TIMEOUT_MS,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      accept: (text) => { readThreadSummary(text); },
      trace: { name: "inbox-thread-summary", prompts: [...prompts, tool], metadata: { inboxContactId: contactId, messages: thread.messages.length } },
    });
    content = readThreadSummary(answer.text);
    model = corrected ? correctedModel(answer.model) : answer.model ?? null;
  } catch (error) {
    throw summaryFailure(error);
  }

  const now = new Date();
  const values = { ...content, coveredMessageId: thread.newest.id, coveredMessageAt: thread.newest.at, model, summarizedAt: now, updatedAt: now };
  await db.insert(inboxThreadInsights).values({ organizationId: currentOrganizationId(), contactId, ...values })
    .onConflictDoUpdate({
      target: inboxThreadInsights.contactId,
      set: values,
      setWhere: sql`${inboxThreadInsights.coveredMessageAt} IS NULL OR ${inboxThreadInsights.coveredMessageAt} <= excluded.covered_message_at`,
    });
}

/** The runtime's setup messages all name AI Settings (src/lib/ai/server/runtime.ts). */
function summaryFailure(error: unknown): CrmRequestError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("AI Settings")) {
    return new CrmRequestError("Summaries need the AI, which is not set up yet. An owner or admin can connect OpenRouter in Settings → AI provider.", 409, "AI_NOT_CONNECTED");
  }
  console.error("Conversation summary failed", message);
  return new CrmRequestError("The AI could not summarize this conversation. Try again.", 502, "AI_FAILED");
}
