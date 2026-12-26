import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { isPersonDoNotContact } from "./policies";
import { followUpDateError } from "./followUpDate";
import { followUpNoteError } from "./followUpNote";
import { appendCrmEvent, type CrmEventActor } from "./events";
import {
  acknowledgeClassificationInTransaction,
  findClassificationInOrg,
  lockCrmRecord,
  resolveStageSubcategoryId,
  setRecordClassificationInTransaction,
  stageEnteredAtOnWrite,
  type CrmRecord,
  transitionWorkflowInTransaction,
} from "./records";
import { CrmConflictError, CrmNotFoundError, type CrmTransaction, withCrmTransaction } from "./repository";
import {
  crmConversationMessages,
  crmConversations,
  crmClassifications,
  crmDrafts,
  crmJobs,
  crmPipelines,
  crmRecordSequenceOverrides,
  crmRecords,
  crmSendAttempts,
  crmSequenceRuns,
  crmSubcategories,
  type CrmCategoryKey,
} from "./schema";
import { inboundAnsweredFromCrm } from "./manualOutbound";
import {
  cancelRecordSequenceRunsInTransaction,
  interruptActiveSequenceRunInTransaction,
  startFollowUpsInTransaction,
  startSequenceRunInTransaction,
} from "./sequences";
import { stageChangeRoute } from "./stageChange";
import { STAGE_MOVED_EVENT, type StageMoveNext } from "./stageMove";
import { onRecordStageEnteredInTransaction } from "./stageHooks";
import { handoffTargetIssue } from "./pipelineRules";
import { cancelOpenRecordTasksInTransaction, reassignOpenTasksInTransaction } from "./tasks";
import type { CrmCloseOutcome } from "./closeReasons";
import { isOrgMember } from "@/lib/auth/members";
import { assertCurrentCrmContext } from "./stateMachine";
import { inOrg } from "@/lib/tenancy/scope";

export type ApplyHumanClassificationInput = {
  recordId: string;
  categoryKey: CrmCategoryKey;
  subcategoryId: string | null;
  expectedContextVersion: number;
  classificationId?: string;
  reason?: string | null;
  actorRef?: string | null;
  /**
   * The picker's "What next?". "follow_up" drafts no reply: the stage's
   * follow-ups are scheduled instead. Omitted or "reply": a reply is drafted
   * unless the rep already answered from AgentSDR.
   */
  next?: StageMoveNext;
  /**
   * What happened. Recorded as a `stage.moved` event (in place of
   * `classification.changed`) because that event is what drafts read.
   */
  note?: string | null;
};

export function applyHumanClassification(input: ApplyHumanClassificationInput) {
  return withCrmTransaction((tx) => applyHumanClassificationInTransaction(tx, input));
}

export async function applyHumanClassificationInTransaction(tx: CrmTransaction, given: ApplyHumanClassificationInput) {
  const before = await lockCrmRecord(tx, given.recordId);
  // Only a category given: its fallback sub-stage ("Interested › Other").
  const input = { ...given, subcategoryId: await resolveStageSubcategoryId(tx, { ...given, pipelineId: before.pipelineId }) };
  if (!before.latestInboundMessageId) {
    throw new CrmConflictError("CRM record has no inbound message to classify");
  }
  let classificationId = input.classificationId;
  if (!classificationId) {
    const [existing] = await tx.select().from(crmClassifications).where(and(
      eq(crmClassifications.crmRecordId, before.id),
      eq(crmClassifications.messageId, before.latestInboundMessageId),
      eq(crmClassifications.expectedContextVersion, input.expectedContextVersion),
    )).limit(1).for("update");
    if (existing) {
      const [classification] = await tx.update(crmClassifications).set({
        proposedCategoryKey: input.categoryKey,
        proposedSubcategoryId: input.subcategoryId,
        appliedCategoryKey: input.categoryKey,
        appliedSubcategoryId: input.subcategoryId,
        confidence: existing.confidence ?? "1",
        reasoning: input.reason?.trim() || existing.reasoning || "Classified by an authenticated operator",
        status: "accepted",
        error: null,
        acknowledgedAt: new Date(),
        updatedAt: new Date(),
      }).where(eq(crmClassifications.id, existing.id)).returning();
      classificationId = classification!.id;
    } else {
      const [classification] = await tx.insert(crmClassifications).values({
        crmRecordId: before.id,
        messageId: before.latestInboundMessageId,
        expectedContextVersion: input.expectedContextVersion,
        previousCategoryKey: before.categoryKey,
        previousSubcategoryId: before.subcategoryId,
        proposedCategoryKey: input.categoryKey,
        proposedSubcategoryId: input.subcategoryId,
        appliedCategoryKey: input.categoryKey,
        appliedSubcategoryId: input.subcategoryId,
        confidence: "1",
        reasoning: input.reason?.trim() || "Classified by an authenticated operator",
        status: "accepted",
        acknowledgedAt: new Date(),
      }).returning();
      if (!classification) throw new Error("Human classification insert did not return a row");
      classificationId = classification.id;
    }
  }
  const note = input.note?.trim() || null;
  const updated = await setRecordClassificationInTransaction(tx, {
    recordId: input.recordId,
    categoryKey: input.categoryKey,
    subcategoryId: input.subcategoryId,
    expectedContextVersion: input.expectedContextVersion,
    reason: input.reason,
    actorRef: input.actorRef,
    classificationId,
    source: "human",
    actorType: "authenticated_operator",
    ...(note ? { eventType: STAGE_MOVED_EVENT, eventMeta: { occurredAt: new Date().toISOString(), note, next: input.next ?? "reply" } } : {}),
  });
  // A stage that hands off moved the record on, and the move already started
  // the target stage's work: nothing of this stage's is started.
  const handedOff = await afterStageWrittenInTransaction(tx, {
    record: updated,
    previousSubcategoryId: before.subcategoryId,
    actorType: "authenticated_operator",
    actorRef: input.actorRef,
  });
  if (handedOff) return handedOff;
  // Confirmed after the rep already replied from AgentSDR: that reply was
  // the immediate one, so the confirmed stage continues with its
  // follow-ups instead of drafting a second reply.
  const repliedFromCrm = await inboundAnsweredFromCrm(tx, before.id, before.latestInboundMessageId);
  // A re-applied classification keeps its id, and its draft job has
  // usually already succeeded for the previous run's step.
  return restartRecordWorkInTransaction(tx, updated, {
    draftJob: repliedFromCrm || input.next === "follow_up" ? null : { entityId: classificationId, requeueCompleted: true },
    actorRef: input.actorRef,
  });
}

