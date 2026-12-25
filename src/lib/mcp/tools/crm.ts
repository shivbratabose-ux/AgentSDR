import "server-only";

import { draftRecipientView } from "@/lib/crm/draftRecipients";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { db } from "@/lib/db";
import { CRM_ACTION_GROUPS } from "@/lib/crm/actionGroups";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { listCategoryConfiguration } from "@/lib/crm/categories";
import { getCrmAiInstructions } from "@/lib/crm/aiSettings";
import { formatAiInstructions } from "@/lib/crm/ai/instructions";
import { loadDraftNow, loadDraftSender } from "@/lib/crm/draftSender";
import { discardDraft, FALLBACK_STEP_INSTRUCTIONS, regenerateDraft, updateDraft } from "@/lib/crm/drafts";
import { retrieveKnowledge } from "@/lib/crm/knowledge";
import { getKnowledgeDocument, listKnowledgeDocuments } from "@/lib/crm/knowledge-service";
import {
  acknowledgeClassification,
  applyHumanClassification,
  closeCrmRecord,
  createManualDraft,
  moveRecordStage,
  moveRecordToPipeline,
  reopenCrmRecord,
  scheduleFollowUpOn,
} from "@/lib/crm/operations";
import { CRM_CLOSE_OUTCOMES, CRM_CLOSE_REASON_MAX_LENGTH, CRM_CLOSE_REASONS } from "@/lib/crm/closeReasons";
import { listPipelines } from "@/lib/crm/pipelines";
import { createRecordTask, listOpenTasks, listTasksForRecord, updateRecordTask } from "@/lib/crm/tasks";
import { daysInStage, formatDealFieldValue, type DealField } from "@/lib/crm/dealFields";
import { setRecordFieldValues } from "@/lib/crm/dealFields.server";
import { TASK_NOTES_MAX, TASK_TITLE_MAX } from "@/lib/crm/taskRules";
import { resolveOwnerFilter } from "@/lib/crm/boardViews";
import { getSubcategory } from "@/lib/crm/categories";
import { followUpDateError, MAX_FOLLOW_UP_DAYS } from "@/lib/crm/followUpDate";
import { FOLLOW_UP_NOTE_MAX, FOLLOW_UP_NOTE_MIN } from "@/lib/crm/followUpNote";
import { clearPersonDoNotContact, setPersonDoNotContact } from "@/lib/crm/policies";
import { countCrmActionGroups, getCrmRecordWorkspace, listCrmActions, newestRunSummaries } from "@/lib/crm/queries";
import { crmDrafts, crmPipelines, crmRecords, crmSequenceSteps, crmSubcategories } from "@/lib/crm/schema";
import { members, users } from "@/lib/auth/schema";
import { callRecordings } from "@/lib/meetings/schema";
import { readStoredNotes } from "@/lib/meetings/notesRules";
import { plainMeetingSummary } from "@/lib/crm/callHistory";
import { describeMeetingAction } from "@/lib/crm/calendar";
import { loadRecordWhatsappGroup } from "@/lib/calls/groups.server";
import { sendOrRequestApproval } from "@/lib/crm/approvalDecisions.server";
import { approvalRequired, listApprovals } from "@/lib/crm/approvals.server";
import { APPROVAL_NOTE_MAX, SENT_FOR_APPROVAL } from "@/lib/crm/approvalRules";
import { closeAfterSend } from "@/lib/crm/sendAndClose";
import { snoozeSequence } from "@/lib/crm/sequences";
import { getPrompt } from "@/lib/observability/langfuse";
import { CallApiError, getCall, listCalls } from "@/lib/calls/sessions";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { API_SCOPES, type ApiScope } from "@/lib/publicApi/scopes";
import type { McpCaller } from "../caller";
import {
  ACTION_GROUP_LABELS,
  compact,
  draftBody,
  draftNextSteps,
  errorResult,
  iso,
  jsonResult,
  meetingNeedsAnswer,
  personName,
  pickMeetings,
  recordUrl,
  referralMissing,
  sortReferrals,
  stageLabel,
  truncate,
  whyInQueueText,
} from "../format";
import { appBaseUrl } from "../oauth";
import { callerOf, CrmToolError, run, uuid } from "./runtime";

/**
 * The CRM's Action required queue as MCP tools: everything a rep does there —
 * read the queue, open a lead with its whole thread, review and send the AI's
 * draft (or write their own), confirm or correct the AI's reading of a reply,
 * move a stage, snooze, close, mark Do Not Contact.
 *
 * The read tools carry what a rep sees in the app so the model does not decide
 * blind: why a row is queued, the meeting that matters (with its id), the date
 * the lead named, the owner, and on a record its meetings (with recordings and
 * notes), referrals, "Follow up later" note, booking-link stats and WhatsApp group.
 *
 * Each tool calls the same lib functions the app's routes call, inside the
 * caller's organization, so every rule the UI obeys (Do Not Contact, sending
 * guards, optimistic concurrency, sequences starting on send) holds here too.
 */

const CATEGORY_KEYS = ["customer", "interested", "not_interested", "other"] as const;
const CHANNELS = ["email", "linkedin", "whatsapp"] as const;

export { CrmToolError } from "./runtime";

// ---------------------------------------------------------------------------
// Shapes

type ActionRow = Awaited<ReturnType<typeof listCrmActions>>["actions"][number];

/** Which records crm_list_records reads: the queue, every open record (the CRM's pipeline), or the closed ones. */
const LIST_VIEWS = ["action_required", "open", "closed"] as const;
type ListView = (typeof LIST_VIEWS)[number];
const PIPELINE_STAGE_KEYS = ["needs_action", "waiting", "exhausted"] as const;

type RunSummary = Awaited<ReturnType<typeof newestRunSummaries>>[number];

/** Where a lead stands in its follow-ups, from its newest sequence run (null = it never had one). */
type StageQuiet = { key: string; whenQuiet: string; quietAfterDays: number | null } | null | undefined;

/** What happens when nothing is left to do: the record's STAGE decides (loop / close / bring_back after N days). */
function whenFinishedFact(stage: StageQuiet) {
  if (!stage) return null;
  const action = stage.whenQuiet === "loop" || stage.whenQuiet === "close" ? stage.whenQuiet : ("bring_back" as const);
  return { action, afterDays: stage.quietAfterDays };
}

function followUpsFact(run: RunSummary | null | undefined, stage?: StageQuiet) {
  if (!run) return { sequence: null, sent: 0, total: 0, lastSentAt: null, state: "none" as const, whenFinished: whenFinishedFact(stage) };
  const state = run.status === "active" || run.status === "paused" ? ("running" as const) : run.status === "completed" ? ("finished" as const) : ("none" as const);
  return {
    sequence: run.sequenceName,
    sent: Number(run.followUpsSent),
    total: Number(run.followUpsTotal),
    lastSentAt: run.followUpsLastSentAt ? new Date(run.followUpsLastSentAt).toISOString() : null,
    state,
    whenFinished: whenFinishedFact(stage),
  };
}

/** Names for ids a page of rows carries: sub-stages the AI proposed, and the members who own records. */
type NameLookup = { stages: Map<string, string>; owners: Map<string, string> };

/** Sub-stage names by id, in this organization (sub-stages are scoped through their pipeline). */
async function stageNamesById(ids: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!unique.length) return new Map();
  const rows = await db.select({ id: crmSubcategories.id, name: crmSubcategories.name }).from(crmSubcategories)
    .innerJoin(crmPipelines, eq(crmPipelines.id, crmSubcategories.pipelineId))
    .where(and(inOrg(crmPipelines), inArray(crmSubcategories.id, unique)));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** Member names by user id, for this organization only. */
async function ownerNamesById(ids: ReadonlyArray<string | null | undefined>): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (!unique.length) return new Map();
  const rows = await db.select({ id: users.id, name: users.name }).from(members)
    .innerJoin(users, eq(users.id, members.userId))
    .where(and(eq(members.organizationId, currentOrganizationId()), inArray(members.userId, unique)));
  return new Map(rows.map((row) => [row.id, row.name]));
}

/** The meeting that matters for a queue row: the ended one awaiting an answer, else the next upcoming. */
function rowMeeting(row: ActionRow) {
  if (row.dueMeeting) {
    return compact({
      id: row.dueMeeting.id,
      startsAt: iso(row.dueMeeting.startAt),
      endsAt: iso(row.dueMeeting.endAt),
      recorded: Boolean(row.dueMeeting.recordingId),
      needsAnswer: true,
    });
  }
  if (row.nextMeeting) {
    return compact({ id: row.nextMeeting.id, startsAt: iso(row.nextMeeting.startAt), endsAt: iso(row.nextMeeting.endAt), joinUrl: row.nextMeeting.meetingUrl });
  }
  return null;
}

