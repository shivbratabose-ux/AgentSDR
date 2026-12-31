import { and, asc, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { messageParticipants } from "./participants";
import { PERSON_RECIPIENTS, resolveDraftRecipients, type DraftRecipients } from "./draftRecipients";
import { draftBody } from "./draftEnvelope";
import { formatAiInstructions } from "./ai/instructions";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { generateCrmDraft, type DraftCompletion, type DraftRevisionRequest, type GenerateCrmDraftInput } from "./ai/draft";
import { loadCallContextMessages, loadRecordedMeetingMessages } from "./callHistory";
import { draftNow, loadDraftNow, loadDraftSender } from "./draftSender";
import { AUTO_REPLY_HOLD_MS, isAppliedClassificationStatus } from "./autoFollowUpRules";
import { cancelOpenApprovalsInTransaction } from "./approvals.server";
import { appendCrmEvent } from "./events";
import { FOLLOW_UP_EVENT, followUpFromEventData } from "./followUpNote";
import { retrieveKnowledge } from "./knowledge";
import { resumeAfterMeetingFollowUp } from "./meetingFollowUpRules";
import { isPersonDoNotContact } from "./policies";
import {
  CrmConflictError,
  CrmNotFoundError,
  type CrmTransaction,
  withCrmTransaction,
} from "./repository";
import { draftInOrg, lockCrmRecord } from "./records";
import { describeMeetingAction } from "./calendar";
import { draftReferralsFrom } from "./draftReferrals";
import {
  openMeetingStartAtInTransaction,
  releaseStepRunDraftLinks,
  rescheduleMeetingStepsInTransaction,
} from "./sequences";
import { currentStageMoveInTransaction } from "./stageMove";
import { STEP_CHANNEL_FALLBACK_LABELS } from "./stepChannel";
import { resolveStepConversationInTransaction, type ResolvedStepConversation } from "./stepChannel.server";
import {
  crmClassifications,
  crmConversationMessages,
  crmConversations,
  crmDraftKnowledgeCitations,
  crmDrafts,
  crmEvents,
  crmRecords,
  crmReferrals,
  crmSequenceRuns,
  crmSequences,
  crmSequenceStepRuns,
  crmSequenceSteps,
  crmSubcategories,
  type CrmDraftMeetingFollowUp,
} from "./schema";
import { assertCurrentCrmContext } from "./stateMachine";
import { MEETING_FOLLOW_UP_INSTRUCTIONS } from "@/lib/meetings/followUpEmail";
import { inOrg } from "@/lib/tenancy/scope";
import { loadDraftCalendar, resolveMeetingOutput, type DraftCalendarContext } from "./calendar.server";
import { loadPipelineSettingsInTransaction } from "./pipelineSettings";
import { sameWords } from "@/lib/writing/learning";
import { loadLearnedMessages } from "@/lib/writing/learning.server";
import { loadWritingProfile } from "@/lib/writing/profile.server";
import type { WritingMode } from "@/lib/writing/style";

export type CrmDraft = typeof crmDrafts.$inferSelect;

/** How a person asked for a rewrite to be written. */
export type DraftWritingRequest = {
  mode?: WritingMode | null;
  /** Who asked; their profile is used only while nobody owns the record. */
  userId?: string | null;
};


type PreparedDraft = {
  draft: CrmDraft;
  promptInput: GenerateCrmDraftInput;
  /** The calendar the writer was shown, to check its `meeting` against (calendar.server.ts). */
  calendar?: DraftCalendarContext | null;
};

/**
 * The team's Cal.com calendar for the draft, read after the drafting
 * transaction (it waits on Cal.com) and never failing it: no API key, no
 * booking page or Cal.com down simply means a draft without a calendar.
 */
async function withDraftCalendar(prepared: PreparedDraft): Promise<PreparedDraft> {
  const [record] = await db.select({ pipelineId: crmRecords.pipelineId }).from(crmRecords)
    .where(and(inOrg(crmRecords), eq(crmRecords.id, prepared.draft.crmRecordId))).limit(1);
  if (!record) return prepared;
  const calendar = await loadDraftCalendar({
    recordId: prepared.draft.crmRecordId,
    pipelineId: record.pipelineId,
    timeZone: prepared.promptInput.now?.timeZone ?? "UTC",
    attendeeEmail: prepared.promptInput.person.email ?? null,
  });
  return calendar ? { ...prepared, calendar, promptInput: { ...prepared.promptInput, calendar: calendar.calendar } } : prepared;
}

/**
 * The people the reply being answered pointed us to (crm_referrals read from
 * the record's latest inbound message, not dismissed), for the immediate
 * reply only: it goes to the referrer, thanks them and asks for what is
 * missing to reach the new contact (draftReferrals.ts). A follow-up does not
 * repeat that. Read fresh each time, so a regenerate after a person filled
 * in an email no longer asks for it.
 */
async function withDraftReferrals(prepared: PreparedDraft): Promise<PreparedDraft> {
  if (prepared.promptInput.sequenceStep.stepType !== "reply") return prepared;
  const rows = await db.select({
    name: crmReferrals.name,
    email: crmReferrals.email,
    phone: crmReferrals.phone,
    linkedinUrl: crmReferrals.linkedinUrl,
    role: crmReferrals.role,
    companyName: crmReferrals.companyName,
    anonymous: crmReferrals.anonymous,
    status: crmReferrals.status,
  }).from(crmReferrals)
    .innerJoin(crmRecords, eq(crmRecords.id, crmReferrals.crmRecordId))
    .where(and(
      inOrg(crmRecords),
      eq(crmRecords.id, prepared.draft.crmRecordId),
      eq(crmReferrals.sourceMessageId, crmRecords.latestInboundMessageId),
    ))
    .orderBy(asc(crmReferrals.createdAt));
  const referrals = draftReferralsFrom(rows);
  return referrals.length ? { ...prepared, promptInput: { ...prepared.promptInput, referrals } } : prepared;
}

function scalarAttributes(raw: Record<string, unknown> | null | undefined) {
  return Object.fromEntries(Object.entries(raw ?? {}).filter((entry): entry is [string, string | number | boolean | null] => {
    const value = entry[1];
    return value === null || ["string", "number", "boolean"].includes(typeof value);
  }));
}

/**
 * Everything a draft prompt needs that does not come from a sequence step.
 * Shared by the sequence path and the no-sequence fallback so both send the
 * model the same picture of the person and the thread.
 */
async function loadDraftSubject(
  tx: CrmTransaction,
  record: Awaited<ReturnType<typeof lockCrmRecord>>,
  conversationId: string,
  knowledge: { query: string; knowledgeTags: string[] },
  /**
   * More conversations of the record whose messages the model reads beside
   * this one's: a step switched to the other channel (stepChannel.ts) also
   * sees the exchange on the run's own conversation.
   */
  alsoConversationIds: readonly string[] = [],
  writing: DraftWritingRequest = {},
) {
  const [profile] = await tx
    .select({ person: people, company: companies })
    .from(people)
    .leftJoin(companies, eq(companies.id, people.companyId))
    .where(and(inOrg(people), eq(people.id, record.personId)))
    .limit(1);
  if (!profile) throw new CrmNotFoundError("Person", record.personId);

  const messages = await tx
    .select()
    .from(crmConversationMessages)
    .where(inArray(crmConversationMessages.conversationId, [...new Set([conversationId, ...alsoConversationIds])]))
    .orderBy(asc(crmConversationMessages.sentAt), asc(crmConversationMessages.id));
  // A WhatsApp conversation also gets the lead's recent call summaries; every
  // draft gets the record's recorded meetings (a demo's recap and the
  // follow-ups after it are written from what was said and agreed there).
  const calls = [
    ...(messages[0]?.channel === "whatsapp" ? await loadCallContextMessages(tx, record.personId) : []),
    ...await loadRecordedMeetingMessages(tx, { recordId: record.id, personId: record.personId }),
  ];

  const [subcategory] = record.subcategoryId
    ? await tx.select().from(crmSubcategories).where(eq(crmSubcategories.id, record.subcategoryId)).limit(1)
    : [];
  const [classification] = await tx
    .select()
    .from(crmClassifications)
    .where(and(
      eq(crmClassifications.crmRecordId, record.id),
      inArray(crmClassifications.status, ["auto_applied", "accepted", "overridden"]),
    ))
    .orderBy(desc(crmClassifications.createdAt))
    .limit(1);

  const retrieved = await retrieveKnowledge(tx, knowledge);
  const stageMove = await currentStageMoveInTransaction(tx, record);
  const [conversation] = await tx
    .select({ channel: crmConversations.channel, accountRef: crmConversations.accountRef })
    .from(crmConversations)
    .where(eq(crmConversations.id, conversationId))
    .limit(1);
  const sender = conversation ? await loadDraftSender(tx, conversation) : null;
  const now = await loadDraftNow();
  // The owner's style, whoever clicks: the lead should hear one voice.
  const writerId = record.ownerUserId ?? writing.userId;
  const writingProfile = await loadWritingProfile(writerId, tx);
  const learned = conversation ? await loadLearnedMessages(writerId, conversation.channel, tx) : [];
  const meetingStartAt = await openMeetingStartAtInTransaction(tx, record.id);
  const meeting = meetingStartAt ? draftNow(meetingStartAt, now.timeZone) : null;
  // The record's pipeline, falling back to the default pipeline's (pipelineSettings.ts).
  const settings = await loadPipelineSettingsInTransaction(tx, record.pipelineId);

  return {
    knowledge: retrieved.entries,
    person: {
      id: profile.person.id,
      fullName: profile.person.fullName,
      firstName: profile.person.firstName,
      lastName: profile.person.lastName,
      email: profile.person.email,
      linkedinUrl: profile.person.linkedinUrl,
      title: profile.person.title,
      attributes: scalarAttributes(profile.person.raw),
    },
    company: profile.company ? {
      id: profile.company.id,
      name: profile.company.name,
      domain: profile.company.domain,
      linkedinUrl: profile.company.linkedinUrl,
      attributes: scalarAttributes(profile.company.raw),
    } : null,
    recentConversation: [
      ...messages.map((message) => ({
        id: message.id,
        channel: message.channel,
        direction: message.direction,
        sentAt: message.sentAt,
        subject: message.subject,
        bodyText: message.bodyText,
        participants: messageParticipants(message),
      })),
      ...calls,
    ],
    acceptedClassification: {
      categoryKey: record.categoryKey ?? "other",
      subcategoryKey: subcategory?.key ?? null,
      // After a stage move the classifier's reasoning describes the old
      // stage ("they asked for a meeting"); the move is what the brief is.
      reasoning: stageMove
        ? `A person moved this record to ${stageMove.stage}; see stageChange.`
        : classification?.reasoning?.trim() || "Human-approved CRM classification",
    },
    stageChange: stageMove,
    instructions: formatAiInstructions(settings?.draftInstructions),
    writing: { profile: writingProfile, mode: writing.mode ?? null, learned },
    bookingLink: Boolean(settings?.bookingUrl?.trim()),
    caseStudyLink: Boolean(settings?.caseStudyUrl?.trim()),
    sender,
    now,
    meeting,
    mergeVariables: {
      first_name: profile.person.firstName,
      last_name: profile.person.lastName,
      full_name: profile.person.fullName,
      company_name: profile.company?.name ?? null,
    },
  };
}

// The worker drafts a step that is waiting for one; a reviewer may also redraft
// one whose draft is already ready (awaiting_review). The worker must never do
// the latter, or a retried job would overwrite a draft someone is reviewing.
const DRAFTABLE_STEP_STATUSES = ["scheduled", "drafting", "failed"];
const REDRAFTABLE_STEP_STATUSES = [...DRAFTABLE_STEP_STATUSES, "awaiting_review"];

async function loadDraftContext(
  tx: CrmTransaction,
  stepRunId: string,
  regenerating = false,
  writing: DraftWritingRequest = {},
): Promise<PreparedDraft> {
  const [scope] = await tx
    .select({
      stepRun: crmSequenceStepRuns,
      step: crmSequenceSteps,
      run: crmSequenceRuns,
      conversation: crmConversations,
    })
    .from(crmSequenceStepRuns)
    .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
    .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
    .innerJoin(crmConversations, eq(crmConversations.id, crmSequenceRuns.conversationId))
    .where(and(inOrg(crmSequenceRuns), inOrg(crmConversations), eq(crmSequenceStepRuns.id, stepRunId)))
    .limit(1)
    .for("update");
  if (!scope) throw new CrmNotFoundError("CRM sequence step run", stepRunId);
  if (scope.run.status !== "active") throw new CrmConflictError("Sequence run is not active");
  if (!(regenerating ? REDRAFTABLE_STEP_STATUSES : DRAFTABLE_STEP_STATUSES).includes(scope.stepRun.status)) {
    throw new CrmConflictError(`Cannot generate a draft for a step that is ${scope.stepRun.status.replace(/_/g, " ")}`);
  }

  const record = await lockCrmRecord(tx, scope.run.crmRecordId);
  assertCurrentCrmContext(record, {
    contextVersion: scope.stepRun.expectedContextVersion,
    latestInboundMessageId: scope.run.triggerMessageId,
  });
  if (await isPersonDoNotContact(tx, record.personId)) {
    throw new CrmConflictError("This Person is globally marked Do Not Contact");
  }
  if (record.lastInboundAt && record.lastInboundAt > scope.run.lastInboundAtStart) {
    throw new CrmConflictError("A newer inbound reply interrupted this sequence step");
  }

  let [draft] = scope.stepRun.draftId
    ? await tx.select().from(crmDrafts).where(eq(crmDrafts.id, scope.stepRun.draftId)).limit(1).for("update")
    : [];
  if (draft && regenerating && !["awaiting_review", "failed"].includes(draft.status)) {
    throw new CrmConflictError(`Cannot regenerate a ${draft.status} draft`);
  }

  // Where the message goes: a draft already written keeps its conversation; a
  // new one goes on the run's, or for an 'other' step on the person's other
  // channel when they have a usable one (stepChannel.ts).
  let conversation = scope.conversation;
  let resolved: ResolvedStepConversation | null = null;
  if (draft) {
    if (draft.conversationId !== scope.conversation.id) {
      const [own] = await tx.select().from(crmConversations)
        .where(and(inOrg(crmConversations), eq(crmConversations.id, draft.conversationId), eq(crmConversations.crmRecordId, record.id)))
        .limit(1);
      if (!own) throw new CrmNotFoundError("CRM conversation", draft.conversationId);
      conversation = own;
    }
  } else {
    resolved = await resolveStepConversationInTransaction(tx, {
      record,
      runConversation: scope.conversation,
      stepChannel: scope.step.channel,
    });
    conversation = resolved.conversation;
  }
  const switchedChannel = conversation.id !== scope.conversation.id && conversation.channel !== scope.conversation.channel
    ? { from: scope.conversation.channel, to: conversation.channel }
    : null;

  const subject = await loadDraftSubject(tx, record, conversation.id, {
    query: [scope.step.name, scope.step.aiInstructions, scope.step.bodyTemplate].filter(Boolean).join(" "),
    knowledgeTags: scope.step.knowledgeTags,
  }, [scope.conversation.id], writing);
  const [{ totalSteps } = { totalSteps: 0 }] = await tx
    .select({ totalSteps: count() })
    .from(crmSequenceSteps)
    .where(eq(crmSequenceSteps.sequenceVersionId, scope.step.sequenceVersionId));

  const now = new Date();
  if (!draft) {
    await releaseStepRunDraftLinks(tx, scope.stepRun.id);
    [draft] = await tx.insert(crmDrafts).values({
      crmRecordId: record.id,
      conversationId: conversation.id,
      replyForMessageId: scope.step.stepType === "reply" ? scope.run.triggerMessageId : null,
      sequenceStepRunId: scope.stepRun.id,
      expectedContextVersion: record.contextVersion,
      channel: conversation.channel,
      status: "generating",
    }).returning();
    if (!draft) throw new Error("CRM draft insert did not return a row");
    await tx.update(crmSequenceStepRuns).set({
      status: "drafting",
      draftId: draft.id,
      attemptCount: scope.stepRun.attemptCount + 1,
      lastError: null,
      updatedAt: now,
    }).where(eq(crmSequenceStepRuns.id, scope.stepRun.id));
    if (resolved && scope.step.channel === "other") {
      await appendCrmEvent(tx, {
        personId: record.personId,
        crmRecordId: record.id,
        pipelineId: record.pipelineId,
        eventType: resolved.fallbackReason ? "sequence.step_channel_fallback" : "sequence.step_channel_switched",
        actorType: "system",
        fromData: { conversationId: scope.conversation.id, channel: scope.conversation.channel },
        toData: { conversationId: conversation.id, channel: conversation.channel, draftId: draft.id, stepRunId: scope.stepRun.id },
        meta: resolved.fallbackReason
          ? { requested: "other", reason: resolved.fallbackReason, explanation: STEP_CHANNEL_FALLBACK_LABELS[resolved.fallbackReason] }
          : { requested: "other", created: resolved.decision.use === "create" },
        contextVersion: record.contextVersion,
      });
    }
  } else {
    await cancelOpenApprovalsInTransaction(tx, { draftId: draft.id });
    [draft] = await tx.update(crmDrafts).set({
      status: "generating",
      error: null,
      revision: draft.revision + 1,
      expectedContextVersion: record.contextVersion,
      updatedAt: now,
    }).where(eq(crmDrafts.id, draft.id)).returning();
    await tx.update(crmSequenceStepRuns).set({
      status: "drafting",
      attemptCount: scope.stepRun.attemptCount + 1,
      lastError: null,
      updatedAt: now,
    }).where(eq(crmSequenceStepRuns.id, scope.stepRun.id));
  }

  return {
    draft: draft!,
    promptInput: {
      channel: conversation.channel,
      switchedChannel,
      sequenceStep: {
        id: scope.step.id,
        name: scope.step.name,
        position: scope.step.position,
        stepType: scope.step.stepType,
        subjectTemplate: scope.step.subjectTemplate,
        bodyTemplate: scope.step.bodyTemplate,
        aiInstructions: scope.step.aiInstructions,
        knowledgeTags: scope.step.knowledgeTags,
      },
      ...subject,
      totalSteps: Number(totalSteps) || null,
    },
  };
}

/** The draft's ids, for its Langfuse trace. */
function draftTrace(prepared: PreparedDraft) {
  return { metadata: { crmDraftId: prepared.draft.id, crmRecordId: prepared.draft.crmRecordId } };
}

async function finishGeneratedDraft(
  prepared: PreparedDraft,
  generated: Awaited<ReturnType<typeof generateCrmDraft>>,
  /** A person asked for this draft (Regenerate), so it waits for them. */
  options: { personRequested?: boolean } = {},
): Promise<CrmDraft> {
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, prepared.draft.id))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", prepared.draft.id);
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    if (draft.status !== "generating" || draft.revision !== prepared.draft.revision) {
      throw new CrmConflictError("Draft generation was superseded by a newer revision");
    }
    assertCurrentCrmContext(record, { contextVersion: draft.expectedContextVersion });

    let recipients: DraftRecipients = PERSON_RECIPIENTS;
    if (draft.channel === "email") {
      const [conversation] = await tx.select({ accountRef: crmConversations.accountRef }).from(crmConversations)
        .where(and(inOrg(crmConversations), eq(crmConversations.id, draft.conversationId))).limit(1);
      recipients = resolveDraftRecipients({
        addressTo: generated.addressTo,
        personEmail: prepared.promptInput.person.email ?? null,
        mailbox: conversation?.accountRef ?? null,
        stepType: prepared.promptInput.sequenceStep.stepType,
        conversation: prepared.promptInput.recentConversation,
      });
    }

    // A meeting the writer named only counts when it is one of the free
    // times it was shown; anything else is dropped and the message stands.
    const meeting = resolveMeetingOutput(generated.meeting, prepared.calendar ?? null);
    if (meeting?.ok && meeting.action.action === "book" && recipients.toEmail) meeting.action.attendeeEmail = recipients.toEmail;
    const now = new Date();
    const [updated] = await tx.update(crmDrafts).set({
      subject: generated.subject,
      aiBodyText: generated.bodyText,
      aiBodyHtml: generated.bodyHtml,
      toEmail: recipients.toEmail,
      ccEmails: recipients.ccEmails,
      meetingAction: meeting?.ok ? meeting.action : null,
      editedBodyText: null,
      editedBodyHtml: null,
      editedByUserId: null,
      status: "awaiting_review",
      provider: generated.provider,
      model: generated.model,
      request: generated.request,
      response: generated.response && typeof generated.response === "object"
        ? generated.response as Record<string, unknown>
        : { value: generated.response },
      error: null,
      updatedAt: now,
    }).where(eq(crmDrafts.id, draft.id)).returning();
    if (!updated) throw new Error("Generated CRM draft update did not return a row");

    await tx.delete(crmDraftKnowledgeCitations).where(eq(crmDraftKnowledgeCitations.draftId, draft.id));
    const knowledge = generated.prompt.snapshot.knowledge;
    if (Array.isArray(knowledge) && knowledge.length) {
      const citations = knowledge.flatMap((item) => {
        if (!item || typeof item !== "object") return [];
        const value = item as Record<string, unknown>;
        if (
          typeof value.documentVersionId !== "string"
          || typeof value.excerpt !== "string"
          || typeof value.excerptHash !== "string"
        ) return [];
        return [{
          draftId: draft.id,
          documentVersionId: value.documentVersionId,
          excerpt: value.excerpt,
          excerptHash: value.excerptHash,
          rank: String(typeof value.rank === "number" ? value.rank : 0),
        }];
      });
      if (citations.length) await tx.insert(crmDraftKnowledgeCitations).values(citations);
    }
    let autoSendAt: Date | null = null;
    if (draft.sequenceStepRunId) {
      await tx.update(crmSequenceStepRuns).set({ status: "awaiting_review", lastError: null, updatedAt: now })
        .where(eq(crmSequenceStepRuns.id, draft.sequenceStepRunId));
      // A step of a sequence that sends it on its own goes to the sender, not
      // to a person — unless a person asked for this rewrite, in which case
      // they are reviewing it already. Follow-ups go at once (their delay is
      // behind them); the immediate reply after AUTO_REPLY_HOLD_MS, and only
      // when it answers the latest inbound on a stage that was applied — a
      // classification held for review stays a person's.
      if (!options.personRequested) {
        const [scope] = await tx.select({
          stepType: crmSequenceSteps.stepType,
          autoSendFollowUps: crmSequences.autoSendFollowUps,
          autoSendReply: crmSequences.autoSendReply,
        })
          .from(crmSequenceStepRuns)
          .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
          .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
          .innerJoin(crmSequences, eq(crmSequences.id, crmSequenceRuns.sequenceId))
          .where(and(inOrg(crmSequenceRuns), eq(crmSequenceStepRuns.id, draft.sequenceStepRunId))).limit(1);
        if (scope?.stepType === "follow_up" && scope.autoSendFollowUps) {
          autoSendAt = now;
        } else if (
          scope?.stepType === "reply" && scope.autoSendReply
          && draft.replyForMessageId && draft.replyForMessageId === record.latestInboundMessageId
        ) {
          const [classification] = await tx.select({ status: crmClassifications.status }).from(crmClassifications)
            .where(and(
              eq(crmClassifications.crmRecordId, record.id),
              eq(crmClassifications.messageId, draft.replyForMessageId),
            ))
            .orderBy(desc(crmClassifications.createdAt)).limit(1);
          if (isAppliedClassificationStatus(classification?.status)) {
            autoSendAt = new Date(now.getTime() + AUTO_REPLY_HOLD_MS);
          }
        }
      }
    }
    if (autoSendAt) {
      // Off the person's desk: it waits for its account's turn (and a reply
      // for its hold) in autoFollowUps.ts, where "Review before sending" can
      // still stop it.
      await tx.update(crmDrafts).set({ autoSendAt }).where(eq(crmDrafts.id, draft.id));
      await tx.update(crmRecords).set({ workflowState: "waiting", nextActionAt: null, updatedAt: now })
        .where(eq(crmRecords.id, record.id));
    } else {
      // The draft is what the person has to act on, so it is due now.
      await tx.update(crmRecords).set({ workflowState: "action_required", nextActionAt: now, updatedAt: now })
        .where(eq(crmRecords.id, record.id));
    }
    await appendCrmEvent(tx, {
      personId: record.personId,
      crmRecordId: record.id,
      pipelineId: record.pipelineId,
      eventType: "draft.generated",
      actorType: "ai",
      toData: { draftId: draft.id, revision: updated.revision, sequenceStepRunId: draft.sequenceStepRunId },
      meta: {
        provider: generated.provider,
        model: generated.model,
        ...(prepared.promptInput.revision ? { reviewerFeedback: prepared.promptInput.revision.reviewerFeedback } : {}),
        ...(autoSendAt ? { autoSend: true, autoSendAt: autoSendAt.toISOString() } : {}),
        ...(prepared.calendar ? { calendar: true } : {}),
        ...(meeting?.ok ? { meeting: describeMeetingAction(meeting.action) } : meeting ? { meetingDropped: meeting.reason } : {}),
      },
      contextVersion: record.contextVersion,
    });
    return autoSendAt ? { ...updated, autoSendAt } : updated;
  });
}

