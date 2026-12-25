import "server-only";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { db } from "@/lib/db";
import { listOrgMembers } from "@/lib/auth/members";
import { addWhatsappGroupMembers, createRecordWhatsappGroup, loadRecordWhatsappGroup, skipRecordWhatsappGroup } from "@/lib/calls/groups.server";
import { answerMeeting, getMeetingAnswerContext } from "@/lib/crm/meetingAnswer";
import { MEETING_ANSWER_DEFINITIONS, MEETING_ANSWERS, parseMeetingAnswerRequest } from "@/lib/crm/meetingAnswerRules";
import { setRecordOwner } from "@/lib/crm/operations";
import { requireReviewerWhileApprovalOn } from "@/lib/crm/approvals.server";
import { createManualReferral, dismissReferral, listRecordReferrals, listReferralTargets, startReferral, updateReferral } from "@/lib/crm/referrals";
import { crmDrafts, crmMeetings, crmRecords, crmSendAttempts } from "@/lib/crm/schema";
import { reconcileDeliveryUncertain } from "@/lib/crm/send";
import { pauseSequence, resumeSequence, skipCurrentSequenceStep } from "@/lib/crm/sequences";
import { inOrg } from "@/lib/tenancy/scope";
import type { ApiScope } from "@/lib/publicApi/scopes";
import { iso, recordUrl } from "../format";
import { appBaseUrl } from "../oauth";
import { definedFields, REFERRAL_CHANNEL_KEYS, resolveOwnerInput, resolveReferralCampaigns } from "./crmActionsRules";
import { CrmToolError, run, uuid } from "./runtime";

/**
 * Tools for the Action required groups that had no MCP action: the meeting
 * answer, referrals, the customer WhatsApp group, record owner, uncertain
 * deliveries and the sequence controls. Each calls the same lib function the
 * app's route calls (src/app/api/crm/**), as the caller's `actorRef`.
 */

/** The scope each tool needs. */
export const CRM_ACTION_TOOL_SCOPES = {
  crm_get_meeting_answer_options: "crm:read",
  crm_answer_meeting: "crm:write",
  crm_list_referrals: "crm:read",
  crm_update_referral: "crm:write",
  crm_start_referral: "crm:send",
  crm_whatsapp_group: "crm:send",
  crm_list_members: "crm:read",
  crm_set_owner: "crm:write",
  crm_reconcile_send: "crm:write",
  crm_sequence: "crm:write",
} as const satisfies Record<string, ApiScope>;

/** Registers the action tools the caller's scopes allow; the rest are not listed at all. */
export function registerCrmActionTools(server: McpServer, granted: readonly ApiScope[]) {
  const registered = registerAllCrmActionTools(server);
  for (const [name, tool] of Object.entries(registered)) {
    if (!granted.includes(CRM_ACTION_TOOL_SCOPES[name as keyof typeof CRM_ACTION_TOOL_SCOPES])) tool.remove();
  }
}

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const SEND = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } as const;

const personField = z.string().trim().max(300);

