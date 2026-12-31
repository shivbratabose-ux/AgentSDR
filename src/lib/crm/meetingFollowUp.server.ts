import "server-only";

import { and, asc, eq, inArray, lte, or } from "drizzle-orm";
import { channelRules } from "@/lib/channels/rules.server";
import { buildMeetingRecap, canFollowUp, hasMeetingContent, type FollowUpEmailRequest, type FollowUpEmailResult } from "@/lib/meetings/followUpEmail";
import { getMeetingLogEntry } from "@/lib/meetings/log";
import type { MeetingEntryRef } from "@/lib/meetings/logRules";
import { mailboxes } from "@/lib/outreach/schema";
import { inOrg } from "@/lib/tenancy/scope";
import type { DraftCompletion } from "./ai/draft";
import { plainMeetingSummary } from "./callHistory";
import { CrmConfigurationValidationError } from "./categories";
import { upsertConversationInTransaction } from "./conversations";
import { writeMeetingFollowUpDraft } from "./drafts";
import { CrmRequestError } from "./http";
import { backfillOutreachHistoryInTransaction } from "./outreachHistory";
import { draftInOrg, lockCrmRecord, type CrmRecord } from "./records";
import { CrmConflictError, type CrmTransaction } from "./repository";
import { crmDrafts, crmSequenceRuns, crmSequenceStepRuns } from "./schema";
import { decideStepChannel, STEP_CHANNEL_FALLBACK_LABELS } from "./stepChannel";
import { loadStepChannelFacts } from "./stepChannel.server";

/** A sequence step due this soon is as good as being written. */
const STEP_SOON_MS = 10 * 60_000;
/** A draft still "generating" after this long was cut off. */
const GENERATING_MS = 5 * 60_000;

type EmailTarget =
  | { conversationId: string }
  | { accountRef: string; providerThreadId: string | null; address: string }
  | { mailboxes: string[] };

/**
 * Which email conversation it goes on: the person's own, else a new one from
 * the mailbox that emailed them, else from the organization's only connected
 * mailbox or the one the person chose. Never another channel.
 */
async function emailTarget(tx: CrmTransaction, record: Pick<CrmRecord, "id" | "personId">, chosen: string | null): Promise<EmailTarget> {
  // The same facts and checks as a sequence step that switches to email.
  const facts = await loadStepChannelFacts(tx, record, { channel: "linkedin" });
  const decision = decideStepChannel("other", facts);
  if (decision.use === "existing") return { conversationId: decision.conversationId };
  if (decision.use === "create") return { accountRef: decision.accountRef, providerThreadId: decision.providerThreadId, address: decision.providerContactId };
  const address = facts.email.address;
  if (!address || (decision.reason !== "no_mailbox_emailed_them" && decision.reason !== "mailbox_not_connected")) {
    throw new CrmConflictError(`No email can be written: ${STEP_CHANNEL_FALLBACK_LABELS[decision.reason ?? "no_email_address"]}`);
  }
  const connected = (await tx.select({ address: mailboxes.emailAddress }).from(mailboxes)
    .where(and(inOrg(mailboxes), eq(mailboxes.status, "connected"))).orderBy(asc(mailboxes.emailAddress))).map((row) => row.address);
  if (!connected.length) throw new CrmConflictError("Connect a mailbox first: Settings → Email");
  const accountRef = chosen ? connected.find((mailbox) => mailbox.toLowerCase() === chosen) : connected.length === 1 ? connected[0] : undefined;
  if (chosen && !accountRef) throw new CrmConfigurationValidationError("That mailbox is not connected");
  return accountRef ? { accountRef, providerThreadId: null, address } : { mailboxes: connected };
}