async function failDraftGeneration(draftId: string, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, draftId))).limit(1).for("update");
    if (!draft || draft.status !== "generating") return;
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    const now = new Date();
    await tx.update(crmDrafts).set({ status: "failed", error: message, updatedAt: now }).where(eq(crmDrafts.id, draft.id));
    if (draft.sequenceStepRunId) {
      await tx.update(crmSequenceStepRuns).set({ status: "failed", lastError: message, updatedAt: now })
        .where(eq(crmSequenceStepRuns.id, draft.sequenceStepRunId));
    }
    // A person asked for a meeting's email and is told it failed; the lead's own work goes on.
    if (!draft.meetingFollowUp) {
      await tx.update(crmRecords).set({ workflowState: "error", nextActionAt: null, updatedAt: now })
        .where(eq(crmRecords.id, record.id));
    }
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
      eventType: "draft.failed", actorType: "ai", toData: { draftId: draft.id },
      meta: { error: message }, contextVersion: record.contextVersion,
    });
  });
}

/**
 * What the model is told when no sequence covers the reply.
 *
 * Every inbound reply gets a draft now, including the ones the taxonomy has no
 * playbook for ("Ok", a thumbs-up, "I'm not the right person"). Without a step
 * to follow, the thread itself is the brief.
 */
export const FALLBACK_STEP_INSTRUCTIONS = [
  "No reply playbook is configured for this conversation, so the thread is the brief.",
  "Read the whole conversation and write the reply the situation actually calls for:",
  "answer any question the person asked, acknowledge what they told us, and propose one",
  "sensible next step. Use only facts present in the conversation or the supplied",
  "knowledge — never invent product details, pricing, availability, names, dates or",
  "commitments. If the latest message is only an acknowledgement with no question, keep",
  "the reply short and low-pressure rather than manufacturing enthusiasm. If the person",
  "says they are not the right contact, thank them and ask who is.",
].join(" ");