function shapeAction(row: ActionRow, detailed: boolean, baseUrl: string, view: ListView, names: NameLookup) {
  const draft = row.draft;
  const run = row.activeRun;
  const classification = row.classification;
  const namedDate = iso(classification?.suggestedNextActionAt);
  const meeting = rowMeeting(row);
  const proposedStage = classification
    ? names.stages.get(classification.proposedSubcategoryId ?? "") ?? null
    : null;
  return {
    recordId: row.recordId,
    contextVersion: row.record.contextVersion,
    url: recordUrl(baseUrl, row.recordId),
    action: row.actionType,
    // Why the row is here, in plain words ("All 3 follow-ups sent · last on 12 Dec · no reply").
    whyInQueue: whyInQueueText({ group: view === "action_required" ? row.group : null, actionType: row.actionType, namedDate }),
    ...(meeting ? { meeting } : {}),
    // The date the lead named ("mid next week"); it becomes the next action when we answer.
    ...(namedDate ? { namedDate } : {}),
    ...(row.subcategory?.key === "out_of_office" ? { outOfOffice: { backOn: namedDate } } : {}),
    ...(row.followUp ? { followUpLater: { dueAt: iso(row.followUp.dueAt), note: truncate(row.followUp.note, 300), by: row.followUp.actorRef ?? null } } : {}),
    followUps: followUpsFact(row.lastRun, row.subcategory),
    person: {
      id: row.person.id,
      name: personName(row.person),
      email: row.person.email ?? null,
      title: row.person.title ?? null,
      company: row.company?.name ?? null,
      ...compact({ phone: row.person.phone, linkedinUrl: row.person.linkedinUrl }),
    },
    channel: row.channel,
    stage: {
      categoryKey: row.record.categoryKey,
      subcategoryId: row.record.subcategoryId,
      label: stageLabel(row.record.categoryKey, row.subcategory?.name ?? null),
    },
    pipeline: { id: row.pipeline.id, name: row.pipeline.name },
    ownerUserId: row.ownerUserId,
    ...(row.ownerUserId && names.owners.get(row.ownerUserId) ? { ownerName: names.owners.get(row.ownerUserId) } : {}),
    openTaskCount: row.openTaskCount,
    nextTask: row.nextTask,
    ...(row.stuck !== null ? { stuck: { daysInStage: row.stuck, limitDays: row.staleAfterDays } } : {}),
    workflowState: row.record.workflowState,
    ...(view === "open" ? { pipelineStage: row.stage } : {}),
    ...(view === "closed" ? { closeOutcome: row.record.closeOutcome ?? null, closedReason: row.record.closedReason ?? null } : {}),
    dueAt: iso(row.dueAt),
    latestReply: row.latestInbound
      ? {
          at: iso(row.latestInbound.sentAt),
          channel: row.latestInbound.channel,
          subject: row.latestInbound.subject ?? null,
          text: truncate(row.latestInbound.bodyText, detailed ? 1500 : 240),
        }
      : null,
    draft: draft
      ? {
          id: draft.id,
          revision: draft.revision,
          status: draft.status,
          channel: draft.channel,
          step: row.draftStepLabel ?? null,
          subject: draft.subject ?? null,
          body: truncate(draftBody(draft), detailed ? 4000 : 300),
          autoSendAt: iso(draft.autoSendAt),
          error: draft.error ?? null,
        }
      : null,
    classification:
      classification && !classification.acknowledgedAt
        ? {
            id: classification.id,
            status: classification.status,
            proposed: stageLabel(classification.proposedCategoryKey, proposedStage),
            ...(classification.proposedSubcategoryId ? { proposedSubcategoryId: classification.proposedSubcategoryId } : {}),
            reasoning: truncate(classification.reasoning, detailed ? 1000 : 200),
          }
        : null,
    sequence: run
      ? { name: run.sequence.name, status: run.run.status, step: run.step?.name ?? null, position: run.run.currentStepPosition }
      : null,
    doNotContact: Boolean(row.contactPolicy?.doNotContact),
    referral: row.referral ?? null,
  };
}

type Workspace = Awaited<ReturnType<typeof getCrmRecordWorkspace>>;

/** The conversation a new reply belongs in: the one the latest reply came in on, else the newest on the record's channel. */
function replyConversationId(workspace: Workspace): string | null {
  const latest = workspace.messages.find((message) => message.id === workspace.latestInboundMessageId);
  if (latest) return latest.conversationId;
  const onChannel = workspace.conversations.filter((conversation) => conversation.channel === workspace.activeChannel);
  return (onChannel.at(-1) ?? workspace.conversations.at(-1))?.id ?? null;
}

/** The customer WhatsApp group of a record, when it has one (or can have one); never fails the read. */
async function whatsappGroupFact(recordId: string) {
  try {
    const { group, stations } = await loadRecordWhatsappGroup(recordId);
    if (group) return compact({ status: group.status, name: group.name, pending: group.pending || undefined, inviteLink: group.inviteLink, error: truncate(group.error, 200), members: group.members.length });
    return stations.length ? { status: "none", customerNumbers: stations.length } : null;
  } catch {
    return null;
  }
}

/** One of the record's meetings as the tools show it, with its recording's notes when there is one. */
function meetingView(
  meeting: Workspace["meetings"][number],
  recordings: ReadonlyMap<string, { summaryMarkdown: string | null; actionItems: Array<{ description: string; completed: boolean; assigneeName: string | null; assigneeEmail: string | null }>; aiNotes: unknown }>,
  now: Date,
) {
  const recording = meeting.recordingId ? recordings.get(meeting.recordingId) : undefined;
  const notes = recording ? readStoredNotes(recording.aiNotes) : null;
  const summary = recording?.summaryMarkdown?.trim() ? truncate(plainMeetingSummary(recording.summaryMarkdown), 1500) : null;
  return compact({
    id: meeting.id,
    startsAt: iso(meeting.startAt),
    endsAt: iso(meeting.endAt),
    status: meeting.status,
    provider: meeting.provider,
    title: meeting.title,
    joinUrl: meeting.meetingUrl,
    outcome: meeting.outcome,
    answer: meeting.answer,
    answerNotes: truncate(meeting.answerNotes, 500),
    needsAnswer: meetingNeedsAnswer(meeting, now) || undefined,
    recording: meeting.recordingId
      ? compact({
          id: meeting.recordingId,
          url: meeting.recordingUrl,
          summary,
          actionItems: (recording?.actionItems ?? []).slice(0, 8).map((item) => compact({
            text: truncate(item.description, 200),
            done: item.completed || undefined,
            assignee: item.assigneeName ?? item.assigneeEmail,
          })),
          aiNotes: notes
            ? compact({
                summary: summary ? null : truncate(notes.summary, 600),
                suggestedAnswer: notes.suggestedAnswer?.answer,
                suggestedAnswerWhy: truncate(notes.suggestedAnswer?.why, 300),
              })
            : null,
        })
      : null,
  });
}

const KNOWLEDGE_KINDS = ["company", "product", "pricing", "faq", "case_study", "objection", "scheduling", "custom"] as const;
/** Knowledge is read whole, as the CRM's drafter reads it; this only guards a pathological document. */
const MAX_KNOWLEDGE_CHARS = 40_000;

type KnowledgeListing = Awaited<ReturnType<typeof listKnowledgeDocuments>>[number];

function knowledgeIndexEntry(document: KnowledgeListing) {
  const content = document.latest?.content ?? "";
  return {
    id: document.id,
    title: document.title,
    kind: document.kind,
    tags: document.tags,
    alwaysInclude: document.alwaysInclude,
    chars: content.length,
    preview: truncate(content, 200),
  };
}

/**
 * The sequence step a message for this record is written for: the draft's own
 * step, else the active run's current one. Null when the record runs no
 * sequence — the CRM's drafter then follows FALLBACK_STEP_INSTRUCTIONS.
 */
async function currentWritingStep(workspace: Workspace) {
  const draft = workspace.draft;
  const fromDraft = draft?.sequenceStepRunId
    ? workspace.stepRuns.find((row) => row.stepRun.id === draft.sequenceStepRunId) ?? null
    : null;
  const activeRun = workspace.runs.find((row) => row.run.status === "active" || row.run.status === "paused") ?? null;
  const versionId = fromDraft?.step.sequenceVersionId ?? activeRun?.run.sequenceVersionId;
  if (!versionId) return null;
  // Steps hang off an organization-scoped sequence version reached through this record's run.
  const steps = await db.select().from(crmSequenceSteps)
    .where(eq(crmSequenceSteps.sequenceVersionId, versionId))
    .orderBy(asc(crmSequenceSteps.position));
  const step = fromDraft?.step ?? steps.find((row) => row.position === activeRun?.run.currentStepPosition) ?? null;
  if (!step) return null;
  return { step, totalSteps: steps.length, sequenceName: activeRun?.sequence.name ?? null };
}

/** The `owner` input of a tool: "me" is the OAuth caller; an API key has no "me". */
function ownerCondition(owner: string | undefined, caller: McpCaller) {
  if (!owner) return null;
  if (owner === "me" && !caller.userId) {
    throw new CrmToolError("`owner: me` needs a signed-in person; this connection is an API key. Pass a user id or `unassigned`.");
  }
  const resolved = resolveOwnerFilter(owner, caller.userId);
  if (!resolved) throw new CrmToolError("`owner` must be `me`, `unassigned` or a member's user id.");
  return resolved;
}

