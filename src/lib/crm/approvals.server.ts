import "server-only";

import { createHash } from "node:crypto";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import { AuthContextError, can, type OrgContext } from "@/lib/auth/context";
import { resolveValues } from "@/lib/channels/rules";
import { channelSettings } from "@/lib/channels/schema";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { splitQuoted } from "@/lib/email/quoted";
import { notifyApprovalDecided, notifyApprovalRequested } from "@/lib/notifications/approvals.server";
import { inOrg } from "@/lib/tenancy/scope";
import { templateFieldsIn } from "@/lib/writing/templates";
import { routeActorRef } from "./api";
import {
  approvalFingerprintText,
  sendGate,
  type ApprovalContent,
  type ApprovalItem,
  type ApprovalPolicy,
  type CrmSender,
} from "./approvalRules";
import type { CrmCloseOutcome } from "./closeReasons";
import { draftBody, draftRecipients } from "./draftEnvelope";
import { appendCrmEvent } from "./events";
import { isPersonDoNotContact } from "./policies";
import { draftInOrg, lockCrmRecord } from "./records";
import { CrmConflictError, CrmNotFoundError, type CrmExecutor, type CrmTransaction, withCrmTransaction } from "./repository";
import { crmConversationMessages, crmConversations, crmDraftApprovals, crmDrafts, crmRecords } from "./schema";
import { assertCurrentCrmContext } from "./stateMachine";

/**
 * Approving messages before they reach a lead (docs/crm/approvals.mdx).
 *
 * The gate runs inside every send (send.ts), so no screen, route or assistant
 * can go around it. This module imports nothing that sends; carrying out a
 * decision is approvalDecisions.server.ts.
 */

type DraftRow = typeof crmDrafts.$inferSelect;
type RecordRow = typeof crmRecords.$inferSelect;
type ApprovalRow = typeof crmDraftApprovals.$inferSelect;

/** The send needs a reviewer first. Nothing was sent. */
export class ApprovalRequiredError extends CrmConflictError {
  constructor(message = "This message needs a reviewer's approval before it is sent") {
    super(message);
    this.name = "ApprovalRequiredError";
  }
}

/** Read straight from the database, never the 30-second cache: switching it on applies to the next send. */
export async function approvalRequired(executor: CrmExecutor = db): Promise<boolean> {
  const [row] = await executor.select({ values: channelSettings.values }).from(channelSettings)
    .where(and(inOrg(channelSettings), eq(channelSettings.channel, "general"))).limit(1);
  return resolveValues("general", row?.values ?? {}).approvalRequired;
}

export function canReview(ctx: Pick<OrgContext, "roles">): boolean {
  return can(ctx, { approvals: ["review"] });
}

export async function approvalPolicy(ctx: Pick<OrgContext, "roles">): Promise<ApprovalPolicy> {
  return { required: await approvalRequired(), canReview: canReview(ctx) };
}

export function personSender(ctx: OrgContext): CrmSender {
  return { kind: "person", userId: ctx.userId, name: routeActorRef(ctx), canReview: canReview(ctx) };
}

/**
 * For what reaches leads without a draft a reviewer could read first: a chat
 * typed straight into WhatsApp or LinkedIn, starting a campaign, switching on
 * automatic sending. While approval is on, those take a reviewer. `ctx` null
 * is an AI assistant or API key, which is never one.
 */
export async function requireReviewerWhileApprovalOn(ctx: Pick<OrgContext, "roles"> | null, action: string): Promise<void> {
  if (ctx && canReview(ctx)) return;
  if (!(await approvalRequired())) return;
  throw new AuthContextError(`Your organization approves messages before they are sent, so only a reviewer can ${action}`, 403, "FORBIDDEN");
}

const hashContent = (content: ApprovalContent) =>
  createHash("sha256").update(approvalFingerprintText(content)).digest("hex");