/**
 * A follow-up that came due (dueFollowUpDrafts.ts): the draft's brief is the
 * rep's note, and it is only started while the record still waits for `dueAt`.
 */
export type ScheduledFollowUpDraft = {
  note: string;
  dueAt: Date;
  /** Rewriting the draft already made for the day: the note again, without the claim. */
  redraft?: boolean;
};

const FALLBACK_DRAFT_STATUSES = ["generating", "awaiting_review", "failed"] as const;

/**
 * Prepare a draft for a record that has no active sequence step.
 *
 * Mirrors loadDraftContext, minus everything that comes from a step: the draft
 * is written with a null sequence_step_run_id (the column has always allowed
 * it) and the prompt carries a synthesized position-1 step: a reply, or a
 * follow-up when it is one a rep scheduled.
 */
async function loadFallbackDraftContext(
  tx: CrmTransaction,
  recordId: string,
  scheduled: ScheduledFollowUpDraft | null = null,
  writing: DraftWritingRequest = {},
): Promise<PreparedDraft | null> {
  const record = await lockCrmRecord(tx, recordId);
  if (scheduled && !scheduled.redraft) {
    // The claim, under the record's lock: still waiting for that very time,
    // and nothing (open, failed or discarded) was ever drafted at this
    // version, so a second run, or a retry after a failure, finds nothing to do.
    if (record.workflowState !== "waiting" || record.nextActionAt?.getTime() !== scheduled.dueAt.getTime()) return null;
    const [already] = await tx.select({ id: crmDrafts.id }).from(crmDrafts)
      // The email of a meeting is not the day's follow-up.
      .where(and(eq(crmDrafts.crmRecordId, record.id), eq(crmDrafts.expectedContextVersion, record.contextVersion), isNull(crmDrafts.meetingFollowUp))).limit(1);
    if (already) return null;
  }
  // Both of these are "nothing to draft", not failures — returning null keeps
  // the job from retrying three times over a record we deliberately skip.
  if (!record.latestInboundMessageId) return null;
  if (await isPersonDoNotContact(tx, record.personId)) return null;

  const [conversation] = await tx
    .select({ conversation: crmConversations })
    .from(crmConversationMessages)
    .innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId))
    .where(eq(crmConversationMessages.id, record.latestInboundMessageId))
    .limit(1);
  if (!conversation) {
    throw new CrmNotFoundError("CRM conversation for message", record.latestInboundMessageId);
  }

  const subject = await loadDraftSubject(tx, record, conversation.conversation.id, {
    query: scheduled?.note ?? FALLBACK_STEP_INSTRUCTIONS,
    knowledgeTags: [],
  }, [], writing);

  const now = new Date();
  const [existing] = await tx
    .select()
    .from(crmDrafts)
    .where(and(
      eq(crmDrafts.crmRecordId, record.id),
      isNull(crmDrafts.sequenceStepRunId),
      isNull(crmDrafts.meetingFollowUp),
      eq(crmDrafts.expectedContextVersion, record.contextVersion),
      inArray(crmDrafts.status, [...FALLBACK_DRAFT_STATUSES]),
    ))
    .orderBy(desc(crmDrafts.createdAt))
    .limit(1)
    .for("update");

  let draft: CrmDraft | undefined;
  if (existing) {
    await cancelOpenApprovalsInTransaction(tx, { draftId: existing.id });
    [draft] = await tx.update(crmDrafts).set({
      status: "generating",
      error: null,
      revision: existing.revision + 1,
      updatedAt: now,
    }).where(eq(crmDrafts.id, existing.id)).returning();
  } else {
    [draft] = await tx.insert(crmDrafts).values({
      crmRecordId: record.id,
      conversationId: conversation.conversation.id,
      replyForMessageId: record.latestInboundMessageId,
      sequenceStepRunId: null,
      expectedContextVersion: record.contextVersion,
      channel: conversation.conversation.channel,
      status: "generating",
    }).returning();
  }
  if (!draft) throw new Error("CRM fallback draft insert did not return a row");

  return {
    draft,
    promptInput: {
      channel: conversation.conversation.channel,
      sequenceStep: {
        id: null,
        name: scheduled ? "Scheduled follow-up" : "Free-form reply",
        position: 1,
        stepType: scheduled ? "follow_up" : "reply",
        subjectTemplate: null,
        bodyTemplate: null,
        // A scheduled follow-up's brief is the operator's own note.
        aiInstructions: scheduled?.note ?? FALLBACK_STEP_INSTRUCTIONS,
        knowledgeTags: [],
      },
      ...subject,
    },
  };
}