/** Whether a message to this lead is already written, or about to be. A cut-off or failed try at a meeting's email is cleared away. */
async function alreadyDrafted(tx: CrmTransaction, record: CrmRecord, now: Date): Promise<boolean> {
  const open = await tx.select({ id: crmDrafts.id, status: crmDrafts.status, followUp: crmDrafts.meetingFollowUp, updatedAt: crmDrafts.updatedAt, version: crmDrafts.expectedContextVersion })
    .from(crmDrafts).where(and(draftInOrg(), eq(crmDrafts.crmRecordId, record.id), inArray(crmDrafts.status, ["generating", "awaiting_review", "sending", "delivery_uncertain", "failed"])));
  const cutOff = (draft: (typeof open)[number]) => draft.status === "failed" || (draft.status === "generating" && now.getTime() - draft.updatedAt.getTime() > GENERATING_MS);
  const dead = open.filter((draft) => draft.followUp && cutOff(draft)).map((draft) => draft.id);
  if (dead.length) await tx.update(crmDrafts).set({ status: "discarded", updatedAt: now }).where(inArray(crmDrafts.id, dead));
  if (open.some((draft) => !cutOff(draft) && (draft.version === record.contextVersion || draft.status !== "awaiting_review"))) return true;
  // The stage a meeting's answer moves a lead to can have a recap step of its own.
  const [step] = await tx.select({ id: crmSequenceStepRuns.id }).from(crmSequenceStepRuns)
    .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
    .where(and(
      inOrg(crmSequenceRuns), eq(crmSequenceRuns.crmRecordId, record.id), eq(crmSequenceRuns.status, "active"),
      or(eq(crmSequenceStepRuns.status, "drafting"), and(eq(crmSequenceStepRuns.status, "scheduled"), lte(crmSequenceStepRuns.dueAt, new Date(now.getTime() + STEP_SOON_MS)))),
    )).limit(1);
  return Boolean(step);
}

/** Writes the follow-up email of a meeting as a draft on its lead, for a person to review. */
export async function draftMeetingFollowUp(
  ref: MeetingEntryRef,
  request: FollowUpEmailRequest,
  userId: string | null,
  dependencies: { complete?: DraftCompletion; now?: Date } = {},
): Promise<FollowUpEmailResult> {
  const now = dependencies.now ?? new Date();
  const entry = await getMeetingLogEntry(ref);
  if (!entry.lead || !canFollowUp(entry, now)) {
    throw new CrmConflictError("A follow-up email needs a meeting that took place, with its lead linked and \"What happened?\" answered");
  }
  if (!request.mention && !hasMeetingContent(entry)) throw new CrmConfigurationValidationError("There are no notes of this meeting. Write in a line or two what was agreed.");
  const recordId = entry.lead.recordId;
  const { timeZone } = await channelRules("general");
  const fathom = entry.recording?.summaryMarkdown?.trim();
  const recap = buildMeetingRecap(entry, request.mention, timeZone || "UTC", fathom ? plainMeetingSummary(fathom) : null);

  // Answers that are not a draft leave the transaction without writing one.
  let other: FollowUpEmailResult | null = null;
  class Settled extends Error {}
  const prepare = async (tx: CrmTransaction) => {
    const record = await lockCrmRecord(tx, recordId);
    if (record.workflowState === "closed") throw new CrmConflictError("This lead is closed. Reopen it before writing to them.");
    if (await alreadyDrafted(tx, record, now)) {
      other = { status: "waiting", recordId };
      throw new Settled();
    }
    const target = await emailTarget(tx, record, request.mailbox);
    if ("mailboxes" in target) {
      other = { status: "choose_mailbox", mailboxes: target.mailboxes };
      throw new Settled();
    }
    let conversationId: string;
    if ("conversationId" in target) conversationId = target.conversationId;
    else {
      const { conversation } = await upsertConversationInTransaction(tx, {
        crmRecordId: record.id, personId: record.personId, channel: "email", accountRef: target.accountRef,
        providerThreadId: target.providerThreadId, providerContactId: target.address,
      });
      await backfillOutreachHistoryInTransaction(tx, { conversationId: conversation.id, personId: record.personId, channel: "email", accountRef: conversation.accountRef });
      conversationId = conversation.id;
    }
    return { recordId, conversationId, followUp: { entryId: entry.id, recordingId: entry.recording?.id ?? null, recap } };
  };
  try {
    await writeMeetingFollowUpDraft(prepare, dependencies, null, { userId });
    return { status: "written", recordId };
  } catch (error) {
    if (error instanceof Settled && other) return other;
    if (error instanceof CrmConflictError || error instanceof CrmConfigurationValidationError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    // The runtime's setup messages all name AI Settings (src/lib/ai/server/runtime.ts).
    if (message.includes("AI Settings")) {
      throw new CrmRequestError("Writing this needs the AI, which is not set up yet. An owner or admin can connect OpenRouter in Settings → AI provider.", 409, "AI_NOT_CONNECTED");
    }
    console.error("Meeting follow-up email failed", message);
    throw new CrmRequestError("The AI could not write the email. Try again.", 502, "AI_FAILED");
  }
}