/**
 * After a person sets a record's subcategory: retire the drafts written for
 * the old context, start the new subcategory's sequence, and queue its first
 * draft. Shared by a correction and a stage move — they differ in what they
 * record about the AI's classification, not in what happens next.
 *
 * With `draftJob: null` the reply step is skipped instead: the run starts at
 * its first follow-up, nothing is drafted now, and the record waits for that
 * follow-up to come due.
 */
async function restartRecordWorkInTransaction(
  tx: CrmTransaction,
  updated: CrmRecord,
  input: {
    draftJob: { entityId: string; requeueCompleted: boolean } | null;
    actorRef?: string | null;
  },
) {
  // The context just moved on, so every open draft — including hand-written
  // ones, which no sequence run owns — was written for a reply brief that no
  // longer applies. Inbound replies do the same; without it the old draft
  // stays "awaiting review" and fails with a stale-context error on send.
  await tx.update(crmDrafts).set({ status: "stale", updatedAt: new Date() }).where(and(
    eq(crmDrafts.crmRecordId, updated.id),
    inArray(crmDrafts.status, ["generating", "awaiting_review", "failed"]),
    ne(crmDrafts.expectedContextVersion, updated.contextVersion),
  ));
  if (!updated.latestInboundMessageId || await isPersonDoNotContact(tx, updated.personId)) {
    return { record: updated, sequenceRun: null };
  }
  const [conversation] = await tx.select({ id: crmConversations.id })
    .from(crmConversationMessages)
    .innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
    .where(and(
      eq(crmConversationMessages.id, updated.latestInboundMessageId),
      eq(crmConversations.crmRecordId, updated.id),
    )).limit(1);
  if (!conversation) throw new CrmConflictError("Latest inbound conversation was not found");
  const runInput = {
    recordId: updated.id,
    conversationId: conversation.id,
    triggerMessageId: updated.latestInboundMessageId,
    expectedContextVersion: updated.contextVersion,
    actorType: "authenticated_operator" as const,
    actorRef: input.actorRef,
  };
  // Nothing is on anyone's desk until the first follow-up comes due; with
  // no follow-ups there is nothing left to do at this stage.
  if (!input.draftJob) return startFollowUpsInTransaction(tx, runInput);
  const started = await startSequenceRunInTransaction(tx, runInput);
  // Same rule as the AI path: a classified reply always gets a draft. When
  // no sequence covers the subcategory the draft comes from the thread.
  const { enqueueCrmJobInTransaction } = await import("./queue");
  const payload = started?.stepRuns[0]
    ? { stepRunId: started.stepRuns[0].id }
    : { recordId: updated.id };
  const { job, created } = await enqueueCrmJobInTransaction(tx, {
    kind: "initial_draft",
    entityId: input.draftJob.entityId,
    payload,
    requeueCompleted: input.draftJob.requeueCompleted,
  });
  // A job still queued from the previous change points at a step run that
  // was just cancelled; aim it at the new one instead.
  if (!created && job.status === "queued") {
    await tx.update(crmJobs).set({ payload, updatedAt: new Date() }).where(and(inOrg(crmJobs), eq(crmJobs.id, job.id), eq(crmJobs.status, "queued")));
  }
  return { record: updated, sequenceRun: started };
}

type RestartedRecordWork = Awaited<ReturnType<typeof restartRecordWorkInTransaction>>;