/**
 * Draft a reply for a record no sequence covers. Same generation, review and
 * failure handling as the sequence path — only the brief differs.
 */
export async function generateFallbackDraft(
  recordId: string,
  dependencies: { complete?: DraftCompletion } = {},
  revision: DraftRevisionRequest | null = null,
  scheduled: ScheduledFollowUpDraft | null = null,
  writing: DraftWritingRequest = {},
): Promise<CrmDraft | null> {
  const loaded = await withCrmTransaction((tx) => loadFallbackDraftContext(tx, recordId, scheduled, writing));
  if (!loaded) return null;
  const prepared = await withDraftCalendar(await withDraftReferrals(loaded));
  try {
    const generated = await generateCrmDraft({ ...prepared.promptInput, revision, trace: draftTrace(prepared) }, dependencies);
    return await finishGeneratedDraft(prepared, generated);
  } catch (error) {
    await failDraftGeneration(prepared.draft.id, error);
    throw error;
  }
}

/**
 * The follow-up email of a meeting (meetingFollowUp.server.ts), on the
 * conversation it was given: a new draft, or with `draftId` the same one
 * written again. It is always reviewed by a person and never sent by itself.
 */
export async function writeMeetingFollowUpDraft(
  prepare: (tx: CrmTransaction) => Promise<
    | { recordId: string; draftId: string }
    | { recordId: string; conversationId: string; followUp: Omit<CrmDraftMeetingFollowUp, "resumeAt"> }
  >,
  dependencies: { complete?: DraftCompletion } = {},
  revision: DraftRevisionRequest | null = null,
  writing: DraftWritingRequest = {},
): Promise<CrmDraft> {
  const prepared = await withCrmTransaction(async (tx): Promise<PreparedDraft> => {
    const target = await prepare(tx);
    const record = await lockCrmRecord(tx, target.recordId);
    if (await isPersonDoNotContact(tx, record.personId)) throw new CrmConflictError("This Person is globally marked Do Not Contact");
    const now = new Date();
    let draft: CrmDraft | undefined;
    if ("draftId" in target) {
      await cancelOpenApprovalsInTransaction(tx, { draftId: target.draftId });
      [draft] = await tx.update(crmDrafts).set({
        status: "generating", error: null, revision: sql`${crmDrafts.revision} + 1`, expectedContextVersion: record.contextVersion, updatedAt: now,
      }).where(and(draftInOrg(), eq(crmDrafts.id, target.draftId), inArray(crmDrafts.status, ["awaiting_review", "failed", "generating"]))).returning();
      if (!draft) throw new CrmConflictError("This draft can no longer be rewritten");
    } else {
      const waitsFor = record.workflowState === "waiting" && record.nextActionAt && record.nextActionAt > now ? record.nextActionAt.toISOString() : null;
      [draft] = await tx.insert(crmDrafts).values({
        crmRecordId: record.id,
        conversationId: target.conversationId,
        expectedContextVersion: record.contextVersion,
        channel: "email",
        status: "generating",
        meetingFollowUp: { ...target.followUp, resumeAt: waitsFor },
      }).returning();
    }
    const followUp = draft?.meetingFollowUp;
    if (!draft || !followUp) throw new Error("CRM meeting draft write did not return a row");
    const { recap, recordingId } = followUp;
    const subject = await loadDraftSubject(tx, record, draft.conversationId, {
      query: [recap.mention, recap.summary, ...recap.theyNeed].filter(Boolean).join(" ").slice(0, 1_000) || MEETING_FOLLOW_UP_INSTRUCTIONS,
      knowledgeTags: [],
    }, [], writing);
    return {
      draft,
      promptInput: {
        channel: draft.channel,
        sequenceStep: { id: null, name: "Follow-up email after a meeting", position: 1, stepType: "follow_up", aiInstructions: MEETING_FOLLOW_UP_INSTRUCTIONS, knowledgeTags: [] },
        ...subject,
        // This meeting is in the recap; earlier ones stay as context.
        recentConversation: subject.recentConversation.filter((message) => message.id !== `recording:${recordingId}`),
        meetingRecap: recap,
      },
    };
  });
  try {
    const generated = await generateCrmDraft({ ...prepared.promptInput, revision, trace: draftTrace(prepared) }, dependencies);
    return await finishGeneratedDraft(prepared, generated);
  } catch (error) {
    await failDraftGeneration(prepared.draft.id, error);
    throw error;
  }
}

