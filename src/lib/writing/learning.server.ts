import "server-only";

import { and, desc, eq, notInArray } from "drizzle-orm";
import { members } from "@/lib/auth/schema";
import { draftBody } from "@/lib/crm/draftEnvelope";
import { crmDraftApprovals, crmDrafts, crmRecords } from "@/lib/crm/schema";
import { CrmConfigurationValidationError } from "@/lib/crm/categories";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { hideDetails, learnedFrom, MAX_LEARNED_KEPT, MAX_LEARNED_LENGTH, MIN_LEARNED_LENGTH, pickLearned, type LearnedMessage, type LearnedResponse } from "./learning";
import { writingLearnedMessages, writingProfiles } from "./schema";
import type { WritingChannel } from "./style";

type Reader = Pick<typeof db, "select">;

const mine = (userId: string) => and(inOrg(writingLearnedMessages), eq(writingLearnedMessages.userId, userId));

/** On unless the person switched it off; false for someone who is no longer a member. */
async function learningEnabled(userId: string, executor: Reader = db): Promise<boolean> {
  const [row] = await executor.select({ learn: writingProfiles.learnFromSent }).from(members)
    .leftJoin(writingProfiles, and(eq(writingProfiles.userId, members.userId), eq(writingProfiles.organizationId, members.organizationId)))
    .where(and(inOrg(members), eq(members.userId, userId))).limit(1);
  return Boolean(row) && row!.learn !== false;
}

/** The person's messages the writer may learn from on this channel. */
export async function loadLearnedMessages(userId: string | null | undefined, channel: WritingChannel, executor: Reader = db): Promise<LearnedMessage[]> {
  if (!userId || !(await learningEnabled(userId, executor))) return [];
  const rows = await executor.select({
    kind: writingLearnedMessages.kind, firstDraft: writingLearnedMessages.firstDraft, body: writingLearnedMessages.body,
  }).from(writingLearnedMessages)
    .where(and(mine(userId), eq(writingLearnedMessages.channel, channel)))
    .orderBy(desc(writingLearnedMessages.createdAt), desc(writingLearnedMessages.id));
  return pickLearned(rows);
}

/**
 * Keep a message that was just sent, for the person whose words it is: whoever
 * wrote its text (crm_drafts.edited_by_user_id), never the reviewer who let it
 * through. The AI's own text, sent as it was, counts as approved wording only
 * for the person who sent it on a lead that is theirs or nobody's: on a
 * colleague's lead it follows the colleague's style.
 */
async function learn(draftId: string, sentByUserId: string | null): Promise<void> {
  const [row] = await db.select({
    draft: crmDrafts, ownerUserId: crmRecords.ownerUserId,
    fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, companyName: companies.name,
  }).from(crmDrafts)
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .innerJoin(people, eq(people.id, crmRecords.personId))
    .leftJoin(companies, eq(companies.id, people.companyId))
    .where(and(inOrg(crmRecords), inOrg(people), eq(crmDrafts.id, draftId), eq(crmDrafts.status, "sent"))).limit(1);
  if (!row) return;
  const { draft } = row;
  let approver = sentByUserId && (!row.ownerUserId || row.ownerUserId === sentByUserId) ? sentByUserId : null;
  if (approver) {
    // Sent by approving someone else's request: the reviewer checked it, it is not how they write.
    const [approval] = await db.select({ requestedBy: crmDraftApprovals.requestedByUserId }).from(crmDraftApprovals)
      .where(and(eq(crmDraftApprovals.draftId, draft.id), eq(crmDraftApprovals.status, "approved")))
      .orderBy(desc(crmDraftApprovals.decidedAt)).limit(1);
    if (approval && approval.requestedBy !== approver) approver = null;
  }
  const userId = draft.editedByUserId ?? approver;
  if (!userId || !(await learningEnabled(userId))) return;
  const learned = learnedFrom({
    aiText: draft.aiBodyText,
    sentText: draftBody(draft).text,
    personWrote: draft.editedByUserId !== null,
    personApproved: approver !== null && approver === userId,
    details: { names: [row.fullName, row.firstName, row.lastName], companies: [row.companyName] },
  });
  if (!learned) return;
  // The same template sent to many leads would otherwise crowd out everything else.
  await db.delete(writingLearnedMessages)
    .where(and(mine(userId), eq(writingLearnedMessages.channel, draft.channel), eq(writingLearnedMessages.body, learned.body)));
  await db.insert(writingLearnedMessages)
    .values({ organizationId: currentOrganizationId(), userId, draftId: draft.id, channel: draft.channel, ...learned })
    .onConflictDoNothing({ target: writingLearnedMessages.draftId });
  const kept = db.select({ id: writingLearnedMessages.id }).from(writingLearnedMessages).where(mine(userId))
    .orderBy(desc(writingLearnedMessages.createdAt), desc(writingLearnedMessages.id)).limit(MAX_LEARNED_KEPT);
  await db.delete(writingLearnedMessages).where(and(mine(userId), notInArray(writingLearnedMessages.id, kept)));
}