/**
 * After a stage write (setRecordClassificationInTransaction, or the AI's
 * reading in recordAiClassificationInTransaction): the stage hook, then the
 * stage's hand-off. Returns the move's result when the record was handed off
 * to another pipeline, else null.
 *
 * Ordering, and why it lives here rather than inside the stage write: every
 * caller of a stage write restarts the work for the new stage afterwards
 * (restartRecordWorkInTransaction — cancel the old run, start the stage's
 * sequence, queue a reply draft — or, from Calling, interrupt and go idle).
 * Run after the hand-off, that restart would start the SOURCE stage's
 * sequence on a record that already sits in the target pipeline, and queue a
 * draft whose step the move had cancelled. So each caller calls this right
 * after its stage write and BEFORE its own restart, and when it returns a
 * result the caller returns that result and skips its restart: the move's
 * own restart (the target stage's follow-ups, or with `handoffNext:
 * "reply"` a reply draft) is the one that stands. (records.ts cannot do this itself: operations.ts imports it.)
 *
 * The hand-off is one hop (the target stage's own hand-off is not followed),
 * runs in a savepoint, and never fails the stage write: a target that is
 * missing, archived, in an inactive pipeline or the same pipeline, or a
 * move the CRM refuses, is logged and the caller carries on as before.
 * Called only when the stage changed.
 */
export type AfterStageWrittenInput = {
  record: CrmRecord;
  previousSubcategoryId: string | null;
  actorType: CrmEventActor;
  actorRef?: string | null;
  /**
   * What a hand-off's move starts in the target stage. `follow_up` (default):
   * its follow-ups. `reply`: the reply that triggered the stage write still
   * gets a draft, from the target stage's sequence — the AI's reading of a
   * reply hands off this way, so the reply is never left unanswered.
   */
  handoffNext?: StageMoveNext;
  /** With `handoffNext: "reply"`: the classification the draft job is keyed on. */
  handoffClassificationId?: string | null;
};

export async function afterStageWrittenInTransaction(
  tx: CrmTransaction,
  input: AfterStageWrittenInput,
): Promise<RestartedRecordWork | null> {
  const { record } = input;
  if (record.subcategoryId === input.previousSubcategoryId) return null;
  // The hand-off first: when it moves the record, the move's own stage hook
  // cancels every stage task not of the target stage and creates the
  // target's, so this stage's tasks are never created only to be cancelled.
  const handedOff = await handOffInTransaction(tx, input);
  if (handedOff) return handedOff;
  await onRecordStageEnteredInTransaction(tx, {
    recordId: record.id,
    previousSubcategoryId: input.previousSubcategoryId,
    subcategoryId: record.subcategoryId,
    actorRef: input.actorRef,
    actorType: input.actorType,
  });
  return null;
}