/**
 * A reminder ('before_meeting' step) that came due is drafted only while its
 * meeting is still booked and ahead. Normally a cancellation or reschedule
 * re-times it already (rescheduleMeetingStepsInTransaction); this is the
 * safety net when that did not happen: the step is skipped and the run moves
 * on. Returns whether it was skipped.
 */
async function skipReminderWithoutMeeting(stepRunId: string): Promise<boolean> {
  return withCrmTransaction(async (tx) => {
    const [scope] = await tx.select({ timing: crmSequenceSteps.timing, recordId: crmSequenceRuns.crmRecordId })
      .from(crmSequenceStepRuns)
      .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
      .innerJoin(crmSequenceRuns, eq(crmSequenceRuns.id, crmSequenceStepRuns.sequenceRunId))
      .where(and(inOrg(crmSequenceRuns), eq(crmSequenceStepRuns.id, stepRunId)))
      .limit(1);
    if (!scope || scope.timing !== "before_meeting") return false;
    const meetingStartAt = await openMeetingStartAtInTransaction(tx, scope.recordId);
    if (meetingStartAt && meetingStartAt.getTime() > Date.now()) return false;
    await rescheduleMeetingStepsInTransaction(tx, scope.recordId, null);
    return true;
  });
}

export async function generateDraftForStep(
  stepRunId: string,
  dependencies: { complete?: DraftCompletion } = {},
  revision: DraftRevisionRequest | null = null,
  regenerating = false,
  writing: DraftWritingRequest = {},
): Promise<CrmDraft> {
  if (!regenerating && await skipReminderWithoutMeeting(stepRunId)) {
    throw new CrmConflictError("The meeting this reminder was for is no longer booked or has started; the step was skipped");
  }
  const loaded = await withCrmTransaction((tx) => loadDraftContext(tx, stepRunId, regenerating, writing));
  let prepared = loaded;
  try {
    prepared = await withDraftCalendar(await withDraftReferrals(loaded));
    const generated = await generateCrmDraft({ ...prepared.promptInput, revision, trace: draftTrace(prepared) }, dependencies);
    return await finishGeneratedDraft(prepared, generated, { personRequested: regenerating });
  } catch (error) {
    await failDraftGeneration(prepared.draft.id, error);
    throw error;
  }
}

