import "server-only";

import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { notifyApprovalDecided } from "@/lib/notifications/approvals.server";
import type { ApprovalDecision, ApprovalDecisionResponse, CrmSender } from "./approvalRules";
import { ApprovalRequiredError, recordDecision, requestApproval, type Reviewer } from "./approvals.server";
import type { CrmCloseOutcome } from "./closeReasons";
import { discardDraft, regenerateDraft } from "./drafts";
import { draftInOrg } from "./records";
import { crmDrafts } from "./schema";
import { sendDraft, type CrmSendAdapter } from "./send";
import { closeAfterSend } from "./sendAndClose";
import { crmSendErrorMessage } from "./sendErrors";

type SendInput = Parameters<typeof sendDraft>[0];

/**
 * What a Send button does: send it, or — while approval is on and the sender
 * is not a reviewer — put it in the approval queue instead. `sendDraft` does
 * the refusing; this turns the refusal into a request.
 */
export async function sendOrRequestApproval(
  input: SendInput & { close?: { outcome: CrmCloseOutcome; reason: string } | null },
): Promise<
  | { attempt: Awaited<ReturnType<typeof sendDraft>>; approval: null }
  | { attempt: null; approval: { id: string; status: "pending" } }
> {
  const { close, ...send } = input;
  try {
    return { attempt: await sendDraft(send), approval: null };
  } catch (error) {
    if (!(error instanceof ApprovalRequiredError) || input.sender.kind === "system") throw error;
    const approval = await requestApproval({
      draftId: input.draftId,
      revision: input.revision,
      ccEmails: input.ccEmails,
      bccEmails: input.bccEmails,
      close,
      requestedBy: { userId: input.sender.userId, name: input.sender.name },
    });
    return { attempt: null, approval: { id: approval.id, status: "pending" } };
  }
}

/**
 * Record a reviewer's decision, then carry it out: approve sends, reject
 * discards the draft, request changes has the AI rewrite it and puts the new
 * version back in the queue. A step that fails afterwards is reported in
 * `problem`; the decision itself stands and is on the record's timeline.
 */
export async function decideApproval(
  input: { approvalId: string; decision: ApprovalDecision; note: string | null; rewrite: boolean; reviewer: Reviewer },
  dependencies: { send?: CrmSendAdapter; rewrite?: typeof regenerateDraft } = {},
): Promise<ApprovalDecisionResponse> {
  const { approval, draft } = await recordDecision({
    approvalId: input.approvalId,
    status: input.decision === "approve" ? "approved" : input.decision === "reject" ? "rejected" : "changes_requested",
    note: input.note,
    reviewer: input.reviewer,
  });
  const result: ApprovalDecisionResponse = { decision: input.decision, sent: false, deliveryUnconfirmed: false, rewritten: false, problem: null };
  const actorRef = input.reviewer.name;
  try {
    if (input.decision === "approve") {
      const sender: CrmSender = { kind: "person", ...input.reviewer, canReview: true };
      const attempt = await sendDraft({
        draftId: draft.id,
        revision: approval.revision,
        idempotencyKey: `approval:${approval.id}`,
        requestId: crypto.randomUUID(),
        sender,
        actorRef,
        ccEmails: approval.content.cc,
        bccEmails: approval.content.bcc,
      }, { send: dependencies.send });
      result.sent = attempt.status === "sent" || attempt.status === "reconciled";
      if (!result.sent) result.problem = attempt.error ?? `The send is ${attempt.status.replaceAll("_", " ")}`;
      if (approval.close && result.sent) {
        const closed = await closeAfterSend({ draftId: draft.id, attemptStatus: attempt.status, ...approval.close, actorRef });
        if (closed.error) result.problem = `Sent, but the lead was not closed: ${closed.error}`;
      }
    } else if (input.decision === "reject") {
      await discardDraft({ draftId: draft.id, actorRef });
    } else if (input.rewrite && (draft.provider || draft.sequenceStepRunId)) {
      const rewritten = await (dependencies.rewrite ?? regenerateDraft)(draft.id, {}, input.note);
      if (rewritten.status !== "awaiting_review") {
        result.problem = rewritten.error ?? "The AI could not rewrite the draft";
      } else {
        result.rewritten = true;
        await requestApproval({
          draftId: rewritten.id,
          revision: rewritten.revision,
          ccEmails: approval.content.cc,
          bccEmails: approval.content.bcc,
          close: approval.close,
          requestedBy: { userId: approval.requestedByUserId, name: approval.requestedByName },
        });
      }
    }
  } catch (error) {
    console.error(`[crm/approvals] ${input.decision} of ${approval.id} was recorded but not carried out:`, crmSendErrorMessage(error));
    result.problem = crmSendErrorMessage(error);
  }
  if (input.decision === "approve" && !result.sent) {
    const [now] = await db.select({ status: crmDrafts.status }).from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, draft.id))).limit(1);
    result.deliveryUnconfirmed = now?.status === "delivery_uncertain" || now?.status === "sending";
  }
  await notifyApprovalDecided(
    { id: approval.id, recordId: draft.crmRecordId, requestedByUserId: approval.requestedByUserId, decidedByUserId: input.reviewer.userId, decidedBy: input.reviewer.name, note: input.note },
    result,
  );
  return result;
}