/** A deal field as the tools show it: key (for crm_update_fields), name, type, the stored value and how it reads. */
function dealFieldView(field: DealField, value: unknown) {
  return {
    key: field.key,
    name: field.name,
    type: field.type,
    ...(field.type === "select" ? { options: field.config.options ?? [] } : {}),
    ...(field.type === "money" ? { currency: field.config.currency ?? "INR" } : {}),
    value: value ?? null,
    display: formatDealFieldValue(field, value) || null,
  };
}

// ---------------------------------------------------------------------------
// Tools

const SERVER_URL_NOTE = "Every record has a `url` that opens it in AgentSDR — share it when the user may want to look themselves.";

/** The scope each tool needs: reading, changing records, or sending. */
export const CRM_TOOL_SCOPES = {
  crm_list_records: "crm:read",
  crm_get_record: "crm:read",
  crm_get_call: "crm:read",
  crm_list_stages: "crm:read",
  crm_get_writing_guide: "crm:read",
  crm_get_knowledge: "crm:read",
  crm_update_draft: "crm:write",
  crm_send_draft: "crm:send",
  crm_regenerate_draft: "crm:write",
  crm_write_draft: "crm:write",
  crm_discard_draft: "crm:write",
  crm_review_classification: "crm:write",
  crm_move_stage: "crm:write",
  crm_snooze: "crm:write",
  crm_schedule_follow_up: "crm:write",
  crm_close_record: "crm:write",
  crm_set_do_not_contact: "crm:write",
  crm_list_tasks: "crm:read",
  crm_list_approvals: "crm:read",
  crm_add_task: "crm:write",
  crm_complete_task: "crm:write",
  crm_update_fields: "crm:write",
} as const satisfies Record<string, ApiScope>;

/** Registers the CRM tools the caller's scopes allow; the rest are not listed at all. */
export function registerCrmTools(server: McpServer, granted: readonly ApiScope[]) {
  const registered = registerAllCrmTools(server);
  for (const [name, tool] of Object.entries(registered)) {
    if (!granted.includes(CRM_TOOL_SCOPES[name as keyof typeof CRM_TOOL_SCOPES])) tool.remove();
  }
}