export async function updateDraft(input: {
  draftId: string;
  revision: number;
  subject?: string | null;
  bodyText: string;
  bodyHtml?: string | null;
  actorRef?: string | null;
  /** The signed-in person who typed it; left out for an AI assistant or API key. */
  editedByUserId?: string | null;
}): Promise<CrmDraft> {
  const bodyText = input.bodyText.trim();
  if (!bodyText) throw new Error("Draft body is required");
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, input.draftId))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", input.draftId);
    if (draft.status !== "awaiting_review") throw new CrmConflictError("Only awaiting-review drafts can be edited");
    if (draft.revision !== input.revision) throw new CrmConflictError("Draft revision is stale");
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    assertCurrentCrmContext(record, { contextVersion: draft.expectedContextVersion });
    const subject = draft.channel === "email" ? input.subject?.trim() || draft.subject : null;
    if (draft.channel === "email" && !subject) throw new Error("Email subject is required");
    // Saved again as it already stands ("send" carries the text along): not a
    // new version, so an approval of it still counts.
    if (subject === draft.subject && bodyText === draft.editedBodyText && (input.bodyHtml?.trim() || null) === draft.editedBodyHtml) return draft;
    await cancelOpenApprovalsInTransaction(tx, { draftId: draft.id });
    const [updated] = await tx.update(crmDrafts).set({
      subject,
      editedBodyText: bodyText,
      editedBodyHtml: input.bodyHtml?.trim() || null,
      // Saving the text as it stood (Send does) makes nobody its author.
      editedByUserId: sameWords(draftBody(draft).text, bodyText) ? draft.editedByUserId : input.editedByUserId ?? null,
      revision: draft.revision + 1,
      updatedAt: new Date(),
    }).where(eq(crmDrafts.id, draft.id)).returning();
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
      eventType: "draft.edited", actorType: "authenticated_operator", actorRef: input.actorRef,
      fromData: { draftId: draft.id, revision: draft.revision },
      toData: { draftId: draft.id, revision: updated!.revision }, contextVersion: record.contextVersion,
    });
    return updated!;
  });
}