/** What sending this draft would do right now. */
async function currentContent(
  executor: CrmExecutor,
  draft: DraftRow,
  record: Pick<RecordRow, "id" | "personId">,
  extra: { ccEmails?: readonly string[]; bccEmails?: readonly string[] },
): Promise<ApprovalContent> {
  const [conversation] = await executor.select().from(crmConversations)
    .where(and(inOrg(crmConversations), eq(crmConversations.id, draft.conversationId), eq(crmConversations.crmRecordId, record.id))).limit(1);
  if (!conversation) throw new CrmConflictError("CRM conversation is unavailable for sending");
  const [person] = await executor.select({ email: people.email, phone: people.phone }).from(people)
    .where(and(inOrg(people), eq(people.id, record.personId))).limit(1);
  if (!person) throw new CrmNotFoundError("Person", record.personId);
  const to = draftRecipients({ draft, person, conversation, ...extra });
  const body = draftBody(draft);
  const meeting = draft.meetingAction;
  return {
    channel: draft.channel,
    accountRef: conversation.accountRef,
    threadId: conversation.providerThreadId,
    contactId: conversation.providerContactId,
    toEmail: draft.channel === "email" ? to.recipientEmail : null,
    toPhone: to.recipientPhone,
    cc: to.cc,
    bcc: to.bcc,
    subject: draft.subject,
    bodyText: body.text,
    bodyHtml: body.html,
    meeting: meeting
      ? { action: meeting.action, startAt: meeting.startAt, timeZone: meeting.timeZone, attendeeEmail: meeting.attendeeEmail, fromBookingUid: meeting.fromBookingUid }
      : null,
  };
}

/**
 * The gate, inside the send's own transaction with the draft and record
 * locked. Returns the approval the send relies on (for the audit trail), null
 * when none is needed, and throws ApprovalRequiredError otherwise.
 */
export async function authorizeSendInTransaction(tx: CrmTransaction, input: {
  draft: DraftRow;
  record: RecordRow;
  sender: CrmSender;
  ccEmails?: readonly string[];
  bccEmails?: readonly string[];
}): Promise<{ approvalId: string } | null> {
  const { draft, record, sender } = input;
  if (!(await approvalRequired(tx))) return null;
  const content = await currentContent(tx, draft, record, input);
  const contentHash = hashContent(content);
  const [approved] = await tx.select({ id: crmDraftApprovals.id }).from(crmDraftApprovals)
    .where(and(
      eq(crmDraftApprovals.draftId, draft.id),
      eq(crmDraftApprovals.status, "approved"),
      eq(crmDraftApprovals.contentHash, contentHash),
    )).orderBy(desc(crmDraftApprovals.decidedAt)).limit(1);
  const gate = sendGate({ required: true, approved: Boolean(approved), sender, revision: draft.revision });
  if (gate === "needs_approval") throw new ApprovalRequiredError();
  if (approved) return { approvalId: approved.id };
  if (gate === "send" || sender.kind !== "person") return null;

  // A reviewer sending it themselves: the same record a request would leave.
  await cancelOpenApprovalsInTransaction(tx, { draftId: draft.id });
  const now = new Date();
  const [row] = await tx.insert(crmDraftApprovals).values({
    draftId: draft.id, revision: draft.revision, contentHash, content, status: "approved",
    requestedByUserId: sender.userId, requestedByName: sender.name,
    decidedByUserId: sender.userId, decidedByName: sender.name, decidedAt: now,
  }).returning();
  await logApproval(tx, record, row!, "approval.approved", sender.name);
  return { approvalId: row!.id };
}

/**
 * A template's field nobody filled in would reach the lead as "{{first_name}}".
 * Only our own words count: the message quoted under a reply may say anything.
 */
export function assertTemplateFieldsFilled(draft: typeof crmDrafts.$inferSelect): void {
  const subject = draft.channel === "email" ? draft.subject ?? "" : "";
  const [unfilled] = templateFieldsIn(`${subject}\n${splitQuoted(draftBody(draft).text).main}`);
  if (unfilled) throw new CrmConflictError(`The message still has {{${unfilled}}} in it; replace it and send again`);
}

/**
 * The same check before the send touches anything outside: a draft with a
 * meeting books it on Cal.com ahead of the transaction above. Records nothing.
 */