/** Called once the send is recorded. Never throws: the message has already gone out. */
export async function learnFromSentDraft(draftId: string, sentByUserId: string | null): Promise<void> {
  try {
    await learn(draftId, sentByUserId);
  } catch (error) {
    console.error(`[writing] could not learn from draft ${draftId}:`, error instanceof Error ? error.message : error);
  }
}

export async function getLearned(userId: string): Promise<LearnedResponse> {
  const rows = await db.select({
    id: writingLearnedMessages.id, channel: writingLearnedMessages.channel, kind: writingLearnedMessages.kind,
    firstDraft: writingLearnedMessages.firstDraft, body: writingLearnedMessages.body, createdAt: writingLearnedMessages.createdAt,
  }).from(writingLearnedMessages).where(mine(userId))
    .orderBy(desc(writingLearnedMessages.createdAt), desc(writingLearnedMessages.id));
  return { enabled: await learningEnabled(userId), messages: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })) };
}

export async function setLearning(userId: string, enabled: boolean): Promise<void> {
  await db.insert(writingProfiles).values({ organizationId: currentOrganizationId(), userId, learnFromSent: enabled })
    .onConflictDoUpdate({
      target: [writingProfiles.organizationId, writingProfiles.userId],
      set: { learnFromSent: enabled, updatedAt: new Date() },
    });
}

/**
 * The person's own correction of a learned message. The customer's details are
 * removed again: this text is shown to the writer for other customers.
 * False when it is not theirs.
 */
export async function correctLearned(userId: string, id: string, text: string): Promise<boolean> {
  const body = text.trim();
  if (body.length < MIN_LEARNED_LENGTH || body.length > MAX_LEARNED_LENGTH) {
    throw new CrmConfigurationValidationError(`Write between ${MIN_LEARNED_LENGTH} and ${MAX_LEARNED_LENGTH} characters, or forget this message instead`);
  }
  const [row] = await db.select({
    kind: writingLearnedMessages.kind, fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, companyName: companies.name,
  }).from(writingLearnedMessages)
    .innerJoin(crmDrafts, eq(crmDrafts.id, writingLearnedMessages.draftId))
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .innerJoin(people, eq(people.id, crmRecords.personId))
    .leftJoin(companies, eq(companies.id, people.companyId))
    .where(and(mine(userId), eq(writingLearnedMessages.id, id))).limit(1);
  if (!row) return false;
  await db.update(writingLearnedMessages).set({
    body: hideDetails(body, { names: [row.fullName, row.firstName, row.lastName], companies: [row.companyName] }),
    // No longer the AI's draft as it was.
    kind: row.kind === "approved" ? "written" : row.kind,
  }).where(and(mine(userId), eq(writingLearnedMessages.id, id)));
  return true;
}

/** Removes one of the person's own learned messages, or all of them. */
export async function forgetLearned(userId: string, id: string | null): Promise<number> {
  const removed = await db.delete(writingLearnedMessages)
    .where(id ? and(mine(userId), eq(writingLearnedMessages.id, id)) : mine(userId))
    .returning({ id: writingLearnedMessages.id });
  return removed.length;
}