/** The stage's hand-off to another pipeline, if it has one that can be followed; see afterStageWrittenInTransaction. */
async function handOffInTransaction(
  tx: CrmTransaction,
  input: AfterStageWrittenInput,
): Promise<RestartedRecordWork | null> {
  const { record } = input;
  if (!record.subcategoryId) return null;
  const [stage] = await tx
    .select({ handoffSubcategoryId: crmSubcategories.handoffSubcategoryId })
    .from(crmSubcategories)
    .where(and(eq(crmSubcategories.id, record.subcategoryId), eq(crmSubcategories.pipelineId, record.pipelineId)))
    .limit(1);
  const targetId = stage?.handoffSubcategoryId;
  if (!targetId) return null;
  const target = await stageWithPipeline(tx, targetId);
  const issue = handoffTargetIssue({
    sourcePipelineId: record.pipelineId,
    target: target && {
      subcategoryId: target.subcategory.id,
      subcategoryActive: target.subcategory.active,
      pipelineId: target.pipeline.id,
      pipelineActive: target.pipeline.active,
    },
  });
  if (issue) {
    console.warn(`[crm] record ${record.id}: hand-off from stage ${record.subcategoryId} to ${targetId} skipped: ${issue}`);
    return null;
  }
  try {
    return await tx.transaction((savepoint) => moveRecordToPipelineInTransaction(savepoint, {
      recordId: record.id,
      targetSubcategoryId: targetId,
      actorType: input.actorType,
      actorRef: input.actorRef,
      handoffFromSubcategoryId: record.subcategoryId,
      next: input.handoffNext,
      classificationId: input.handoffClassificationId,
    }));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[crm] record ${record.id}: hand-off to stage ${targetId} refused: ${reason}`);
    return null;
  }
}

/** A stage and its pipeline, only within the organization in scope (through the scoped crm_pipelines). */
async function stageWithPipeline(tx: CrmTransaction, subcategoryId: string) {
  const [row] = await tx
    .select({
      subcategory: crmSubcategories,
      pipeline: {
        id: crmPipelines.id,
        active: crmPipelines.active,
        defaultOwnerUserId: crmPipelines.defaultOwnerUserId,
      },
    })
    .from(crmSubcategories)
    .innerJoin(crmPipelines, eq(crmPipelines.id, crmSubcategories.pipelineId))
    .where(and(inOrg(crmPipelines), eq(crmSubcategories.id, subcategoryId)))
    .limit(1);
  return row ?? null;
}

/** The event a move to another pipeline appends, under the NEW pipeline. */
export const RECORD_PIPELINE_MOVED_EVENT = "record.pipeline_moved";

export type MoveRecordToPipelineInput = {
  recordId: string;
  /** A stage of the pipeline the record moves into. */
  targetSubcategoryId: string;
  actorRef?: string | null;
  expectedContextVersion?: number;
  note?: string | null;
  /** A person by default; a hand-off moves as the actor of the stage write that triggered it. */
  actorType?: CrmEventActor;
  /** Set by a hand-off: the stage that handed the record off. */
  handoffFromSubcategoryId?: string | null;
  /**
   * What starts in the target stage. `follow_up` (default — a person's move,
   * a meeting outcome): its follow-ups, no reply drafted. `reply`: the record's
   * latest reply gets a draft from the target stage's sequence (the AI's
   * reading of a reply handing off). Without a classification of the latest
   * reply to key the draft job on, `reply` falls back to `follow_up`.
   */
  next?: StageMoveNext;
  /** With `next: "reply"`: the classification of the latest reply; looked up when omitted. */
  classificationId?: string | null;
};

/**
 * Moves a record into a stage of another pipeline, as the same row with its
 * whole history (docs/crm/multi-pipeline-plan.md, "Moving pipelines"). The
 * old pipeline's work ends: active and paused sequence runs are cancelled
 * with their unsent steps, open drafts go stale, open classifications are
 * acknowledged. Then ONE update sets pipeline, stage (category_source
 * 'human') and owner (the target pipeline's default owner, when it has one)
 * and bumps context_version; `record.pipeline_moved` is appended under the
 * new pipeline; the stage hook runs (stage tasks of the old pipeline
 * cancelled, the target stage's created); and the target stage's work
 * restarts with `next` — by default its sequence's follow-ups, no reply
 * drafted. A record sequence override from the old pipeline is cleared.
 *
 * Every refusal is checked before anything is written.
 */
/** The person's latest reply came after our latest message (or we never wrote back). */
function awaitsAnswer(record: Pick<CrmRecord, "latestInboundMessageId" | "lastInboundAt" | "lastOutboundAt">): boolean {
  if (!record.latestInboundMessageId) return false;
  if (!record.lastOutboundAt || !record.lastInboundAt) return true;
  return record.lastInboundAt > record.lastOutboundAt;
}

export async function moveRecordToPipelineInTransaction(tx: CrmTransaction, input: MoveRecordToPipelineInput) {
  const record = await lockCrmRecord(tx, input.recordId);
  if (input.expectedContextVersion !== undefined) {
    assertCurrentCrmContext(record, { contextVersion: input.expectedContextVersion });
  }
  const target = await stageWithPipeline(tx, input.targetSubcategoryId);
  if (!target) throw new CrmNotFoundError("CRM subcategory", input.targetSubcategoryId);
  if (target.pipeline.id === record.pipelineId) {
    throw new CrmConflictError("The record is already in this pipeline; move its stage instead");
  }
  if (!target.pipeline.active) throw new CrmConflictError("Cannot move a record into an inactive pipeline");
  if (!target.subcategory.active) throw new CrmConflictError("Archived subcategories cannot be newly assigned");
  const [occupied] = await tx
    .select({ id: crmRecords.id })
    .from(crmRecords)
    .where(and(inOrg(crmRecords), eq(crmRecords.personId, record.personId), eq(crmRecords.pipelineId, target.pipeline.id)))
    .limit(1);
  if (occupied) throw new CrmConflictError("This person already has a record in that pipeline");
  const note = input.note?.trim() || null;
  const actorType = input.actorType ?? "authenticated_operator";

  const now = new Date();
  await cancelRecordSequenceRunsInTransaction(tx, {
    recordId: record.id,
    reason: "pipeline_moved",
    contextVersion: record.contextVersion,
  });
  await tx.update(crmDrafts).set({ status: "stale", autoSendAt: null, updatedAt: now }).where(and(
    eq(crmDrafts.crmRecordId, record.id),
    inArray(crmDrafts.status, ["generating", "awaiting_review", "failed"]),
  ));
  await tx.update(crmClassifications).set({ acknowledgedAt: now, updatedAt: now }).where(and(
    eq(crmClassifications.crmRecordId, record.id),
    isNull(crmClassifications.acknowledgedAt),
  ));
  // A sequence chosen for this record in the old pipeline must not drive the
  // new one. Cleared, not deleted: cleared rows are the override's history.
  await tx.update(crmRecordSequenceOverrides).set({ clearedAt: now, updatedAt: now }).where(and(
    eq(crmRecordSequenceOverrides.crmRecordId, record.id),
    isNull(crmRecordSequenceOverrides.clearedAt),
  ));

  const categoryKey = target.subcategory.categoryKey as CrmCategoryKey;
  const nextContextVersion = record.contextVersion + 1;
  const [updated] = await tx.update(crmRecords).set({
    pipelineId: target.pipeline.id,
    categoryKey,
    subcategoryId: target.subcategory.id,
    // Another pipeline's stage: always a change.
    stageEnteredAt: now,
    categorySource: "human",
    categoryLocked: categoryKey === "customer",
    // Only an unanswered reply needs a person now; otherwise the move itself
    // is not work — the target stage's tasks (and its sequence, restarted
    // below) say what comes next.
    workflowState: awaitsAnswer(record) ? "action_required" : "idle",
    nextActionAt: null,
    ownerUserId: target.pipeline.defaultOwnerUserId ?? record.ownerUserId,
    contextVersion: nextContextVersion,
    updatedAt: now,
  }).where(eq(crmRecords.id, record.id)).returning();
  if (!updated) throw new Error("CRM pipeline move did not return a row");

  await appendCrmEvent(tx, {
    personId: record.personId,
    crmRecordId: record.id,
    pipelineId: updated.pipelineId,
    eventType: RECORD_PIPELINE_MOVED_EVENT,
    actorType,
    actorRef: input.actorRef,
    fromData: {
      pipelineId: record.pipelineId,
      categoryKey: record.categoryKey,
      subcategoryId: record.subcategoryId,
      ownerUserId: record.ownerUserId,
    },
    toData: {
      pipelineId: updated.pipelineId,
      categoryKey: updated.categoryKey,
      subcategoryId: updated.subcategoryId,
      ownerUserId: updated.ownerUserId,
    },
    meta: {
      ...(note ? { note } : {}),
      ...(input.handoffFromSubcategoryId ? { handoffFromSubcategoryId: input.handoffFromSubcategoryId } : {}),
    },
    contextVersion: nextContextVersion,
  });

  await onRecordStageEnteredInTransaction(tx, {
    recordId: record.id,
    previousSubcategoryId: record.subcategoryId,
    subcategoryId: updated.subcategoryId,
    actorRef: input.actorRef,
    actorType,
  });

  const draftClassificationId = input.next === "reply"
    ? input.classificationId ?? await latestReplyClassificationId(tx, updated)
    : null;
  return restartRecordWorkInTransaction(tx, updated, {
    draftJob: draftClassificationId ? { entityId: draftClassificationId, requeueCompleted: true } : null,
    actorRef: input.actorRef,
  });
}

/** The newest classification of the record's latest reply, which a reply draft job is keyed on. */
async function latestReplyClassificationId(tx: CrmTransaction, record: CrmRecord): Promise<string | null> {
  if (!record.latestInboundMessageId) return null;
  const [classification] = await tx.select({ id: crmClassifications.id }).from(crmClassifications)
    .where(and(eq(crmClassifications.crmRecordId, record.id), eq(crmClassifications.messageId, record.latestInboundMessageId)))
    .orderBy(desc(crmClassifications.createdAt))
    .limit(1);
  return classification?.id ?? null;
}

export function moveRecordToPipeline(input: MoveRecordToPipelineInput) {
  return withCrmTransaction((tx) => moveRecordToPipelineInTransaction(tx, input));
}

export type MoveRecordStageInput = {
  recordId: string;
  categoryKey: CrmCategoryKey;
  subcategoryId: string | null;
  expectedContextVersion: number;
  /** When it happened; defaults to now. */
  occurredAt?: Date | null;
  note?: string | null;
  /**
   * What happens next. "follow_up" — the usual case — takes the new stage's
   * immediate reply as already handled and schedules its follow-ups;
   * "reply" drafts that reply now.
   */
  next: StageMoveNext;
  actorRef?: string | null;
  /**
   * Who moved it: a person (the default), or an integration acting on what
   * happened elsewhere — a Cal.com booking (src/lib/crm/meetings.ts).
   */
  source?: "human" | "integration";
};

/**
 * Move a record to another stage because something happened outside the
 * thread — a meeting took place, a trial started. Unlike a correction, the
 * AI's reading of the latest reply was right and stays accepted; what changed
 * is where the deal is. The new stage's sequence starts as it would for a
 * correction, and its drafts are told what happened (see loadDraftSubject).
 */
export function moveRecordStage(input: MoveRecordStageInput) {
  return withCrmTransaction((tx) => moveRecordStageInTransaction(tx, input));
}

export async function moveRecordStageInTransaction(tx: CrmTransaction, given: MoveRecordStageInput) {
  const before = await lockCrmRecord(tx, given.recordId);
  // Only a category given: its fallback sub-stage ("Interested › Other").
  const input = { ...given, subcategoryId: await resolveStageSubcategoryId(tx, { ...given, pipelineId: before.pipelineId }) };
  if (!before.latestInboundMessageId) {
    throw new CrmConflictError("CRM record has no inbound message to continue from");
  }
  if (before.categoryKey === input.categoryKey && before.subcategoryId === input.subcategoryId) {
    throw new CrmConflictError("The record is already at this stage");
  }
  const occurredAt = input.occurredAt ?? new Date();
  if (occurredAt.getTime() > Date.now() + 60_000) {
    throw new CrmConflictError("A stage move cannot happen in the future");
  }
  const note = input.note?.trim() || null;
  // The draft job is keyed to a classification (a trigger enforces it), so it
  // hangs off the AI's reading of the latest reply — the row this move leaves
  // as it was. Read before anything is written, so a refusal changes nothing.
  const [classification] = await tx.select({ id: crmClassifications.id }).from(crmClassifications).where(and(
    eq(crmClassifications.crmRecordId, before.id),
    eq(crmClassifications.messageId, before.latestInboundMessageId),
  )).orderBy(desc(crmClassifications.createdAt)).limit(1);
  if (!classification) throw new CrmConflictError("Classify the latest reply before moving this record's stage");
  const integration = input.source === "integration";
  const updated = await setRecordClassificationInTransaction(tx, {
    recordId: input.recordId,
    categoryKey: input.categoryKey,
    subcategoryId: input.subcategoryId,
    expectedContextVersion: input.expectedContextVersion,
    source: integration ? "integration" : "human",
    actorType: integration ? "integration" : "authenticated_operator",
    actorRef: input.actorRef,
    eventType: STAGE_MOVED_EVENT,
    eventMeta: { occurredAt: occurredAt.toISOString(), note, next: input.next },
  });
  const handedOff = await afterStageWrittenInTransaction(tx, {
    record: updated,
    previousSubcategoryId: before.subcategoryId,
    actorType: integration ? "integration" : "authenticated_operator",
    actorRef: input.actorRef,
  });
  if (handedOff) return handedOff;
  return restartRecordWorkInTransaction(tx, updated, {
    draftJob: input.next === "reply" ? { entityId: classification.id, requeueCompleted: true } : null,
    actorRef: input.actorRef,
  });
}

export type ChangeRecordStageInput = {
  recordId: string;
  categoryKey: CrmCategoryKey;
  subcategoryId: string | null;
  expectedContextVersion: number;
  next: StageMoveNext;
  note?: string | null;
  classificationId?: string;
  actorRef?: string | null;
};

/**
 * The classification picker's one entry point. While the AI is asking for a
 * review of the latest reply (none, proposed or failed) the pick corrects
 * that reading; otherwise the reading was right and the pick moves the stage.
 * See `stageChangeRoute`.
 */
export function changeRecordStage(input: ChangeRecordStageInput) {
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, input.recordId);
    const [latest] = record.latestInboundMessageId
      ? await tx.select({ status: crmClassifications.status }).from(crmClassifications).where(and(
        eq(crmClassifications.crmRecordId, record.id),
        eq(crmClassifications.messageId, record.latestInboundMessageId),
      )).orderBy(desc(crmClassifications.createdAt)).limit(1)
      : [];
    if (stageChangeRoute(latest?.status ?? null) === "correction") {
      return applyHumanClassificationInTransaction(tx, input);
    }
    return moveRecordStageInTransaction(tx, {
      recordId: input.recordId,
      categoryKey: input.categoryKey,
      subcategoryId: input.subcategoryId,
      expectedContextVersion: input.expectedContextVersion,
      note: input.note,
      next: input.next,
      occurredAt: null,
      actorRef: input.actorRef,
    });
  });
}

export async function acknowledgeClassification(input: {
  classificationId: string;
  actorRef?: string | null;
}) {
  return withCrmTransaction((tx) => acknowledgeClassificationInTransaction(tx, {
    classificationId: input.classificationId,
    actorType: "authenticated_operator",
    actorRef: input.actorRef,
  }));
}

export async function undoClassification(input: {
  classificationId: string;
  actorRef?: string | null;
}) {
  return withCrmTransaction(async (tx) => {
    const candidate = await findClassificationInOrg(tx, input.classificationId);
    if (!candidate) throw new CrmNotFoundError("CRM classification", input.classificationId);
    const record = await lockCrmRecord(tx, candidate.crmRecordId);
    const [classification] = await tx.select().from(crmClassifications)
      .where(eq(crmClassifications.id, candidate.id)).limit(1).for("update");
    if (!classification) throw new CrmNotFoundError("CRM classification", input.classificationId);
    if (classification.messageId !== record.latestInboundMessageId) {
      throw new CrmConflictError("Only the latest inbound classification can be undone");
    }
    if (!classification.appliedCategoryKey || classification.status === "rejected") {
      throw new CrmConflictError("This classification has no applied change to undo");
    }
    // Its stages belong to the pipeline the record was in when it was read;
    // after a move to another pipeline there is nothing to go back to here.
    const stageIds = [classification.previousSubcategoryId, classification.appliedSubcategoryId]
      .filter((id): id is string => !!id);
    if (stageIds.length) {
      const stages = await tx.select({ pipelineId: crmSubcategories.pipelineId }).from(crmSubcategories)
        .where(inArray(crmSubcategories.id, stageIds));
      if (stages.some((stage) => stage.pipelineId !== record.pipelineId)) {
        throw new CrmConflictError("The previous stage is in another pipeline; move the record there instead of undoing");
      }
    }
    await interruptActiveSequenceRunInTransaction(tx, {
      recordId: record.id,
      reason: "classification_undone",
      contextVersion: record.contextVersion,
    });
    const now = new Date();
    const nextContextVersion = record.contextVersion + 1;
    const [updated] = await tx.update(crmRecords).set({
      categoryKey: classification.previousCategoryKey,
      subcategoryId: classification.previousSubcategoryId,
      stageEnteredAt: stageEnteredAtOnWrite(classification.previousSubcategoryId),
      categorySource: classification.previousCategoryKey ? "human" : null,
      categoryLocked: classification.previousCategoryKey === "customer",
      workflowState: "action_required",
      nextActionAt: null,
      contextVersion: nextContextVersion,
      updatedAt: now,
    }).where(eq(crmRecords.id, record.id)).returning();
    await tx.update(crmClassifications).set({
      status: "rejected",
      acknowledgedAt: now,
      updatedAt: now,
    }).where(eq(crmClassifications.id, classification.id));
    await appendCrmEvent(tx, {
      personId: record.personId,
      crmRecordId: record.id,
      pipelineId: record.pipelineId,
      eventType: "classification.undone",
      actorType: "authenticated_operator",
      actorRef: input.actorRef,
      fromData: { categoryKey: record.categoryKey, subcategoryId: record.subcategoryId },
      toData: {
        categoryKey: classification.previousCategoryKey,
        subcategoryId: classification.previousSubcategoryId,
        classificationId: classification.id,
      },
      contextVersion: nextContextVersion,
    });
    if (updated!.subcategoryId !== record.subcategoryId) {
      await onRecordStageEnteredInTransaction(tx, {
        recordId: record.id,
        previousSubcategoryId: record.subcategoryId,
        subcategoryId: updated!.subcategoryId,
        actorRef: input.actorRef,
        actorType: "authenticated_operator",
      });
    }
    return updated!;
  });
}

export async function assignSequenceToRecord(input: {
  recordId: string;
  sequenceId: string;
  conversationId: string;
  expectedContextVersion: number;
  startStepPosition?: number;
  actorRef?: string | null;
}) {
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, input.recordId);
    if (!record.latestInboundMessageId) throw new CrmConflictError("CRM record has no inbound message");
    const started = await startSequenceRunInTransaction(tx, {
      ...input,
      triggerMessageId: record.latestInboundMessageId,
      actorType: "authenticated_operator",
    });
    if (!started) throw new CrmConflictError("CRM record requires a subcategory before assigning a sequence");
    return started;
  });
}

/**
 * Closes a record with an outcome and a reason (docs/crm/multi-pipeline-plan.md,
 * "Closing"): its sequence stops and every open task is cancelled. The UI and
 * the API require both; `outcome` defaults to `discarded` for internal closes.
 */
export async function closeCrmRecord(input: {
  recordId: string;
  reason: string;
  outcome?: CrmCloseOutcome;
  actorRef?: string | null;
}) {
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, input.recordId);
    await cancelOpenRecordTasksInTransaction(tx, record.id);
    await interruptActiveSequenceRunInTransaction(tx, {
      recordId: record.id,
      reason: "record_closed",
      contextVersion: record.contextVersion,
    });
    await tx.update(crmSequenceRuns).set({ status: "cancelled", updatedAt: new Date() })
      .where(and(eq(crmSequenceRuns.crmRecordId, record.id), eq(crmSequenceRuns.status, "interrupted")));
    return transitionWorkflowInTransaction(tx, {
      recordId: record.id,
      to: "closed",
      actorType: "authenticated_operator",
      actorRef: input.actorRef,
      reason: "human_close",
      closedReason: input.reason,
      closeOutcome: input.outcome ?? "discarded",
    });
  });
}

/** The event a change of owner appends. */
export const RECORD_OWNER_CHANGED_EVENT = "record.owner_changed";

/**
 * Sets (or clears, with null) who works the record. The owner must be a member
 * of the organization in scope. Open tasks that were the old owner's, or
 * nobody's, follow the new owner. The context version is not bumped: nothing
 * about the conversation changed, so drafts and classifications stay current.
 */
export async function setRecordOwner(input: { recordId: string; ownerUserId: string | null; actorRef?: string | null; actorType?: CrmEventActor }) {
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, input.recordId);
    if (input.ownerUserId && !(await isOrgMember(input.ownerUserId, tx))) {
      throw new CrmConflictError("The owner must be a member of this organization");
    }
    if (record.ownerUserId === input.ownerUserId) return record;
    const [updated] = await tx.update(crmRecords).set({ ownerUserId: input.ownerUserId, updatedAt: new Date() })
      .where(eq(crmRecords.id, record.id)).returning();
    if (!updated) throw new Error("CRM owner update did not return a row");
    await reassignOpenTasksInTransaction(tx, { recordId: record.id, fromUserId: record.ownerUserId, toUserId: input.ownerUserId });
    await appendCrmEvent(tx, {
      personId: record.personId,
      crmRecordId: record.id,
      pipelineId: record.pipelineId,
      eventType: RECORD_OWNER_CHANGED_EVENT,
      actorType: input.actorType ?? "authenticated_operator",
      actorRef: input.actorRef,
      fromData: { ownerUserId: record.ownerUserId },
      toData: { ownerUserId: updated.ownerUserId },
      contextVersion: record.contextVersion,
    });
    return updated;
  });
}

/**
 * "Follow up on a date": the lead said "contact me in 45 days". Nothing goes
 * out now, the sequence stops, and the record leaves the queue ('waiting' with
 * a future next_action_at) until that day, when it returns to Action required
 * as a "Due follow-up". A new reply from them before then is handled as usual
 * (inbound ingest reclassifies and reopens the record).
 */
export async function scheduleFollowUpOn(input: {
  recordId: string;
  at: Date;
  /** Why it is later and what to do on the day; shown to the team and used to draft the follow-up. */
  note: string;
  actorRef?: string | null;
}) {
  const dateError = followUpDateError(input.at);
  if (dateError) throw new CrmConflictError(dateError);
  const note = input.note.trim();
  const noteError = followUpNoteError(note);
  if (noteError) throw new CrmConflictError(noteError);
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, input.recordId);
    if (record.workflowState === "closed") throw new CrmConflictError("Reopen the lead first");
    if (await isPersonDoNotContact(tx, record.personId)) throw new CrmConflictError("This Person is globally marked Do Not Contact");
    // A follow-up date is a person's decision, so it applies from any open
    // state (error and idle included), not only the moves the workflow makes
    // by itself. The version bump below makes anything in flight stale.
    const now = new Date();
    // A send nobody could confirm would keep the lead in Action required as a
    // problem. Deciding to follow up later is moving on from it: it is set
    // aside, its outcome recorded as unknown, never resent.
    const uncertain = await tx.select({ id: crmDrafts.id }).from(crmDrafts)
      .where(and(eq(crmDrafts.crmRecordId, record.id), eq(crmDrafts.status, "delivery_uncertain")));
    const setAside = uncertain.map((draft) => draft.id);
    if (setAside.length) {
      await tx.update(crmSendAttempts).set({
        status: "reconciled",
        reconciledAt: now,
        reconciliationNote: `Delivery unknown; set aside when a follow-up was scheduled for ${input.at.toISOString().slice(0, 10)}`,
        updatedAt: now,
      }).where(and(inArray(crmSendAttempts.draftId, setAside), eq(crmSendAttempts.status, "delivery_uncertain")));
      await tx.update(crmDrafts).set({ status: "discarded", autoSendAt: null, updatedAt: now })
        .where(inArray(crmDrafts.id, setAside));
    }
    await interruptActiveSequenceRunInTransaction(tx, {
      recordId: record.id,
      reason: "follow_up_scheduled",
      contextVersion: record.contextVersion,
    });
    await tx.update(crmSequenceRuns).set({ status: "cancelled", updatedAt: now })
      .where(and(eq(crmSequenceRuns.crmRecordId, record.id), eq(crmSequenceRuns.status, "interrupted")));
    // Nothing may go out before the date, auto-send included. (The version
    // bump below already makes any of them stale; discarding is explicit.)
    await tx.update(crmDrafts).set({ status: "discarded", autoSendAt: null, updatedAt: now })
      .where(and(eq(crmDrafts.crmRecordId, record.id), inArray(crmDrafts.status, ["generating", "awaiting_review", "failed"])));
    const nextContextVersion = record.contextVersion + 1;
    const [updated] = await tx.update(crmRecords)
      .set({ workflowState: "waiting", nextActionAt: input.at, contextVersion: nextContextVersion, updatedAt: now })
      .where(eq(crmRecords.id, record.id)).returning();
    await appendCrmEvent(tx, {
      personId: record.personId,
      crmRecordId: record.id,
      pipelineId: record.pipelineId,
      eventType: "record.follow_up_scheduled",
      actorType: "authenticated_operator",
      actorRef: input.actorRef,
      fromData: { workflowState: record.workflowState, nextActionAt: record.nextActionAt },
      toData: { dueAt: input.at.toISOString(), note },
      meta: setAside.length ? { uncertainDraftsSetAside: setAside } : null,
      contextVersion: nextContextVersion,
    });
    return updated!;
  });
}

export async function reopenCrmRecord(input: { recordId: string; actorRef?: string | null }) {
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, input.recordId);
    if (record.workflowState !== "closed") throw new CrmConflictError("Only closed CRM records can be reopened");
    return transitionWorkflowInTransaction(tx, {
      recordId: record.id,
      to: record.latestInboundMessageId ? "action_required" : "idle",
      actorType: "authenticated_operator",
      actorRef: input.actorRef,
      reason: "human_reopen",
    });
  });
}

export async function createManualDraft(input: {
  recordId: string;
  conversationId: string;
  subject?: string | null;
  bodyText: string;
  bodyHtml?: string | null;
  /** The signed-in person who typed it; left out for an AI assistant or API key. */
  editedByUserId?: string | null;
}) {
  const bodyText = input.bodyText.trim();
  if (!bodyText) throw new Error("Draft body is required");
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, input.recordId);
    if (await isPersonDoNotContact(tx, record.personId)) throw new CrmConflictError("This Person is globally marked Do Not Contact");
    const [conversation] = await tx.select().from(crmConversations)
      .where(and(eq(crmConversations.id, input.conversationId), eq(crmConversations.crmRecordId, record.id))).limit(1);
    if (!conversation) throw new CrmNotFoundError("CRM conversation", input.conversationId);
    if (conversation.channel === "email" && !input.subject?.trim()) throw new Error("Email subject is required");
    const [draft] = await tx.insert(crmDrafts).values({
      crmRecordId: record.id,
      conversationId: conversation.id,
      replyForMessageId: record.latestInboundMessageId,
      expectedContextVersion: record.contextVersion,
      channel: conversation.channel,
      subject: conversation.channel === "email" ? input.subject!.trim() : null,
      editedBodyText: bodyText,
      editedBodyHtml: input.bodyHtml?.trim() || null,
      editedByUserId: input.editedByUserId ?? null,
      status: "awaiting_review",
    }).returning();
    if (!draft) throw new Error("Manual CRM draft insert did not return a row");
    await tx.update(crmRecords).set({ workflowState: "action_required", nextActionAt: null, updatedAt: new Date() })
      .where(eq(crmRecords.id, record.id));
    return draft;
  });
}