export async function precheckSend(input: {
  draftId: string;
  revision: number;
  sender: CrmSender;
  ccEmails?: readonly string[];
  bccEmails?: readonly string[];
}): Promise<void> {
  const [scope] = await db.select({ draft: crmDrafts, record: crmRecords }).from(crmDrafts)
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .where(and(inOrg(crmRecords), eq(crmDrafts.id, input.draftId))).limit(1);
  // Not sendable as asked: the send itself says why, before the calendar is touched.
  if (!scope?.draft.meetingAction || scope.draft.status !== "awaiting_review" || scope.draft.revision !== input.revision) return;
  assertTemplateFieldsFilled(scope.draft);
  if (!(await approvalRequired())) return;
  const contentHash = hashContent(await currentContent(db, scope.draft, scope.record, input));
  const [approved] = await db.select({ id: crmDraftApprovals.id }).from(crmDraftApprovals)
    .where(and(
      eq(crmDraftApprovals.draftId, scope.draft.id),
      eq(crmDraftApprovals.status, "approved"),
      eq(crmDraftApprovals.contentHash, contentHash),
    )).limit(1);
  if (sendGate({ required: true, approved: Boolean(approved), sender: input.sender, revision: scope.draft.revision }) === "needs_approval") {
    throw new ApprovalRequiredError();
  }
}

async function logApproval(
  tx: CrmTransaction,
  record: Pick<RecordRow, "id" | "personId" | "pipelineId" | "contextVersion">,
  approval: ApprovalRow,
  eventType: string,
  actorRef: string | null,
) {
  await appendCrmEvent(tx, {
    personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
    eventType, actorType: "authenticated_operator", actorRef,
    toData: { approvalId: approval.id, draftId: approval.draftId, revision: approval.revision, status: approval.status },
    meta: { requestedBy: approval.requestedByName, contentHash: approval.contentHash, ...(approval.note ? { note: approval.note } : {}) },
    contextVersion: record.contextVersion,
  });
}

/**
 * The draft changed or is going away: a waiting request, and an approval not
 * yet used, no longer count. (The gate would refuse them anyway, since the
 * fingerprint differs; this is what the screens and the audit trail show.)
 */
export async function cancelOpenApprovalsInTransaction(tx: CrmTransaction, input: { draftId: string }): Promise<void> {
  await tx.update(crmDraftApprovals).set({ status: "cancelled", updatedAt: new Date() })
    .where(and(eq(crmDraftApprovals.draftId, input.draftId), inArray(crmDraftApprovals.status, ["pending", "approved"])));
}

async function lockDraft(tx: CrmTransaction, draftId: string): Promise<{ draft: DraftRow; record: RecordRow }> {
  const [draft] = await tx.select().from(crmDrafts)
    .where(and(draftInOrg(), eq(crmDrafts.id, draftId))).limit(1).for("update");
  if (!draft) throw new CrmNotFoundError("CRM draft", draftId);
  return { draft, record: await lockCrmRecord(tx, draft.crmRecordId) as RecordRow };
}

/** Ask for a draft to be approved. Asking again for the same content returns the request already waiting. */
export async function requestApproval(input: {
  draftId: string;
  revision: number;
  ccEmails?: readonly string[];
  bccEmails?: readonly string[];
  close?: { outcome: CrmCloseOutcome; reason: string } | null;
  requestedBy: { userId: string | null; name: string };
}): Promise<ApprovalRow> {
  const { approval, recordId } = await withCrmTransaction(async (tx) => {
    const { draft, record } = await lockDraft(tx, input.draftId);
    if (draft.status !== "awaiting_review") throw new CrmConflictError(`Cannot send a ${draft.status} draft`);
    if (draft.revision !== input.revision) throw new CrmConflictError("Draft revision is stale");
    assertCurrentCrmContext(record, { contextVersion: draft.expectedContextVersion });
    if (await isPersonDoNotContact(tx, record.personId)) throw new CrmConflictError("This Person is globally marked Do Not Contact");
    const content = await currentContent(tx, draft, record, input);
    if (!content.bodyText) throw new CrmConflictError("Draft has no sendable body");
    assertTemplateFieldsFilled(draft);
    const contentHash = hashContent(content);
    const close = input.close ?? null;
    const [waiting] = await tx.select().from(crmDraftApprovals)
      .where(and(eq(crmDraftApprovals.draftId, draft.id), eq(crmDraftApprovals.status, "pending"))).limit(1).for("update");
    if (waiting && waiting.contentHash === contentHash && waiting.close?.outcome === close?.outcome && waiting.close?.reason === close?.reason) {
      return { approval: waiting, recordId: record.id };
    }
    await cancelOpenApprovalsInTransaction(tx, { draftId: draft.id });
    const [row] = await tx.insert(crmDraftApprovals).values({
      draftId: draft.id, revision: draft.revision, contentHash, content, close,
      requestedByUserId: input.requestedBy.userId, requestedByName: input.requestedBy.name,
    }).returning();
    await logApproval(tx, record, row!, "approval.requested", input.requestedBy.name);
    return { approval: row!, recordId: record.id };
  });
  await notifyApprovalRequested({ id: approval.id, recordId, requestedBy: approval.requestedByName });
  return approval;
}