/**
 * "Don't book": the draft goes out as written but changes nothing on the
 * calendar. Only before its send has touched Cal.com.
 */
export async function removeDraftMeetingAction(input: { draftId: string; revision: number; actorRef?: string | null }): Promise<CrmDraft> {
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, input.draftId))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", input.draftId);
    if (draft.status !== "awaiting_review") throw new CrmConflictError("Only awaiting-review drafts can be changed");
    if (draft.revision !== input.revision) throw new CrmConflictError("Draft revision is stale");
    if (!draft.meetingAction) return draft;
    if (draft.meetingAction.status !== "pending") throw new CrmConflictError("This meeting was already sent to Cal.com");
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    await cancelOpenApprovalsInTransaction(tx, { draftId: draft.id });
    const [updated] = await tx.update(crmDrafts).set({ meetingAction: null, revision: draft.revision + 1, updatedAt: new Date() })
      .where(eq(crmDrafts.id, draft.id)).returning();
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
      eventType: "draft.meeting_removed", actorType: "authenticated_operator", actorRef: input.actorRef,
      toData: { draftId: draft.id, revision: updated!.revision },
      meta: { meeting: describeMeetingAction(draft.meetingAction) },
      contextVersion: record.contextVersion,
    });
    return updated!;
  });
}

/**
 * The scheduled follow-up a step-less draft was written for, so rewriting it
 * keeps the rep's note as the brief. Scheduling discards every open draft and
 * bumps the record's version, so a draft at that version is the day's.
 * Once the record has moved on (a reply, a stage move) the note is out of date
 * and the thread is the brief.
 */