function registerAllCrmTools(server: McpServer) {
  const baseUrl = appBaseUrl();
  const tools: Record<string, { remove: () => void }> = {};

  tools["crm_list_records"] = server.registerTool(
    "crm_list_records",
    {
      title: "List or find leads",
      description: [
        "List AgentSDR CRM records (one per lead who replied), newest activity first, or find one by name, email or company with `search`.",
        "`view`: `action_required` (default) is the queue of leads waiting on the team; `open` is every open lead, including those waiting on the lead's reply or a scheduled follow-up and those whose follow-ups have all gone out (`pipelineStage`); `closed` is closed records. For \"show me the interested leads\" or to find a person, use `open`; if `search` finds nothing there, try `closed`.",
        "Narrow with `pipeline` (a pipeline id from crm_list_stages; default every pipeline), `owner` (`me`, `unassigned` or a user id), `stage` (customer, interested, not_interested, other), `subcategoryId` (a sub-stage such as \"Demo booked\", ids from crm_list_stages), `channel` and, in the queue, `group`.",
        "Each item says what is needed or what it is waiting on (`action`), who the lead is, their latest reply, the AI's draft if there is one (id + revision, needed to edit or send it) and the record's contextVersion. Use crm_get_record for the whole conversation.",
        "Queue groups: reply = an AI reply draft to approve; follow_up = a follow-up draft to approve or a follow-up that is due; classification = confirm the AI's reading of a reply; next_step = no sequence, decide what's next; meeting_outcome = did they show up to a meeting; referral = the lead named someone else to talk to (see `referral` on the item: a person decides in the app whether to start outreach to them); task = a task on the record is past due (see `nextTask`; crm_list_tasks / crm_complete_task); stuck = the record has been in its stage longer than the stage's stuck limit and nothing is scheduled (see `stuck`, days in stage: move it, add a task with crm_add_task, or close it); problem = a send failed or delivery is uncertain. whatsapp_group = the customer's WhatsApp group is still to be created. next_step = nothing is planned (no task, draft, active follow-up or upcoming meeting) and nothing has happened (our message, their reply, a stage change) for the quiet days of the lead's stage (\"Remind me after\", per stage), or their reply is still unanswered; it applies in any pipeline.",
        "`whyInQueue` says why a row is there in words and `followUps` says where its follow-ups stand (sent of total, whether the sequence finished and what happens then): read both before choosing between a follow-up date, the Long-term loop or a stage move. `meeting` is the meeting that matters (for meeting_outcome the ended one needing an answer, with its id and whether it was recorded; otherwise the next upcoming one with its join link). `namedDate` is the day the lead named in their reply (\"mid next week\"); `outOfOffice.backOn` is their return day; `followUpLater` is the rep's own note and date; `classification.proposed` names the sub-stage the AI proposes.",
      ].join("\n"),
      inputSchema: z.object({
        view: z.enum(LIST_VIEWS).default("action_required").describe("`action_required` (the queue), `open` (every open lead) or `closed`."),
        pipeline: uuid("pipeline").optional().describe("Only records in this pipeline (ids from crm_list_stages)."),
        owner: z.string().trim().min(1).optional().describe("`me` (you; OAuth connections only), `unassigned`, or a member's user id."),
        stage: z.enum(CATEGORY_KEYS).optional().describe("Only records in this stage category."),
        subcategoryId: uuid("subcategoryId").optional().describe("Only this sub-stage (ids from crm_list_stages)."),
        search: z.string().trim().min(1).max(200).optional().describe("Match the person's name or email, or their company's name."),
        channel: z.enum(CHANNELS).optional().describe("Only records whose active channel is this."),
        group: z.enum(CRM_ACTION_GROUPS).optional().describe("view action_required only: one action group."),
        pipelineStage: z
          .enum(PIPELINE_STAGE_KEYS)
          .optional()
          .describe("view open only: `needs_action` (in the queue), `waiting` (on their reply or a scheduled follow-up) or `exhausted` (every follow-up sent, no answer)."),
        overdueOnly: z.boolean().optional().describe("Only records whose next action is past due."),
        limit: z.number().int().min(1).max(50).default(20).describe("Items per page (max 50)."),
        offset: z.number().int().min(0).default(0).describe("Skip this many items; use `nextOffset` from the previous page."),
        detail: z
          .enum(["concise", "detailed"])
          .default("concise")
          .describe("`concise` cuts replies to 240 chars and drafts to 300; `detailed` gives up to 1500 / 4000."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async (caller) => {
        const view = input.view;
        if (input.group && view !== "action_required") throw new CrmToolError("`group` only applies to view action_required.");
        if (input.pipelineStage && view !== "open") throw new CrmToolError("`pipelineStage` only applies to view open.");
        const queue = view === "action_required";
        const owner = ownerCondition(input.owner, caller);
        const [page, counts] = await Promise.all([
          listCrmActions({
            pipelineId: input.pipeline,
            owner,
            scope: queue ? "actions" : "pipeline",
            workflowState: view === "closed" ? "closed" : undefined,
            stage: view === "open" ? input.pipelineStage : undefined,
            actionGroup: queue ? input.group : undefined,
            channel: input.channel,
            categoryKey: input.stage,
            subcategoryId: input.subcategoryId,
            search: input.search,
            overdue: input.overdueOnly || undefined,
            limit: input.limit,
            offset: input.offset,
          }),
          queue ? countCrmActionGroups({ pipelineId: input.pipeline, owner }) : null,
        ]);
        const detailed = input.detail === "detailed";
        const [stages, owners] = await Promise.all([
          stageNamesById(page.actions.map((row) => row.classification?.proposedSubcategoryId)),
          ownerNamesById(page.actions.map((row) => row.ownerUserId)),
        ]);
        const names: NameLookup = { stages, owners };
        return {
          view,
          total: page.total,
          ...(counts
            ? {
                countsByGroup: Object.fromEntries(
                  CRM_ACTION_GROUPS.map((group) => [group, { label: ACTION_GROUP_LABELS[group], count: counts[group] }]),
                ),
              }
            : {}),
          ...(view === "open" && page.stageCounts ? { countsByPipelineStage: page.stageCounts } : {}),
          items: page.actions.map((row) => shapeAction(row, detailed, baseUrl, view, names)),
          nextOffset: page.hasMore ? page.nextOffset : null,
          listUrl: `${baseUrl}/crm/${queue ? "actions" : "pipeline"}`,
        };
      }),
  );

  tools["crm_get_record"] = server.registerTool(
    "crm_get_record",
    {
      title: "Get lead record",
      description: [
        "Everything about one CRM record (a lead's relationship): the person and company (including imported custom fields), stage, owner, the AI's latest classification (with its sub-stage and the date the lead named), the open draft in full (including a meeting it would book and a redirected recipient), the active sequence, the \"Follow up later\" note, meetings (upcoming and recent, with their ids, answers and, when recorded, the summary, action items and AI notes), referrals (pending first, with what is missing), booking-link stats, the customer WhatsApp group, the conversation across email, LinkedIn and WhatsApp (newest messages last), and recent calls.",
        "Read this before drafting, editing or sending a reply. Returns `contextVersion` (for stage changes) and `draft.id` + `draft.revision` (for draft changes).",
        "`stage.daysInStage` is how long it has been in its stage (`stuckAfterDays`: the stage's limit, if any). `dealFields` are the organization's deal fields for this record's pipeline (Store URL, Plan, Monthly value, …) with their values; change them with crm_update_fields.",
        SERVER_URL_NOTE,
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId").describe("From crm_list_records."),
        messageLimit: z.number().int().min(1).max(100).default(15).describe("How many of the most recent messages to include."),
        maxMessageChars: z.number().int().min(200).max(20_000).default(2000).describe("Cut each message body at this length."),
        includeActivity: z.boolean().default(false).describe("Also return the last 15 CRM events (stage changes, sends, …)."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        const workspace = await getCrmRecordWorkspace(input.recordId);
        const [newestRun] = await newestRunSummaries([workspace.id]);
        const person = workspace.person;
        const calls = await listCalls(person.id).catch(() => []);
        const timeline = workspace.timeline;
        const shown = timeline.slice(-input.messageLimit);
        const draft = workspace.draft;
        const draftStep = draft?.sequenceStepRunId
          ? workspace.stepRuns.find((row) => row.stepRun.id === draft.sequenceStepRunId)?.step ?? null
          : null;
        const activeRun = workspace.runs.find((row) => row.run.status === "active" || row.run.status === "paused") ?? null;
        const conversationNames = new Map(workspace.conversations.map((conversation) => [conversation.id, conversation.accountLabel]));
        const now = new Date();
        const shownMeetings = pickMeetings(workspace.meetings, now, 5);
        const recordingIds = shownMeetings.flatMap((meeting) => (meeting.recordingId ? [meeting.recordingId] : []));
        const [recordingRows, stageNames, ownerNames, whatsappGroup] = await Promise.all([
          recordingIds.length
            ? db.select({ id: callRecordings.id, summaryMarkdown: callRecordings.summaryMarkdown, actionItems: callRecordings.actionItems, aiNotes: callRecordings.aiNotes })
              .from(callRecordings).where(and(inOrg(callRecordings), inArray(callRecordings.id, recordingIds)))
            : Promise.resolve([]),
          stageNamesById([workspace.classification?.proposedSubcategoryId, workspace.classification?.appliedSubcategoryId]),
          ownerNamesById([workspace.ownerUserId]),
          whatsappGroupFact(workspace.id),
        ]);
        const recordingById = new Map(recordingRows.map((row) => [row.id, row]));
        // What the AI read the reply as, and — only when different — what was
        // applied (a person corrected it, or a rule kept the record's stage).
        const proposedStage = stageNames.get(workspace.classification?.proposedSubcategoryId ?? "") ?? null;
        const appliedStageId = workspace.classification?.appliedSubcategoryId ?? null;
        const appliedStage = appliedStageId && appliedStageId !== workspace.classification?.proposedSubcategoryId
          ? stageNames.get(appliedStageId) ?? null
          : null;
        return {
          recordId: workspace.id,
          contextVersion: workspace.contextVersion,
          url: recordUrl(baseUrl, workspace.id),
          workflowState: workspace.workflowState,
          followUps: followUpsFact(newestRun, workspace.stageQuiet),
          closeOutcome: workspace.closeOutcome ?? null,
          closedReason: workspace.closedReason ?? null,
          pipeline: { id: workspace.pipeline.id, name: workspace.pipeline.name, aiMovesStages: workspace.pipeline.aiMovesStages },
          ownerUserId: workspace.ownerUserId ?? null,
          ...(workspace.ownerUserId && ownerNames.get(workspace.ownerUserId) ? { ownerName: ownerNames.get(workspace.ownerUserId) } : {}),
          ...(workspace.followUp
            ? { followUpLater: { dueAt: iso(workspace.followUp.dueAt), note: truncate(workspace.followUp.note, 500), by: workspace.followUp.actorRef ?? null } }
            : {}),
          ...(shownMeetings.length ? { meetings: shownMeetings.map((meeting) => meetingView(meeting, recordingById, now)) } : {}),
          ...(workspace.bookingLinkSentCount > 0
            ? { bookingLink: { sentCount: workspace.bookingLinkSentCount, firstSentAt: iso(workspace.bookingLinkFirstSentAt) } }
            : {}),
          ...(workspace.referrals.length
            ? {
                referrals: sortReferrals(workspace.referrals).map((referral) => compact({
                  id: referral.id,
                  status: referral.status,
                  name: referral.name,
                  email: referral.email,
                  phone: referral.phone,
                  linkedinUrl: referral.linkedinUrl,
                  role: referral.role,
                  companyName: referral.companyName,
                  quote: truncate(referral.context, 300),
                  anonymous: referral.anonymous || undefined,
                  missing: referral.status === "pending" ? referralMissing(referral) : undefined,
                })),
              }
            : {}),
          ...(whatsappGroup ? { whatsappGroup } : {}),
          openTasks: workspace.tasks.map((task) => ({ id: task.id, title: task.title, dueAt: task.dueAt, assigneeUserId: task.assigneeUserId, notes: truncate(task.notes, 500) })),
          stage: {
            categoryKey: workspace.categoryKey,
            subcategoryId: workspace.subcategoryId,
            label: stageLabel(workspace.categoryKey, workspace.subcategory),
            enteredAt: workspace.stageEnteredAt,
            daysInStage: daysInStage(workspace.stageEnteredAt),
            stuckAfterDays: workspace.staleAfterDays,
          },
          dealFields: workspace.fields.map((field) => dealFieldView(field, workspace.custom[field.key])),
          activeChannel: workspace.activeChannel,
          nextActionAt: iso(workspace.nextActionAt),
          lastInboundAt: iso(workspace.lastInboundAt),
          lastOutboundAt: iso(workspace.lastOutboundAt),
          doNotContact: workspace.dnc,
          person: {
            id: person.id,
            name: personName(person),
            email: person.email ?? null,
            phone: person.phone ?? null,
            title: person.title ?? null,
            linkedinUrl: person.linkedinUrl ?? null,
            customFields: person.custom ?? {},
          },
          company: workspace.company
            ? {
                id: workspace.company.id,
                name: workspace.company.name ?? null,
                domain: workspace.company.domain,
                linkedinUrl: workspace.company.linkedinUrl ?? null,
                customFields: (workspace.company as { custom?: Record<string, unknown> }).custom ?? {},
              }
            : null,
          classification: workspace.classification
            ? {
                id: workspace.classification.id,
                status: workspace.classification.status,
                category: workspace.classification.category,
                ...(proposedStage ? { proposed: proposedStage } : {}),
                ...(workspace.classification.proposedSubcategoryId ? { proposedSubcategoryId: workspace.classification.proposedSubcategoryId } : {}),
                ...(appliedStage ? { applied: appliedStage, appliedSubcategoryId: appliedStageId } : {}),
                ...(workspace.classification.suggestedNextActionAt ? { suggestedNextActionAt: iso(workspace.classification.suggestedNextActionAt) } : {}),
                reasoning: truncate(workspace.classification.reason, 2000),
                needsConfirmation: workspace.aiChanged,
              }
            : null,
          draft: draft
            ? {
                id: draft.id,
                revision: draft.revision,
                status: draft.status,
                channel: draft.channel,
                conversationId: draft.conversationId,
                sendsFrom: conversationNames.get(draft.conversationId) ?? null,
                // Who it goes to: the person, or a new contact the thread handed us to with the person copied.
                ...(draft.channel === "email"
                  ? (({ to, cc, redirected }) => ({ to, cc, ...(redirected ? { redirectedToNewContact: true } : {}) }))(draftRecipientView(draft, person.email ?? null))
                  : {}),
                ...(draft.meetingAction
                  ? { meetingAction: { ...draft.meetingAction, summary: `Sending this ${describeMeetingAction(draft.meetingAction).replace(/^./, (c) => c.toLowerCase())}` } }
                  : {}),
                step: draftStep ? { name: draftStep.name, type: draftStep.stepType, position: draftStep.position } : null,
                subject: draft.subject ?? null,
                body: draftBody(draft),
                editedByHuman: draft.editedBodyText != null,
                autoSendAt: iso(draft.autoSendAt),
                error: draft.error ?? null,
                nextSteps: draftNextSteps(draft.status),
              }
            : null,
          sequence: activeRun
            ? {
                name: activeRun.sequence.name,
                status: activeRun.run.status,
                currentStepPosition: activeRun.run.currentStepPosition,
              }
            : null,
          conversations: workspace.conversations.map((conversation) => ({
            id: conversation.id,
            channel: conversation.channel,
            account: conversation.accountLabel,
            messageCount: conversation.messages.length,
          })),
          messages: {
            total: timeline.length,
            omittedOlder: timeline.length - shown.length,
            items: shown.map((message) => ({
              at: iso(message.sentAt ?? message.createdAt),
              direction: message.direction,
              channel: message.channel,
              from: message.direction === "inbound" ? personName(person) : "us",
              label: message.label ?? null,
              subject: message.subject ?? null,
              text: truncate(message.bodyText ?? message.body ?? "", input.maxMessageChars),
            })),
          },
          calls: calls.slice(0, 10).map((call) => ({
            id: call.id,
            at: call.startedAt ?? call.createdAt,
            status: call.status,
            durationSeconds: call.durationMs ? Math.round(call.durationMs / 1000) : null,
            disposition: call.disposition ?? null,
            agentOutcome: call.agentOutcome ?? null,
            transcript: call.transcriptStatus,
          })),
          ...(input.includeActivity
            ? {
                activity: workspace.events.slice(0, 15).map((event) => ({
                  at: iso(event.createdAt),
                  type: event.eventType,
                  actor: event.actorRef ?? event.actorType,
                })),
              }
            : {}),
        };
      }),
  );

  tools["crm_get_call"] = server.registerTool(
    "crm_get_call",
    {
      title: "Get call transcript",
      description:
        "The transcript and summary of one WhatsApp call with a lead (ids from crm_get_record's `calls`). Use it when the next message should follow up on what was said on a call.",
      inputSchema: z.object({
        callId: uuid("callId"),
        maxUtterances: z.number().int().min(1).max(500).default(200),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        const call = await getCall(input.callId);
        const utterances = call.transcript?.utterances ?? [];
        return {
          id: call.id,
          personId: call.personId,
          at: call.startedAt ?? call.createdAt,
          status: call.status,
          durationSeconds: call.durationMs ? Math.round(call.durationMs / 1000) : null,
          mode: call.mode ?? "rep",
          agentOutcome: call.agentOutcome ?? null,
          summary: call.transcript?.summary ?? null,
          language: call.transcript?.language ?? null,
          transcriptStatus: call.transcriptStatus,
          utterances: utterances.slice(0, input.maxUtterances).map((utterance) => ({
            at: utterance.startSeconds,
            speaker: utterance.speaker === "rep" ? "us" : "lead",
            text: utterance.text,
          })),
          omittedUtterances: Math.max(0, utterances.length - input.maxUtterances),
        };
      }),
  );

  tools["crm_list_stages"] = server.registerTool(
    "crm_list_stages",
    {
      title: "List pipelines and stages",
      description: [
        "The organization's pipelines (in order; the default one is where replies land) and each one's stages: four categories (customer, interested, not_interested, other), each with its sub-stages (`subcategoryId`), the sequence each sub-stage runs and, when reaching it moves the record into another pipeline, `handsOffTo`.",
        "Give `recordId` for the stages of that record's pipeline, or `pipelineId` for one pipeline; neither lists every pipeline. Use the ids with crm_move_stage (a stage of another pipeline moves the record there) and crm_review_classification.",
        "`aiMovesStages: false` marks a human-run pipeline: the AI drafts replies there but never changes the stage.",
      ].join("\n"),
      inputSchema: z.object({
        pipelineId: uuid("pipelineId").optional().describe("Only this pipeline."),
        recordId: uuid("recordId").optional().describe("Only the pipeline this record is in."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        if (input.pipelineId && input.recordId) throw new CrmToolError("Give `pipelineId` or `recordId`, not both.");
        let onlyPipelineId = input.pipelineId ?? null;
        if (input.recordId) {
          const [record] = await db.select({ pipelineId: crmRecords.pipelineId }).from(crmRecords)
            .where(and(inOrg(crmRecords), eq(crmRecords.id, input.recordId))).limit(1);
          if (!record) throw new CrmToolError(`CRM record ${input.recordId} was not found. Check the id — it must come from crm_list_records.`);
          onlyPipelineId = record.pipelineId;
        }
        const pipelines = (await listPipelines()).filter((pipeline) => (onlyPipelineId ? pipeline.id === onlyPipelineId : pipeline.active));
        if (onlyPipelineId && !pipelines.length) throw new CrmToolError(`CRM pipeline ${onlyPipelineId} was not found.`);
        const configurations = await Promise.all(pipelines.map((pipeline) => listCategoryConfiguration(pipeline.id)));
        const stageNames = new Map(configurations.flatMap((configuration, index) => configuration.categories.flatMap((category) =>
          category.subcategories.map((subcategory) => [subcategory.id, { pipeline: pipelines[index]!.name, name: subcategory.name }] as const))));
        return {
          pipelines: pipelines.map((pipeline, index) => ({
            id: pipeline.id,
            name: pipeline.name,
            isDefault: pipeline.isDefault,
            active: pipeline.active,
            aiMovesStages: pipeline.aiMovesStages,
            defaultOwnerUserId: pipeline.defaultOwnerUserId,
            categories: configurations[index]!.categories.map((category) => ({
              key: category.key,
              name: category.label,
              subcategories: category.subcategories
                .filter((subcategory) => subcategory.active)
                .map((subcategory) => ({
                  id: subcategory.id,
                  name: subcategory.name,
                  hasSequence: Boolean(subcategory.sequenceId),
                  openRecords: subcategory.activeRecordCount,
                  handsOffTo: subcategory.handoffSubcategoryId
                    ? { subcategoryId: subcategory.handoffSubcategoryId, ...(stageNames.get(subcategory.handoffSubcategoryId) ?? {}) }
                    : null,
                })),
            })),
          })),
        };
      }),
  );

  tools["crm_get_writing_guide"] = server.registerTool(
    "crm_get_writing_guide",
    {
      title: "Get writing guide",
      description: [
        "How this team writes to leads. Read it before you write or rewrite a message (crm_write_draft, crm_update_draft, or a draft in the chat) so it sounds like the team and states only what is true.",
        "Returns AgentSDR's reply rules (`rules`), the team's own drafting instructions (`teamInstructions`: tone, style, positioning, what to offer or avoid) and the Knowledge base: documents marked \"always include\" in full, the rest as an index (read them with crm_get_knowledge).",
        "Pass `recordId` to also get what applies to that lead: who the message goes out as (`sendsAs`), the current time in the team's time zone (`now`), the sequence step the message is for (its instructions, step N of M) and, in full, the Knowledge that step draws on — the same picture AgentSDR's own AI drafts from.",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId").optional().describe("The lead's record (from crm_list_records), to include what applies to this message."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        const workspace = input.recordId ? await getCrmRecordWorkspace(input.recordId) : null;
        const [rules, settings, documents] = await Promise.all([
          getPrompt("mcp/writing-rules"),
          getCrmAiInstructions(workspace?.pipelineId),
          listKnowledgeDocuments({}),
        ]);

        let forThisLead: Record<string, unknown> | null = null;
        let included: { id: string; title: string; kind: string; content: string }[];
        if (workspace) {
          const conversationId = replyConversationId(workspace);
          const conversation = workspace.conversations.find((row) => row.id === conversationId) ?? null;
          const [writing, sender, now] = await Promise.all([
            currentWritingStep(workspace),
            conversation ? loadDraftSender(db, { channel: conversation.channel, accountRef: conversation.accountRef }) : null,
            loadDraftNow(),
          ]);
          const step = writing?.step ?? null;
          // The drafter's own retrieval for this step: always-include, the step's tags, and a search on its brief.
          const knowledge = await retrieveKnowledge(db, step
            ? { query: [step.name, step.aiInstructions, step.bodyTemplate].filter(Boolean).join(" "), knowledgeTags: step.knowledgeTags }
            : { query: FALLBACK_STEP_INSTRUCTIONS, knowledgeTags: [] });
          included = knowledge.entries.map((entry) => ({ id: entry.documentId, title: entry.title, kind: entry.kind, content: entry.excerpt }));
          forThisLead = {
            recordId: workspace.id,
            channel: conversation?.channel ?? workspace.activeChannel,
            sendsAs: sender,
            now,
            sequenceStep: step
              ? {
                  sequence: writing?.sequenceName ?? null,
                  name: step.name,
                  type: step.stepType,
                  position: step.position,
                  totalSteps: writing?.totalSteps ?? null,
                  instructions: step.aiInstructions,
                  subjectTemplate: step.subjectTemplate ?? null,
                  bodyTemplate: step.bodyTemplate ?? null,
                }
              : null,
            ...(step ? {} : { instructions: FALLBACK_STEP_INSTRUCTIONS }),
          };
        } else {
          included = documents
            .filter((document) => document.alwaysInclude && document.latest?.content)
            .map((document) => ({ id: document.id, title: document.title, kind: document.kind, content: document.latest!.content }));
        }
        const includedIds = new Set(included.map((document) => document.id));
        return {
          rules: rules.text,
          teamInstructions: formatAiInstructions(settings.draftInstructions),
          ...(forThisLead ? { forThisLead } : {}),
          knowledge: included.map((document) => ({ ...document, content: truncate(document.content, MAX_KNOWLEDGE_CHARS) })),
          otherKnowledge: documents
            .filter((document) => !includedIds.has(document.id))
            .map((document) => ({ id: document.id, title: document.title, kind: document.kind })),
        };
      }),
  );

  tools["crm_get_knowledge"] = server.registerTool(
    "crm_get_knowledge",
    {
      title: "Get Knowledge",
      description: [
        "The team's Knowledge base: what AgentSDR's AI knows about the company (product, pricing, FAQs, case studies, objection handling, scheduling, …).",
        "Without `documentIds` it returns an index (id, title, kind, tags, size, a preview), narrowed by `search` or `kind`. With `documentIds` it returns those documents in full.",
        "Use it to ground a reply in facts — never state a product detail, price or claim that is not in Knowledge, the conversation or what the user told you. crm_get_writing_guide already includes the documents that apply to a given lead.",
      ].join("\n"),
      inputSchema: z.object({
        documentIds: z.array(uuid("documentIds[]")).min(1).max(20).optional().describe("Read these documents in full (ids from the index)."),
        search: z.string().trim().min(1).max(200).optional().describe("Index only: documents whose title, tags or text contain every word."),
        kind: z.enum(KNOWLEDGE_KINDS).optional().describe("Index only: one kind of document."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        if (input.documentIds) {
          const documents = await Promise.all([...new Set(input.documentIds)].map((id) => getKnowledgeDocument(id)));
          return {
            documents: documents.map((document) => {
              const latest = document.versions.find((version) => version.version === document.latestVersion);
              return {
                id: document.id,
                title: document.title,
                kind: document.kind,
                tags: document.tags,
                alwaysInclude: document.alwaysInclude,
                active: document.active,
                updatedAt: iso(document.updatedAt),
                content: truncate(latest?.content ?? "", MAX_KNOWLEDGE_CHARS),
              };
            }),
          };
        }
        const words = input.search?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
        const documents = (await listKnowledgeDocuments({ kind: input.kind })).filter((document) => {
          if (!words.length) return true;
          const haystack = [document.title, document.tags.join(" "), document.latest?.content ?? ""].join(" ").toLowerCase();
          return words.every((word) => haystack.includes(word));
        });
        return {
          total: documents.length,
          documents: documents.map(knowledgeIndexEntry),
          knowledgeUrl: `${baseUrl}/settings/knowledge`,
        };
      }),
  );

  tools["crm_update_draft"] = server.registerTool(
    "crm_update_draft",
    {
      title: "Edit draft",
      description:
        "Replace the text (and, for email, the subject) of an open draft without sending it. Plain text; line breaks are kept. Returns the new revision — pass it to crm_send_draft. Fails if the draft changed since `revision` (re-read with crm_get_record).",
      inputSchema: z.object({
        draftId: uuid("draftId"),
        revision: z.number().int().min(0).describe("The draft's current revision."),
        body: z.string().trim().min(1, "body must not be empty").max(100_000),
        subject: z.string().trim().max(998).optional().describe("Email only; omit to keep the current subject."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const draft = await updateDraft({
          draftId: input.draftId,
          revision: input.revision,
          subject: input.subject,
          bodyText: input.body,
          actorRef: caller.actorRef,
        });
        return { draftId: draft.id, revision: draft.revision, status: draft.status, subject: draft.subject, body: draftBody(draft) };
      }),
  );

  tools["crm_send_draft"] = server.registerTool(
    "crm_send_draft",
    {
      title: "Send draft",
      description: [
        "Send an open draft to the lead now, from the mailbox / LinkedIn account / WhatsApp number of its conversation. This really sends a message and cannot be undone.",
        "Unless the user has told you to send without asking, show them the final text and get a yes first.",
        "Optionally pass `body` (and `subject`) to send an edited version in one step. Sending starts the stage's follow-ups, like sending from the app. Do Not Contact and sending limits are enforced.",
        "Pass `close` (outcome + reason) only when the user chose \"Send and close\": the conversation is over (a last thank-you, a final no), so the lead is closed right after the message goes out and no follow-ups run. A new reply from them reopens it. Never on an interested lead.",
        "If the organization approves messages first, nothing is sent: the result has `awaitingApproval: true` and a reviewer decides in AgentSDR (crm_list_approvals shows where it stands). Tell the user that; do not retry.",
        "Retrying with the same draftId + revision never sends twice.",
      ].join("\n"),
      inputSchema: z.object({
        draftId: uuid("draftId"),
        revision: z.number().int().min(0).describe("The draft's current revision (from crm_get_record or crm_update_draft)."),
        body: z.string().trim().min(1).max(100_000).optional().describe("Send this text instead of the draft's current text."),
        subject: z.string().trim().max(998).optional().describe("Email only."),
        cc: z.array(z.string().email()).max(20).optional().describe("Email only."),
        bcc: z.array(z.string().email()).max(20).optional().describe("Email only."),
        close: z.object({
          outcome: z.enum(CRM_CLOSE_OUTCOMES).describe("lost, churned or discarded (not a lead)."),
          reason: z.string().trim().min(1).max(CRM_CLOSE_REASON_MAX_LENGTH).describe("Why, e.g. \"Not a fit\" or \"Left company, referred us\"."),
        }).optional().describe("Send and close: close the lead once the message is sent, so no follow-ups start."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (input, ctx) =>
      run(ctx, "crm:send", async (caller) => {
        if (input.close) {
          // The same rule as crm_close_record, checked before anything is sent.
          const [current] = await db.select({ categoryKey: crmRecords.categoryKey }).from(crmDrafts)
            .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
            .where(and(inOrg(crmRecords), eq(crmDrafts.id, input.draftId))).limit(1);
          if (current?.categoryKey === "interested") {
            throw new CrmToolError("This lead showed interest. Closing an interested lead needs a person — send without `close`, then loop it, set a follow-up date, or move its stage.");
          }
        }
        let revision = input.revision;
        if (input.body !== undefined || input.subject !== undefined) {
          const [current] = await db.select({ aiBodyText: crmDrafts.aiBodyText, editedBodyText: crmDrafts.editedBodyText })
            .from(crmDrafts).where(eq(crmDrafts.id, input.draftId)).limit(1);
          const edited = await updateDraft({
            draftId: input.draftId,
            revision,
            subject: input.subject,
            bodyText: input.body ?? draftBody(current ?? {}),
            actorRef: caller.actorRef,
          });
          revision = edited.revision;
        }
        try {
          const { attempt, approval } = await sendOrRequestApproval({
            draftId: input.draftId,
            revision,
            // Deterministic: a client retrying the same send replays the first attempt.
            idempotencyKey: `mcp:${input.draftId}:${revision}`,
            requestId: crypto.randomUUID(),
            actorRef: caller.actorRef,
            ccEmails: input.cc,
            bccEmails: input.bcc,
            sender: { kind: "assistant", userId: caller.userId, name: caller.actorRef },
            close: input.close ?? null,
          });
          if (approval) {
            return { sent: false, awaitingApproval: true, approvalId: approval.id, message: SENT_FOR_APPROVAL, draftId: input.draftId, revision };
          }
          const close = input.close
            ? await closeAfterSend({ draftId: input.draftId, attemptStatus: attempt.status, ...input.close, actorRef: caller.actorRef })
            : null;
          return {
            sent: attempt.status === "sent",
            attemptStatus: attempt.status,
            ...(close ? { closed: close.closed, closeError: close.error } : {}),
            error: attempt.error ?? null,
            draftId: input.draftId,
            revision,
          };
        } catch (error) {
          // A provider failure is recorded on the draft; report it rather than a generic error.
          const [draft] = await db.select({ status: crmDrafts.status, error: crmDrafts.error })
            .from(crmDrafts).where(eq(crmDrafts.id, input.draftId)).limit(1);
          if (draft && (draft.status === "failed" || draft.status === "delivery_uncertain")) {
            return {
              sent: false,
              draftStatus: draft.status,
              error: draft.error,
              nextSteps: draftNextSteps(draft.status),
            };
          }
          throw error;
        }
      }),
  );

  tools["crm_list_approvals"] = server.registerTool(
    "crm_list_approvals",
    {
      title: "List messages waiting for approval",
      description:
        "When the organization approves messages before they are sent: `waiting` lists what a reviewer still has to decide (who it goes to, the exact text, who asked), `decided` what was approved, rejected or sent back, by whom and why. Read only: approving is done by a person in AgentSDR → Approvals. For a message sent back, use the reviewer's `note` to improve the draft (crm_update_draft or crm_regenerate_draft), then crm_send_draft asks again.",
      inputSchema: z.object({
        view: z.enum(["waiting", "decided"]).default("waiting"),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        const [required, approvals] = await Promise.all([approvalRequired(), listApprovals({ view: input.view })]);
        return {
          approvalRequired: required,
          total: approvals.length,
          approvals: approvals.slice(0, input.limit).map(({ content, latestInbound: _inbound, canRewrite: _rewrite, ...item }) => ({
            ...item,
            note: truncate(item.note, APPROVAL_NOTE_MAX),
            message: {
              channel: content.channel, from: content.accountRef, to: content.toEmail ?? content.toPhone,
              cc: content.cc, bcc: content.bcc, subject: content.subject, body: truncate(content.bodyText, 4_000),
            },
          })),
        };
      }),
  );

  tools["crm_regenerate_draft"] = server.registerTool(
    "crm_regenerate_draft",
    {
      title: "Rewrite draft with AI",
      description:
        "Ask AgentSDR's AI to rewrite an open draft, optionally with feedback (\"shorter\", \"mention the case study\", \"propose Tuesday 3pm\"). Uses the organization's own sequence instructions and knowledge. Returns the new draft when ready; if it is still `generating`, read the record again shortly. For hand-written drafts, use crm_update_draft instead.",
      inputSchema: z.object({
        draftId: uuid("draftId"),
        feedback: z.string().trim().max(2000).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async () => {
        const draft = await regenerateDraft(input.draftId, {}, input.feedback ?? null);
        return {
          draftId: draft.id,
          revision: draft.revision,
          status: draft.status,
          subject: draft.subject,
          body: draftBody(draft),
          nextSteps: draftNextSteps(draft.status),
        };
      }),
  );

  tools["crm_write_draft"] = server.registerTool(
    "crm_write_draft",
    {
      title: "Write a new draft",
      description:
        "Create a draft for a record that has none (or after discarding one), with your own text. It is not sent — review it, then crm_send_draft. Goes on the conversation the latest reply came in on unless `conversationId` (from crm_get_record) says otherwise. Email drafts need a subject. Refused for Do Not Contact.",
      inputSchema: z.object({
        recordId: uuid("recordId"),
        body: z.string().trim().min(1, "body must not be empty").max(100_000),
        subject: z.string().trim().max(998).optional(),
        conversationId: uuid("conversationId").optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async () => {
        let conversationId = input.conversationId ?? null;
        if (!conversationId) {
          conversationId = replyConversationId(await getCrmRecordWorkspace(input.recordId));
          if (!conversationId) throw new CrmToolError("This record has no conversation to write in yet.");
        }
        const draft = await createManualDraft({
          recordId: input.recordId,
          conversationId,
          subject: input.subject ?? null,
          bodyText: input.body,
        });
        return { draftId: draft.id, revision: draft.revision, status: draft.status, channel: draft.channel, subject: draft.subject };
      }),
  );

  tools["crm_discard_draft"] = server.registerTool(
    "crm_discard_draft",
    {
      title: "Discard draft",
      description: "Throw away an open draft without sending it. The record stays in the queue until it is replied to, moved or closed.",
      inputSchema: z.object({ draftId: uuid("draftId") }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const draft = await discardDraft({ draftId: input.draftId, actorRef: caller.actorRef });
        return { draftId: draft.id, status: draft.status };
      }),
  );

  tools["crm_review_classification"] = server.registerTool(
    "crm_review_classification",
    {
      title: "Confirm or correct the AI's reading",
      description: [
        "For items in the `classification` group: the AI read the lead's latest reply and proposed a stage.",
        "`confirm` accepts it. `correct` says the AI misread the reply and sets the right stage (categoryKey + subcategoryId from crm_list_stages); a new reply draft is then written for that stage.",
        "To record that the deal moved on for another reason (a meeting happened), use crm_move_stage instead.",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId"),
        decision: z.enum(["confirm", "correct"]),
        expectedContextVersion: z.number().int().min(0).describe("contextVersion from crm_get_record."),
        categoryKey: z.enum(CATEGORY_KEYS).optional().describe("Required for `correct`."),
        subcategoryId: uuid("subcategoryId").nullable().optional().describe("For `correct`: the sub-stage, or null for none."),
        reason: z.string().trim().max(2000).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const workspace = await getCrmRecordWorkspace(input.recordId);
        const classification = workspace.classification;
        if (input.decision === "confirm") {
          if (!classification) throw new CrmToolError("This record has no AI classification to confirm.");
          if (workspace.contextVersion !== input.expectedContextVersion) {
            throw new CrmToolError("The record changed since you read it. Call crm_get_record again and review the latest reading.");
          }
          await acknowledgeClassification({ classificationId: classification.id, actorRef: caller.actorRef });
          return { recordId: input.recordId, confirmed: stageLabel(classification.category, workspace.subcategory) };
        }
        if (!input.categoryKey) throw new CrmToolError("`correct` needs categoryKey (and subcategoryId, from crm_list_stages).");
        const record = await applyHumanClassification({
          recordId: input.recordId,
          categoryKey: input.categoryKey,
          subcategoryId: input.subcategoryId ?? null,
          expectedContextVersion: input.expectedContextVersion,
          classificationId: classification?.id,
          reason: input.reason ?? null,
          actorRef: caller.actorRef,
        });
        return {
          recordId: input.recordId,
          stage: { categoryKey: input.categoryKey, subcategoryId: input.subcategoryId ?? null },
          contextVersion: (record as { record?: { contextVersion?: number } }).record?.contextVersion ?? null,
          note: "A new reply draft for this stage is being written; read the record again in a few seconds.",
        };
      }),
  );

  tools["crm_move_stage"] = server.registerTool(
    "crm_move_stage",
    {
      title: "Move to another stage",
      description: [
        "Move a record to another stage because something happened outside the thread (a meeting took place, a trial started, they signed). The AI's reading of the last reply stays as it was.",
        "`next`: `follow_up` (usual) treats the new stage's immediate reply as handled and schedules its follow-ups; `reply` drafts that stage's reply now.",
        "A `subcategoryId` of ANOTHER pipeline (crm_list_stages) moves the record into that pipeline: the same record with its history, the old pipeline's sequence stopped and drafts retired, the target stage's tasks created and its follow-ups started (`next` is then always follow_up; `categoryKey` is taken from the stage).",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId"),
        expectedContextVersion: z.number().int().min(0).describe("contextVersion from crm_get_record."),
        categoryKey: z.enum(CATEGORY_KEYS),
        subcategoryId: uuid("subcategoryId").nullable().describe("Sub-stage id from crm_list_stages, or null."),
        next: z.enum(["follow_up", "reply"]).default("follow_up"),
        note: z.string().trim().max(2000).optional().describe("What happened, for the timeline and for future drafts."),
        occurredAt: z.string().datetime({ offset: true }).optional().describe("When it happened (ISO 8601); defaults to now."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const [current] = await db.select({ pipelineId: crmRecords.pipelineId }).from(crmRecords)
          .where(and(inOrg(crmRecords), eq(crmRecords.id, input.recordId))).limit(1);
        if (!current) throw new CrmToolError(`CRM record ${input.recordId} was not found. Check the id — it must come from crm_list_records.`);
        const target = input.subcategoryId ? await getSubcategory(input.subcategoryId) : null;
        const pipelineMove = Boolean(target && target.pipelineId !== current.pipelineId);
        if (target && pipelineMove) {
          await moveRecordToPipeline({
            recordId: input.recordId,
            targetSubcategoryId: target.id,
            expectedContextVersion: input.expectedContextVersion,
            note: input.note ?? null,
            actorRef: caller.actorRef,
          });
        } else await moveRecordStage({
          recordId: input.recordId,
          categoryKey: input.categoryKey,
          subcategoryId: input.subcategoryId,
          expectedContextVersion: input.expectedContextVersion,
          next: input.next,
          note: input.note ?? null,
          occurredAt: input.occurredAt ? new Date(input.occurredAt) : null,
          actorRef: caller.actorRef,
        });
        const [record] = await db.select({ contextVersion: crmRecords.contextVersion, workflowState: crmRecords.workflowState, nextActionAt: crmRecords.nextActionAt, pipelineId: crmRecords.pipelineId })
          .from(crmRecords).where(and(inOrg(crmRecords), eq(crmRecords.id, input.recordId))).limit(1);
        return {
          recordId: input.recordId,
          moved: true,
          movedPipeline: pipelineMove,
          pipelineId: record?.pipelineId ?? null,
          contextVersion: record?.contextVersion ?? null,
          workflowState: record?.workflowState ?? null,
          nextActionAt: iso(record?.nextActionAt),
        };
      }),
  );

  tools["crm_snooze"] = server.registerTool(
    "crm_snooze",
    {
      title: "Snooze follow-up",
      description:
        "Push the record's next sequence step to a later time (the app's \"Snooze\"). Only for records with an active sequence. Give `until` (ISO 8601) or `days`.",
      inputSchema: z.object({
        recordId: uuid("recordId"),
        until: z.string().datetime({ offset: true }).optional(),
        days: z.number().min(0.01).max(365).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const until = input.until ? new Date(input.until) : input.days ? new Date(Date.now() + input.days * 86_400_000) : null;
        if (!until) throw new CrmToolError("Give `until` or `days`.");
        if (until.getTime() <= Date.now()) throw new CrmToolError("`until` must be in the future.");
        await snoozeSequence({ recordId: input.recordId, until, actorRef: caller.actorRef });
        return { recordId: input.recordId, snoozedUntil: until.toISOString() };
      }),
  );

  tools["crm_schedule_follow_up"] = server.registerTool(
    "crm_schedule_follow_up",
    {
      title: "Follow up on a date",
      description:
        "For a lead who asked to be contacted later (\"get back to me in 45 days\"). Sends nothing now, stops the record's automated follow-ups and discards its open drafts, takes it off the Action required queue, and returns it there on that date as a due follow-up, with a follow-up already drafted from your `note`. A new reply from them before then brings it back as usual. Unlike crm_snooze it works without an active sequence and drops the remaining steps. Give `until` (ISO 8601) or `days` (max 730). Not for closed records or Do Not Contact people.",
      inputSchema: z.object({
        recordId: uuid("recordId"),
        until: z.string().datetime({ offset: true }).optional(),
        days: z.number().min(0.01).max(MAX_FOLLOW_UP_DAYS).optional(),
        note: z.string().trim().min(FOLLOW_UP_NOTE_MIN).max(FOLLOW_UP_NOTE_MAX).describe("Required: why it is later and what to do on that day (e.g. \"Reconnect after their Q1 budget is set; send the pricing deck and ask for a call\"). It is shown to the team on the record and, when the day comes, the AI drafts the follow-up from it."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const at = input.until ? new Date(input.until) : input.days ? new Date(Date.now() + input.days * 86_400_000) : null;
        if (!at) throw new CrmToolError("Give `until` or `days`.");
        const problem = followUpDateError(at);
        if (problem) throw new CrmToolError(problem);
        await scheduleFollowUpOn({ recordId: input.recordId, at, note: input.note, actorRef: caller.actorRef });
        return { recordId: input.recordId, followUpAt: at.toISOString() };
      }),
  );

  tools["crm_close_record"] = server.registerTool(
    "crm_close_record",
    {
      title: "Close or reopen record",
      description: [
        "`close` takes a record off the queue, stops its sequence and cancels its open tasks — it reopens by itself if they write again. It records an `outcome`: `lost` (a real prospect who did not buy), `churned` (a customer who left) or `discarded` (not a lead at all; the default), and a `reason`.",
        `Suggested reasons — lost: ${CRM_CLOSE_REASONS.lost.join(", ")}; churned: ${CRM_CLOSE_REASONS.churned.join(", ")}; discarded: ${CRM_CLOSE_REASONS.discarded.join(", ")}. Free text is fine.`,
        "Prefer the Long-term loop or a follow-up date over closing; a closed lead reopens if they reply. A lead whose category is interested cannot be closed here: closing an interested lead needs a person.",
        "`reopen` puts a closed record back. To stop ALL contact with the person on every channel, use crm_set_do_not_contact.",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId"),
        action: z.enum(["close", "reopen"]),
        outcome: z.enum(CRM_CLOSE_OUTCOMES).default("discarded").describe("For `close`: lost, churned or discarded."),
        reason: z.string().trim().max(CRM_CLOSE_REASON_MAX_LENGTH).optional().describe("Why, for `close`."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        if (input.action === "close") {
          const [current] = await db.select({ categoryKey: crmRecords.categoryKey }).from(crmRecords).where(and(inOrg(crmRecords), eq(crmRecords.id, input.recordId))).limit(1);
          if (current?.categoryKey === "interested") {
            throw new CrmToolError("This lead showed interest. Closing an interested lead needs a person — loop it, set a follow-up date, or move its stage instead.");
          }
        }
        const record =
          input.action === "close"
            ? await closeCrmRecord({ recordId: input.recordId, outcome: input.outcome, reason: input.reason || "Closed via AI assistant", actorRef: caller.actorRef })
            : await reopenCrmRecord({ recordId: input.recordId, actorRef: caller.actorRef });
        return {
          recordId: input.recordId,
          workflowState: record.workflowState,
          ...(input.action === "close" ? { closeOutcome: record.closeOutcome ?? null, closedReason: record.closedReason ?? null } : {}),
        };
      }),
  );

  tools["crm_set_do_not_contact"] = server.registerTool(
    "crm_set_do_not_contact",
    {
      title: "Do Not Contact",
      description:
        "Mark a person Do Not Contact (they asked to stop, or must not be messaged): every campaign, sequence and draft on every channel stops, and nothing can be sent to them until it is cleared. `enabled: false` clears it. Use the person id from crm_get_record.",
      inputSchema: z.object({
        personId: uuid("personId"),
        enabled: z.boolean(),
        reason: z.string().trim().min(1).max(2000).default("Set via AI assistant"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const actor = { personId: input.personId, reason: input.reason, source: "human" as const, actorType: "authenticated_operator" as const, actorRef: caller.actorRef };
        const policy = input.enabled ? await setPersonDoNotContact(actor) : await clearPersonDoNotContact(actor);
        return { personId: input.personId, doNotContact: policy.doNotContact };
      }),
  );
  tools["crm_list_tasks"] = server.registerTool(
    "crm_list_tasks",
    {
      title: "List tasks",
      description: [
        "Tasks are the team's next steps on a record: created when a record enters a stage that defines them, or added by hand (crm_add_task).",
        "With `recordId`: every task of that record (open first by due time, then done and cancelled). Without: open tasks across the organization, the next due first — narrow with `owner` (`me`, `unassigned` or a user id) and `dueOnly` (only those past due).",
        SERVER_URL_NOTE,
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId").optional(),
        owner: z.string().trim().min(1).optional().describe("Without recordId: `me` (OAuth only), `unassigned` or a member's user id."),
        dueOnly: z.boolean().default(false).describe("Without recordId: only tasks already past due."),
        limit: z.number().int().min(1).max(100).default(30),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async (caller) => {
        if (input.recordId) {
          const tasks = await listTasksForRecord(input.recordId);
          return {
            recordId: input.recordId,
            url: recordUrl(baseUrl, input.recordId),
            tasks: tasks.slice(0, input.limit).map((task) => ({ ...task, notes: truncate(task.notes, 1000) })),
            omitted: Math.max(0, tasks.length - input.limit),
          };
        }
        const tasks = await listOpenTasks({
          owner: ownerCondition(input.owner, caller),
          dueBefore: input.dueOnly ? new Date() : undefined,
          limit: input.limit,
        });
        return {
          tasks: tasks.map(({ person, ...task }) => ({
            ...task,
            notes: truncate(task.notes, 300),
            person: { id: person.id, name: personName(person), email: person.email ?? null },
            url: recordUrl(baseUrl, task.crmRecordId),
          })),
        };
      }),
  );

  tools["crm_add_task"] = server.registerTool(
    "crm_add_task",
    {
      title: "Add a task",
      description:
        "Add a next step to a record (\"call them Thursday\", \"send the contract\"): it reaches the Action required queue as \"Task due\" when its time comes. Assigned to the record's owner unless `assigneeUserId` is given. Give `dueAt` (ISO 8601) or `dueInDays`.",
      inputSchema: z.object({
        recordId: uuid("recordId"),
        title: z.string().trim().min(1).max(TASK_TITLE_MAX),
        dueAt: z.string().datetime({ offset: true }).optional(),
        dueInDays: z.number().min(0).max(730).optional(),
        notes: z.string().trim().max(TASK_NOTES_MAX).optional(),
        assigneeUserId: uuid("assigneeUserId").nullable().optional().describe("A member's user id, or null for nobody; omitted = the record's owner."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const dueAt = input.dueAt ? new Date(input.dueAt) : input.dueInDays !== undefined ? new Date(Date.now() + input.dueInDays * 86_400_000) : null;
        if (!dueAt) throw new CrmToolError("Give `dueAt` or `dueInDays`.");
        const task = await createRecordTask(input.recordId, {
          title: input.title,
          dueAt,
          notes: input.notes?.trim() || null,
          ...(input.assigneeUserId !== undefined ? { assigneeUserId: input.assigneeUserId } : {}),
        }, { actorRef: caller.actorRef });
        return { task, url: recordUrl(baseUrl, input.recordId) };
      }),
  );

  tools["crm_complete_task"] = server.registerTool(
    "crm_complete_task",
    {
      title: "Complete or reopen a task",
      description: "Mark a task done (ids from crm_list_tasks or crm_get_record's `openTasks`), or `reopen: true` to put it back. Optionally move its due time with `dueAt` when reopening.",
      inputSchema: z.object({
        taskId: uuid("taskId"),
        reopen: z.boolean().default(false),
        dueAt: z.string().datetime({ offset: true }).optional().describe("With reopen: the new due time."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        if (input.dueAt && !input.reopen) throw new CrmToolError("`dueAt` only applies with `reopen: true`.");
        const task = await updateRecordTask(input.taskId, {
          status: input.reopen ? "open" : "done",
          ...(input.dueAt ? { dueAt: new Date(input.dueAt) } : {}),
        }, { actorRef: caller.actorRef });
        return { task };
      }),
  );

  tools["crm_update_fields"] = server.registerTool(
    "crm_update_fields",
    {
      title: "Update deal fields",
      description: [
        "Set or clear a record's deal fields (Store URL, Plan, Monthly value, Trial ends, …): keys and types come from crm_get_record's `dealFields`.",
        "Values by type: text / long_text / url as text (a link without https:// gets it); number and money as numbers (money in the field's currency, e.g. 5000 for ₹5,000); date as YYYY-MM-DD; select as one of the field's `options`. null clears a value.",
        "Only the fields of the record's pipeline can be set. Returns the record's values after the change.",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId"),
        values: z.record(z.string().regex(/^x_[a-z0-9_]{1,60}$/, "a field key from crm_get_record's dealFields"), z.union([z.string(), z.number(), z.null()]))
          .refine((value) => Object.keys(value).length > 0, "Name at least one field.")
          .describe("Field key → new value (null clears)."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const result = await setRecordFieldValues(input.recordId, input.values, { actorRef: caller.actorRef });
        return { recordId: result.recordId, values: result.custom, url: recordUrl(baseUrl, input.recordId) };
      }),
  );

  return tools;
}