export type Reviewer = { userId: string; name: string };

/**
 * Record a decision on a waiting request. Before it is approved the request
 * is compared with what the draft would send now; if anything moved it is
 * cancelled instead, so a reviewer never approves something they did not see.
 */
export async function recordDecision(input: {
  approvalId: string;
  status: "approved" | "rejected" | "changes_requested";
  note: string | null;
  reviewer: Reviewer;
}): Promise<{ approval: ApprovalRow; draft: DraftRow }> {
  const outcome = await withCrmTransaction(async (tx) => {
    const [found] = await tx.select({ draftId: crmDraftApprovals.draftId }).from(crmDraftApprovals)
      .where(and(
        eq(crmDraftApprovals.id, input.approvalId),
        inArray(crmDraftApprovals.draftId, db.select({ id: crmDrafts.id }).from(crmDrafts).where(draftInOrg())),
      )).limit(1);
    if (!found) throw new CrmNotFoundError("Approval", input.approvalId);
    const { draft, record } = await lockDraft(tx, found.draftId);
    const [approval] = await tx.select().from(crmDraftApprovals)
      .where(eq(crmDraftApprovals.id, input.approvalId)).limit(1).for("update");
    if (!approval || approval.status !== "pending") {
      throw new CrmConflictError(approval?.decidedByName
        ? `${approval.decidedByName} has already decided this`
        : "This request is no longer waiting");
    }
    const content = draft.status === "awaiting_review" && draft.expectedContextVersion === record.contextVersion
      ? await currentContent(tx, draft, record, { ccEmails: approval.content.cc, bccEmails: approval.content.bcc })
      : null;
    if (!content || hashContent(content) !== approval.contentHash) {
      await cancelOpenApprovalsInTransaction(tx, { draftId: draft.id });
      await logApproval(tx, record, { ...approval, status: "cancelled" }, "approval.cancelled", input.reviewer.name);
      return { outdated: approval, recordId: record.id };
    }
    const now = new Date();
    const [decided] = await tx.update(crmDraftApprovals).set({
      status: input.status, note: input.note?.trim() || null, decidedAt: now, updatedAt: now,
      decidedByUserId: input.reviewer.userId, decidedByName: input.reviewer.name,
    }).where(eq(crmDraftApprovals.id, approval.id)).returning();
    await logApproval(tx, record, decided!, `approval.${input.status}`, input.reviewer.name);
    return { approval: decided!, draft };
  });
  // Thrown out here so the cancellation above is kept.
  if (outcome.outdated) {
    const { outdated, recordId } = outcome;
    await notifyApprovalDecided(
      { id: outdated.id, recordId, requestedByUserId: outdated.requestedByUserId, decidedByUserId: input.reviewer.userId, decidedBy: input.reviewer.name, note: null },
      { decision: "outdated", sent: false, deliveryUnconfirmed: false, rewritten: false, problem: null },
    );
    throw new CrmConflictError("The message, its recipient or the conversation changed after this was requested, so it has to be requested again");
  }
  return outcome;
}