async function scheduledFollowUpOf(draft: CrmDraft): Promise<ScheduledFollowUpDraft | null> {
  const [event] = await db.select({ toData: crmEvents.toData, actorRef: crmEvents.actorRef, createdAt: crmEvents.createdAt })
    .from(crmEvents)
    .innerJoin(crmRecords, eq(crmRecords.id, crmEvents.crmRecordId))
    .where(and(
      inOrg(crmEvents),
      inOrg(crmRecords),
      eq(crmRecords.contextVersion, crmEvents.contextVersion),
      eq(crmEvents.crmRecordId, draft.crmRecordId),
      eq(crmEvents.eventType, FOLLOW_UP_EVENT),
      eq(crmEvents.contextVersion, draft.expectedContextVersion),
    ))
    .orderBy(desc(crmEvents.createdAt))
    .limit(1);
  const followUp = event ? followUpFromEventData(event.toData, event) : null;
  return followUp ? { note: followUp.note, dueAt: new Date(followUp.dueAt), redraft: true } : null;
}

/**
 * Rewrite a draft. `feedback` is what the reviewer wants changed; with it the
 * model also sees the draft it is replacing (edits included, since those show
 * the direction the reviewer was already taking). Without it the same prompt
 * simply runs again. `writing.mode` is separate from the feedback: it applies
 * with or without one.
 */
export async function regenerateDraft(
  draftId: string,
  dependencies: { complete?: DraftCompletion } = {},
  feedback: string | null = null,
  writing: DraftWritingRequest = {},
): Promise<CrmDraft> {
  const [draft] = await db.select().from(crmDrafts)
    .where(and(draftInOrg(), eq(crmDrafts.id, draftId))).limit(1);
  if (!draft) throw new CrmNotFoundError("CRM draft", draftId);
  if (!["awaiting_review", "failed"].includes(draft.status)) {
    throw new CrmConflictError(`Cannot regenerate a ${draft.status} draft`);
  }
  const previousBody = (draft.editedBodyText ?? draft.aiBodyText ?? "").trim();
  const revision: DraftRevisionRequest | null = feedback?.trim() && previousBody
    ? { previousDraft: { subject: draft.subject, bodyText: previousBody }, reviewerFeedback: feedback.trim() }
    : null;
  if (draft.sequenceStepRunId) return generateDraftForStep(draft.sequenceStepRunId, dependencies, revision, true, writing);
  if (draft.meetingFollowUp) return writeMeetingFollowUpDraft(async () => ({ recordId: draft.crmRecordId, draftId: draft.id }), dependencies, revision, writing);
  // A step-less draft the AI wrote is a no-sequence fallback and can be redrafted;
  // one a human typed (createManualDraft) has no prompt to regenerate from.
  if (!draft.provider) throw new CrmConflictError("One-off manual drafts cannot be regenerated");
  const scheduled = await scheduledFollowUpOf(draft);
  const regenerated = await generateFallbackDraft(draft.crmRecordId, dependencies, revision, scheduled, writing);
  if (!regenerated) throw new CrmConflictError("This record can no longer be drafted for");
  return regenerated;
}

export async function discardDraft(input: { draftId: string; actorRef?: string | null }): Promise<CrmDraft> {
  return withCrmTransaction(async (tx) => {
    const [draft] = await tx.select().from(crmDrafts)
      .where(and(draftInOrg(), eq(crmDrafts.id, input.draftId))).limit(1).for("update");
    if (!draft) throw new CrmNotFoundError("CRM draft", input.draftId);
    if (!["awaiting_review", "failed"].includes(draft.status)) {
      throw new CrmConflictError(`Cannot discard a ${draft.status} draft`);
    }
    const record = await lockCrmRecord(tx, draft.crmRecordId);
    await cancelOpenApprovalsInTransaction(tx, { draftId: draft.id });
    const [updated] = await tx.update(crmDrafts).set({ status: "discarded", updatedAt: new Date() })
      .where(eq(crmDrafts.id, draft.id)).returning();
    const resumeAt = resumeAfterMeetingFollowUp(draft, new Date());
    if (resumeAt && record.workflowState === "action_required" && record.contextVersion === draft.expectedContextVersion) {
      await tx.update(crmRecords).set({ workflowState: "waiting", nextActionAt: resumeAt, updatedAt: new Date() }).where(eq(crmRecords.id, record.id));
    }
    await appendCrmEvent(tx, {
      personId: record.personId, crmRecordId: record.id, pipelineId: record.pipelineId,
      eventType: "draft.discarded", actorType: "authenticated_operator", actorRef: input.actorRef,
      toData: { draftId: draft.id }, contextVersion: record.contextVersion,
    });
    return updated!;
  });
}