function registerAllCrmActionTools(server: McpServer) {
  const baseUrl = appBaseUrl();
  const withUrl = (recordId: string) => ({ recordId, url: recordUrl(baseUrl, recordId) });
  const tools: Record<string, { remove: () => void }> = {};

  // ---------------------------------------------------------------- meetings

  tools["crm_get_meeting_answer_options"] = server.registerTool(
    "crm_get_meeting_answer_options",
    {
      title: "What can be answered for a finished meeting",
      description: [
        "Read the \"What happened in the meeting?\" form for a record (queue group meeting_outcome): the meetings that ended with no answer, the answers offered for this lead (\"Moved to the next step\" only when its pipeline has a next stage, named here), what each does, and the prefill from the recorded call (suggested answer, notes, next steps).",
        "Without `meetingId`, lists the record's finished unanswered meetings; when there is exactly one, its form comes with the list.",
        "The prefill is a SUGGESTION from the recording or AI notes, never the answer. Nothing about a finished meeting is assumed: show the user what the suggestion says and ask what actually happened, then call crm_answer_meeting with what they tell you.",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId").describe("The record (from crm_list_records)."),
        meetingId: uuid("meetingId").optional().describe("A meeting id from this tool's list; omit to list the unanswered ones."),
      }),
      annotations: READ,
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        const pending = await db
          .select({ id: crmMeetings.id, startAt: crmMeetings.startAt, endAt: crmMeetings.endAt })
          .from(crmMeetings)
          .where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, input.recordId), eq(crmMeetings.status, "booked"), isNull(crmMeetings.outcome), sql`${crmMeetings.endAt} <= now()`))
          .orderBy(desc(crmMeetings.startAt))
          .limit(10);
        const meetingId = input.meetingId ?? (pending.length === 1 ? pending[0]!.id : null);
        const base = {
          ...withUrl(input.recordId),
          unansweredMeetings: pending.map((meeting) => ({ meetingId: meeting.id, startAt: iso(meeting.startAt), endAt: iso(meeting.endAt) })),
        };
        if (!meetingId) {
          return {
            ...base,
            note: pending.length ? "More than one meeting is waiting; call again with the meetingId the user means." : "No finished meeting is waiting for an answer on this record.",
          };
        }
        const form = await getMeetingAnswerContext(input.recordId, meetingId);
        const answers = MEETING_ANSWERS.filter((answer) => answer !== "next_step" || form.nextStep).map((answer) => {
          const definition = MEETING_ANSWER_DEFINITIONS[answer];
          return {
            answer,
            label: definition.label,
            effect: definition.hint,
            ...(answer === "next_step" && form.nextStep ? { movesTo: `${form.nextStep.pipelineName} → ${form.nextStep.stageName}` } : {}),
            ...(definition.closes ? { requires: "closeReason" } : {}),
            ...(definition.needsFollowUpDate ? { requires: "followUpAt" } : {}),
          };
        });
        return {
          ...base,
          meeting: form.meeting,
          answered: form.meeting.answered,
          answers,
          recording: form.recording,
          suggestionFromRecording: form.prefill,
          reminder: "The suggestion is not the answer. Ask the user what happened before crm_answer_meeting.",
        };
      }),
  );

  tools["crm_answer_meeting"] = server.registerTool(
    "crm_answer_meeting",
    {
      title: "Answer: what happened in the meeting",
      description: [
        "Record what happened in a finished meeting (queue group meeting_outcome). This moves or closes the lead and adds tasks, so it must be what the USER says happened.",
        "Never answer from the recording, the AI notes or a guess: nothing about a finished meeting is assumed, only a person answers. Show the user the suggestion from crm_get_meeting_answer_options, ask, and use their answer.",
        "`answer`: next_step (the lead moves to the next stage of its pipeline; only when offered), no_show, rescheduled, not_interested (needs `closeReason`; closes the lead as lost), not_now (needs `followUpAt`; back to Pre-demo with a follow-up), undecided, will_install, app_installed. Optional `notes` and up to 8 `tasks` (the user's next steps, each with a due date). A meeting can be answered once.",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId"),
        meetingId: uuid("meetingId").describe("From crm_get_meeting_answer_options."),
        answer: z.enum(MEETING_ANSWERS).describe("What the user says happened."),
        notes: z.string().max(4000).optional().describe("What was said or agreed, in the user's words (max 4000 chars)."),
        tasks: z
          .array(z.object({ title: z.string().min(1).max(200), dueAt: z.string().describe("ISO date or timestamp the step is due.") }))
          .max(8)
          .optional()
          .describe("Next steps for the team."),
        followUpAt: z.string().optional().describe("ISO date to follow up; required for not_now."),
        closeReason: z.string().max(500).optional().describe("Why they are not interested; required for not_interested."),
      }),
      annotations: WRITE,
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const parsed = parseMeetingAnswerRequest(
          definedFields({ meetingId: input.meetingId, answer: input.answer, notes: input.notes, tasks: input.tasks, followUpAt: input.followUpAt, closeReason: input.closeReason }),
        );
        if (!parsed.ok) throw new CrmToolError(parsed.error);
        const result = await answerMeeting({ recordId: input.recordId, request: parsed.value, actorName: caller.actorRef });
        return { ...withUrl(input.recordId), ...result };
      }),
  );

  // --------------------------------------------------------------- referrals

  tools["crm_list_referrals"] = server.registerTool(
    "crm_list_referrals",
    {
      title: "List a record's referrals and the campaigns they can join",
      description: [
        "Read the people a lead pointed us to (queue group referral): each referral's id, status (pending / started / dismissed), what we know (name, email, phone, LinkedIn, role, company), the sentence that names them, and for a pending one which channels are possible and which email options (same mailbox, same thread, Cc/Bcc the referrer) are available.",
        "Also returns the campaigns each channel can enroll them in, with the `suggested` (Referral) one. Use crm_update_referral to fix or dismiss, crm_start_referral to start outreach.",
      ].join("\n"),
      inputSchema: z.object({ recordId: uuid("recordId").describe("The referrer's record.") }),
      annotations: READ,
    },
    async (input, ctx) =>
      run(ctx, "crm:read", async () => {
        const [referrals, campaigns] = await Promise.all([listRecordReferrals(input.recordId), listReferralTargets()]);
        return {
          ...withUrl(input.recordId),
          referrals: referrals.map((referral) => ({
            referralId: referral.id,
            status: referral.status,
            source: referral.source,
            name: referral.name,
            email: referral.email,
            phone: referral.phone,
            linkedinUrl: referral.linkedinUrl,
            role: referral.role,
            companyName: referral.companyName,
            context: referral.context,
            anonymous: referral.anonymous,
            possibleChannels: REFERRAL_CHANNEL_KEYS.filter((channel) =>
              channel === "email" ? referral.email : channel === "linkedin" ? referral.linkedinUrl : referral.phone,
            ),
            ...(referral.status === "pending" ? { emailOptions: referral.emailOptions ?? null } : { channels: referral.channels, decidedBy: referral.decidedBy }),
          })),
          campaigns,
        };
      }),
  );

  tools["crm_update_referral"] = server.registerTool(
    "crm_update_referral",
    {
      title: "Dismiss, edit or add a referral",
      description: [
        "`action: dismiss` — the person named is not worth contacting (needs `referralId`; fine to repeat; refused once started).",
        "`action: edit` — fill in or correct a PENDING referral (`referralId` plus any of name, email, phone, linkedinUrl, role, companyName, anonymous; null clears a field). A name-only referral must be edited to carry an email, phone or LinkedIn profile before outreach can start.",
        "`action: add` — record a referral the AI missed (`recordId` of the referrer plus at least a name, email, phone or LinkedIn profile). Only use details the user gave or that are in the thread.",
        "This never contacts anyone; starting outreach is crm_start_referral.",
      ].join("\n"),
      inputSchema: z.object({
        action: z.enum(["dismiss", "edit", "add"]),
        referralId: uuid("referralId").optional().describe("dismiss and edit: from crm_list_referrals."),
        recordId: uuid("recordId").optional().describe("add: the referrer's record."),
        name: personField.nullable().optional(),
        email: personField.nullable().optional(),
        phone: personField.nullable().optional().describe("With country code, e.g. +919876543210."),
        linkedinUrl: personField.nullable().optional(),
        role: personField.nullable().optional(),
        companyName: personField.nullable().optional(),
        anonymous: z.boolean().optional().describe("The referrer asked not to be named to them."),
      }),
      annotations: WRITE,
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const fields = definedFields({
          name: input.name,
          email: input.email,
          phone: input.phone,
          linkedinUrl: input.linkedinUrl,
          role: input.role,
          companyName: input.companyName,
          anonymous: input.anonymous,
        });
        if (input.action === "add") {
          if (!input.recordId) throw new CrmToolError("`add` needs the referrer's recordId.");
          const referral = await createManualReferral(input.recordId, fields, caller.actorRef);
          return { action: "add", referralId: referral.id, status: referral.status, ...withUrl(referral.crmRecordId) };
        }
        if (!input.referralId) throw new CrmToolError(`\`${input.action}\` needs a referralId (crm_list_referrals).`);
        if (input.action === "dismiss") {
          const referral = await dismissReferral(input.referralId, caller.actorRef);
          return { action: "dismiss", referralId: referral.id, status: referral.status, ...withUrl(referral.crmRecordId) };
        }
        const referral = await updateReferral(input.referralId, fields, caller.actorRef);
        return {
          action: "edit",
          referralId: referral.id,
          status: referral.status,
          name: referral.name,
          email: referral.email,
          phone: referral.phone,
          linkedinUrl: referral.linkedinUrl,
          role: referral.role,
          companyName: referral.companyName,
          ...withUrl(referral.crmRecordId),
        };
      }),
  );

  tools["crm_start_referral"] = server.registerTool(
    "crm_start_referral",
    {
      title: "Start outreach to a referred person",
      description: [
        "Start outreach to a pending referral: creates them as a lead and ENROLLS them in a campaign on each chosen channel, and those campaigns then send messages or place calls to a real person on their own. It cannot be undone.",
        "Before calling, show the user who (name and contact), which channels and which campaign on each, and the email options, and get a yes.",
        "`channels`: any of email, linkedin, whatsapp, call; the referral must have the email / LinkedIn profile / phone each needs (a name-only referral must be completed first with crm_update_referral). `campaigns` names a campaign per channel (ids from crm_list_referrals); a channel left out uses its `suggested` Referral campaign, and the call is refused with the options when there is not exactly one.",
        "`email` options (only where crm_list_referrals says they are possible): sameMailbox, sameThread (also means sameMailbox), ccReferrer or bccReferrer (not both). A channel that fails or is skipped is reported in `results` without failing the others.",
      ].join("\n"),
      inputSchema: z.object({
        referralId: uuid("referralId"),
        channels: z.array(z.enum(REFERRAL_CHANNEL_KEYS)).min(1).max(4),
        campaigns: z
          .object({ email: z.string().optional(), linkedin: z.string().optional(), whatsapp: z.string().optional(), call: z.string().optional() })
          .optional()
          .describe("Campaign id per channel; omit to use the suggested one."),
        email: z
          .object({ sameMailbox: z.boolean().optional(), sameThread: z.boolean().optional(), ccReferrer: z.boolean().optional(), bccReferrer: z.boolean().optional() })
          .optional(),
      }),
      annotations: SEND,
    },
    async (input, ctx) =>
      run(ctx, "crm:send", async (caller) => {
        const resolved = resolveReferralCampaigns(input.channels, input.campaigns ?? {}, await listReferralTargets());
        if (!resolved.ok) throw new CrmToolError(resolved.error);
        const result = await startReferral(
          input.referralId,
          { channels: resolved.value, ...(input.email ? { email: definedFields(input.email) } : {}) },
          caller.actorRef,
        );
        return {
          referralId: result.referral.id,
          status: result.referral.status,
          person: result.person,
          results: result.results,
          ...withUrl(result.referral.crmRecordId),
        };
      }),
  );

  // ------------------------------------------------------- WhatsApp group

  tools["crm_whatsapp_group"] = server.registerTool(
    "crm_whatsapp_group",
    {
      title: "Customer WhatsApp group",
      description: [
        "The customer's WhatsApp group after a demo (queue group whatsapp_group). `action`:",
        "`status` — the record's group (or the \"no group\" decision), the customer numbers it can be created from, and the defaults (group name, the lead's number).",
        "`create` — queue creating the group from a customer number: adds our admins plus the lead (`leadPhone`) and any `others` (max 10, `{phone, name?}`). `stationId`, `name` and `leadPhone` default from `status` (the only customer number, \"<Company> × Kandid\", the person's number). It really messages and adds real people on WhatsApp.",
        "`add_members` — add `members` ({phone, name?}) to the active group.",
        "`skip` — this lead gets no group (clears the queue item; optional `reason`).",
        "create, add_members and skip act on real people or close an item: confirm the numbers and name with the user first. Numbers need a country code. The worker does the work shortly after; call `status` to see progress (`pending`).",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId"),
        action: z.enum(["status", "create", "add_members", "skip"]),
        stationId: uuid("stationId").optional().describe("create: a customer number; defaults when there is only one."),
        name: z.string().trim().min(1).max(100).optional().describe("create: the group's name."),
        leadPhone: z.string().trim().max(30).optional().describe("create: the lead's WhatsApp number."),
        others: z.array(z.object({ phone: z.string().max(30), name: z.string().max(200).nullish() })).max(10).optional().describe("create: their colleagues."),
        members: z.array(z.object({ phone: z.string().max(30), name: z.string().max(200).nullish() })).min(1).max(10).optional().describe("add_members: people to add."),
        reason: z.string().max(500).optional().describe("skip: why no group."),
      }),
      annotations: SEND,
    },
    async (input, ctx) =>
      run(ctx, "crm:send", async (caller) => {
        const actor = { userId: caller.userId, actorRef: caller.actorRef };
        const view = (group: unknown) => ({ ...withUrl(input.recordId), group });
        if (input.action === "status") {
          const status = await loadRecordWhatsappGroup(input.recordId);
          return { ...withUrl(input.recordId), group: status.group, customerNumbers: status.stations, defaults: status.defaults };
        }
        if (input.action === "skip") {
          return view((await skipRecordWhatsappGroup(input.recordId, input.reason ? { reason: input.reason } : null, actor)).group);
        }
        await requireReviewerWhileApprovalOn(null, "message a WhatsApp group with a lead, signed in to AgentSDR");
        if (input.action === "add_members") {
          if (!input.members) throw new CrmToolError("`add_members` needs `members`.");
          return view((await addWhatsappGroupMembers(input.recordId, { members: input.members })).group);
        }
        const status = await loadRecordWhatsappGroup(input.recordId);
        const active = status.stations.filter((station) => station.status === "active");
        const stationId = input.stationId ?? (active.length === 1 ? active[0]!.id : null);
        if (!stationId) {
          throw new CrmToolError(
            active.length === 0
              ? "This organization has no active customer number to create groups from. Set one up in Settings → WhatsApp → Numbers."
              : `Choose the customer number with the user (pass stationId): ${active.map((station) => `${station.name} ${station.phone} (${station.id})`).join("; ")}.`,
          );
        }
        const leadPhone = input.leadPhone ?? status.defaults.leadPhone;
        if (!leadPhone) throw new CrmToolError("This person has no phone number on file; ask the user for the lead's WhatsApp number (leadPhone).");
        const created = await createRecordWhatsappGroup(
          input.recordId,
          { stationId, name: input.name ?? status.defaults.name, leadPhone, others: input.others ?? [] },
          actor,
        );
        return view(created.group);
      }),
  );

  // ------------------------------------------------------------------ owner

  tools["crm_list_members"] = server.registerTool(
    "crm_list_members",
    {
      title: "List the team's members",
      description: "The people of this organization: userId (what crm_set_owner and crm_list_records `owner` take), name, email and role (owner / admin / member).",
      inputSchema: z.object({}),
      annotations: READ,
    },
    async (_input, ctx) =>
      run(ctx, "crm:read", async () => ({
        members: (await listOrgMembers()).map((member) => ({ userId: member.userId, name: member.name, email: member.email, role: member.role })),
      })),
  );

  tools["crm_set_owner"] = server.registerTool(
    "crm_set_owner",
    {
      title: "Assign a record's owner",
      description:
        "Set who owns a record (their open tasks move with it). `owner`: `me` (the person you act for; OAuth connections only), `none` to unassign, or a member's userId from crm_list_members. Only assign someone when the user asked.",
      inputSchema: z.object({
        recordId: uuid("recordId"),
        owner: z.string().trim().min(1).describe("`me`, `none`, or a user id from crm_list_members."),
      }),
      annotations: { ...WRITE, idempotentHint: true },
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const owner = resolveOwnerInput(input.owner, caller.userId);
        if (!owner.ok) throw new CrmToolError(owner.error);
        const record = await setRecordOwner({ recordId: input.recordId, ownerUserId: owner.value, actorRef: caller.actorRef });
        return { ...withUrl(record.id), ownerUserId: record.ownerUserId ?? null };
      }),
  );

  // -------------------------------------------------------- uncertain sends

  tools["crm_reconcile_send"] = server.registerTool(
    "crm_reconcile_send",
    {
      title: "Settle a send whose delivery is uncertain",
      description: [
        "A send can end \"delivery uncertain\" (queue group problem): the provider did not say whether the message went out. `action: list` shows the record's uncertain sends (attemptId, who it went to, subject, when). `action: settle` records the answer: `delivered: true` marks it sent and moves the lead on as if it had been sent; `delivered: false` marks it failed so the message can be retried.",
        "Only settle on the USER's word about whether the message arrived (they checked the mailbox / Sent folder / the lead's reply). Never guess, and never settle to make the item go away. `note` (required) says how they know.",
      ].join("\n"),
      inputSchema: z.object({
        recordId: uuid("recordId"),
        action: z.enum(["list", "settle"]),
        attemptId: uuid("attemptId").optional().describe("settle: from `list`; optional when the record has exactly one uncertain send."),
        delivered: z.boolean().optional().describe("settle: did the message reach them, per the user."),
        note: z.string().trim().min(1).max(2000).optional().describe("settle: how the user knows."),
        providerMessageId: z.string().max(1000).optional().describe("settle, optional: the provider's message id if known."),
      }),
      annotations: WRITE,
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const attempts = await db
          .select({
            id: crmSendAttempts.id,
            draftId: crmSendAttempts.draftId,
            provider: crmSendAttempts.provider,
            request: crmSendAttempts.request,
            error: crmSendAttempts.error,
            createdAt: crmSendAttempts.createdAt,
          })
          .from(crmSendAttempts)
          .innerJoin(crmDrafts, eq(crmDrafts.id, crmSendAttempts.draftId))
          .innerJoin(crmRecords, eq(crmRecords.id, crmDrafts.crmRecordId))
          .where(and(inOrg(crmRecords), eq(crmRecords.id, input.recordId), eq(crmSendAttempts.status, "delivery_uncertain")))
          .orderBy(desc(crmSendAttempts.createdAt))
          .limit(10);
        const listed = attempts.map((attempt) => {
          const request = (attempt.request ?? {}) as { channel?: string; recipientEmail?: string | null; recipientPhone?: string | null; subject?: string | null };
          return {
            attemptId: attempt.id,
            draftId: attempt.draftId,
            channel: request.channel ?? null,
            provider: attempt.provider,
            to: request.recipientEmail ?? request.recipientPhone ?? null,
            subject: request.subject ?? null,
            at: iso(attempt.createdAt),
            error: attempt.error,
          };
        });
        if (input.action === "list") return { ...withUrl(input.recordId), uncertainSends: listed };

        if (input.delivered === undefined) throw new CrmToolError("`settle` needs `delivered` (true or false) from the user.");
        if (!input.note) throw new CrmToolError("`settle` needs a `note`: how the user knows whether it was delivered.");
        const target = input.attemptId ?? (listed.length === 1 ? listed[0]!.attemptId : null);
        if (!target) {
          throw new CrmToolError(listed.length ? "More than one send is uncertain; pass the attemptId the user means (action list)." : "This record has no send with an uncertain delivery.");
        }
        if (!listed.some((attempt) => attempt.attemptId === target)) throw new CrmToolError("That attempt is not an uncertain send of this record.");
        const attempt = await reconcileDeliveryUncertain({
          attemptId: target,
          delivered: input.delivered,
          providerMessageId: input.providerMessageId ?? null,
          note: input.note,
          actorRef: caller.actorRef,
        });
        return { ...withUrl(input.recordId), attemptId: target, delivered: input.delivered, status: (attempt as { status?: string } | undefined)?.status ?? null };
      }),
  );

  // --------------------------------------------------------------- sequence

  tools["crm_sequence"] = server.registerTool(
    "crm_sequence",
    {
      title: "Pause, resume or skip a follow-up sequence",
      description:
        "Control the record's active follow-up sequence. `pause` stops it (pending drafts are withdrawn, the record leaves the queue as paused); `resume` continues it; `skip` jumps past the current step to the next. Refused when there is no run to act on. Use crm_snooze or crm_schedule_follow_up to wait until a date instead.",
      inputSchema: z.object({ recordId: uuid("recordId"), action: z.enum(["pause", "resume", "skip"]) }),
      annotations: WRITE,
    },
    async (input, ctx) =>
      run(ctx, "crm:write", async (caller) => {
        const arguments_ = { recordId: input.recordId, actorRef: caller.actorRef };
        const result = (input.action === "pause"
          ? await pauseSequence(arguments_)
          : input.action === "resume"
            ? await resumeSequence(arguments_)
            : await skipCurrentSequenceStep(arguments_)) as unknown as Record<string, unknown> | null;
        return { ...withUrl(input.recordId), action: input.action, runId: result?.id ?? null, runStatus: result?.status ?? null };
      }),
  );

  return tools;
}