/** Requests a reviewer can still decide: the draft has not moved on underneath them. */
const stillWaiting = and(
  eq(crmDraftApprovals.status, "pending"),
  eq(crmDrafts.status, "awaiting_review"),
  eq(crmDrafts.revision, crmDraftApprovals.revision),
  eq(crmDrafts.expectedContextVersion, crmRecords.contextVersion),
);

/** Every request waiting now, for the notifications job and the Today page. */
export async function waitingRequests(): Promise<{ id: string; recordId: string; requestedBy: string; requestedByUserId: string | null; createdAt: Date }[]> {
  return db.select({ id: crmDraftApprovals.id, recordId: crmRecords.id, requestedBy: crmDraftApprovals.requestedByName, requestedByUserId: crmDraftApprovals.requestedByUserId, createdAt: crmDraftApprovals.createdAt })
    .from(crmDraftApprovals)
    .innerJoin(crmDrafts, eq(crmDrafts.id, crmDraftApprovals.draftId))
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .where(and(inOrg(crmRecords), stillWaiting));
}

export async function countWaitingApprovals(): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(crmDraftApprovals)
    .innerJoin(crmDrafts, eq(crmDrafts.id, crmDraftApprovals.draftId))
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .where(and(inOrg(crmRecords), stillWaiting));
  return row?.count ?? 0;
}

const LIST_LIMIT = 100;

/** The queue, oldest first; or what was decided, newest first; or one draft's requests, newest first. */
export async function listApprovals(filter: { view: "waiting" | "decided" } | { draftId: string }): Promise<ApprovalItem[]> {
  const waiting = "view" in filter && filter.view === "waiting";
  const rows = await db.select({
    approval: crmDraftApprovals,
    draftStatus: crmDrafts.status,
    draftProvider: crmDrafts.provider,
    stepRunId: crmDrafts.sequenceStepRunId,
    current: sql<boolean>`${stillWaiting}`,
    recordId: crmRecords.id,
    person: { fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email, title: people.title },
    company: companies.name,
    inboundText: sql<string | null>`left(${crmConversationMessages.bodyText}, 2000)`,
    inboundAt: crmConversationMessages.sentAt,
  }).from(crmDraftApprovals)
    .innerJoin(crmDrafts, eq(crmDrafts.id, crmDraftApprovals.draftId))
    .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
    .innerJoin(people, and(inOrg(people), eq(people.id, crmRecords.personId)))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .leftJoin(crmConversationMessages, eq(crmConversationMessages.id, crmRecords.latestInboundMessageId))
    .where(and(
      inOrg(crmRecords),
      "draftId" in filter ? eq(crmDrafts.id, filter.draftId)
        : waiting ? stillWaiting
        : or(ne(crmDraftApprovals.status, "pending"), sql`NOT (${stillWaiting})`),
    ))
    .orderBy(waiting ? crmDraftApprovals.createdAt : desc(sql`coalesce(${crmDraftApprovals.decidedAt}, ${crmDraftApprovals.updatedAt})`))
    .limit(LIST_LIMIT);
  return rows.map(({ approval, person, ...row }) => ({
    id: approval.id,
    draftId: approval.draftId,
    recordId: row.recordId,
    // A request left behind by a newer reply reads as cancelled: nobody can act on it.
    status: approval.status === "pending" && !row.current ? "cancelled" : approval.status,
    draftStatus: row.draftStatus,
    person: {
      name: person.fullName?.trim() || [person.firstName, person.lastName].filter(Boolean).join(" ").trim() || person.email || "Unknown",
      title: person.title,
      company: row.company,
    },
    content: approval.content,
    closesLead: Boolean(approval.close),
    latestInbound: row.inboundText ? { text: row.inboundText, at: row.inboundAt?.toISOString() ?? null } : null,
    requestedBy: approval.requestedByName,
    requestedAt: approval.createdAt.toISOString(),
    decidedBy: approval.decidedByName,
    decidedAt: approval.decidedAt?.toISOString() ?? null,
    note: approval.note,
    canRewrite: Boolean(row.draftProvider || row.stepRunId),
  }));
}
