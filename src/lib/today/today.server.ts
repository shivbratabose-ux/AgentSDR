import "server-only";

import { and, count, desc, eq, gt, gte, inArray, lt, notExists, sql } from "drizzle-orm";
import { createLimiter, type QueryLimiter } from "@/lib/analytics/server";
import type { OrgContext } from "@/lib/auth/context";
import { listOrgMembers } from "@/lib/auth/members";
import { accountHealth } from "@/lib/channels/health.server";
import type { CrmActionGroup } from "@/lib/crm/actionGroups";
import { crmActionableSql, crmActionGroupSql } from "@/lib/crm/actionGroups.server";
import { canReview, waitingRequests } from "@/lib/crm/approvals.server";
import { listCrmMeetingsAgenda } from "@/lib/crm/meetingsAgenda";
import { responsibleMembers } from "@/lib/crm/responsible";
import { crmEvents, crmPipelines, crmRecords, crmSequenceRuns } from "@/lib/crm/schema";
import { openTasksDueBy } from "@/lib/crm/tasks";
import { db } from "@/lib/db";
import { threadSenders, threadsNeedingReply } from "@/lib/inbox/attention.server";
import { companies, people } from "@/lib/leads/schema";
import { personName } from "@/lib/notifications/leads.server";
import { leadScores } from "@/lib/scoring/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { contactedLeads, newLeads } from "./newLeads.server";
import {
  ACTIVITY_DAYS, ACTIVITY_EVENTS, activityCounts, activityLines, countItems, judgeApproval, judgeQueueRow, judgeTask, rankNeeds, topOfEachBucket,
  type ScheduleEntry, type TodayNeed, type TodayResponse, type TodayScope,
} from "./rules";

/**
 * The Today page: what the organization's own pages already know, on one
 * screen. It reads the whole Action required queue (not a page of it), the
 * due tasks, the unanswered emails and the approvals, ranks them (./rules.ts)
 * and sends only the first of each.
 *
 * "Mine" is the desk rule notifications use (responsibleMembers): a lead with
 * no owner is on its pipeline owner's desk, else on every owner's and admin's,
 * so nothing is on nobody's.
 */

const APPROVALS_SHOWN = 5;
const ACTIVITY_ROWS = 200;

type Lead = {
  name: string;
  company: string | null;
  ownerUserId: string | null;
  pipelineOwnerUserId: string | null;
  categoryKey: string | null;
  leadTier: string | null;
};

const recordHref = (recordId: string) => `/crm/records/${recordId}`;
const date = (epochMs: number | null) => (epochMs === null ? null : new Date(epochMs));
const epochMs = (column: string) => sql`(extract(epoch from ${sql.raw(column)}) * 1000)::float8`;

type QueueRow = {
  id: string; grp: CrmActionGroup | null; draft_status: string | null; subcategory_key: string | null;
  category_key: string | null; next_action_at: number | null; last_inbound_at: number | null; last_outbound_at: number | null;
};

/** Every record of the Action required queue, with only what ranking needs. */
async function queueRows(): Promise<QueueRow[]> {
  const r = { id: sql`r.id`, workflowState: sql`r.workflow_state`, nextActionAt: sql`r.next_action_at`, pipelineId: sql`r.pipeline_id` };
  return [...await db.execute<QueueRow>(sql`
    select r.id, r.category_key, s.key as subcategory_key, ${epochMs("r.next_action_at")} as next_action_at,
      ${epochMs("r.last_inbound_at")} as last_inbound_at, ${epochMs("r.last_outbound_at")} as last_outbound_at,
      ${crmActionGroupSql(r)} as grp,
      (select d.status from crm_drafts d where d.crm_record_id = r.id and d.status in ('awaiting_review', 'failed', 'delivery_uncertain')
        order by d.updated_at desc limit 1) as draft_status
    from crm_records r left join crm_subcategories s on s.id = r.subcategory_id
    where r.organization_id = ${currentOrganizationId()} and ${crmActionableSql(r)}`)];
}

/** Who each record is about, whose it is, and what makes it matter. */
async function leadsOf(recordIds: readonly string[]): Promise<Map<string, Lead>> {
  const ids = [...new Set(recordIds)];
  if (!ids.length) return new Map();
  const rows = await db.select({
    id: crmRecords.id, ownerUserId: crmRecords.ownerUserId, pipelineOwnerUserId: crmPipelines.defaultOwnerUserId,
    categoryKey: crmRecords.categoryKey, leadTier: leadScores.tier, company: companies.name,
    fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email,
  }).from(crmRecords)
    .innerJoin(people, and(inOrg(people), eq(people.id, crmRecords.personId)))
    .innerJoin(crmPipelines, and(inOrg(crmPipelines), eq(crmPipelines.id, crmRecords.pipelineId)))
    .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
    .leftJoin(leadScores, and(inOrg(leadScores), eq(leadScores.personId, people.id)))
    .where(and(inOrg(crmRecords), inArray(crmRecords.id, ids)));
  return new Map(rows.map((row) => [row.id, {
    name: personName(row), company: row.company, ownerUserId: row.ownerUserId, pipelineOwnerUserId: row.pipelineOwnerUserId,
    categoryKey: row.categoryKey, leadTier: row.leadTier,
  }]));
}

/** Follow-ups someone planned for later today. A running sequence sends its own. */
function followUpsBetween(from: Date, to: Date) {
  return db.select({ recordId: crmRecords.id, at: crmRecords.nextActionAt }).from(crmRecords).where(and(
    inOrg(crmRecords), eq(crmRecords.workflowState, "waiting"), gt(crmRecords.nextActionAt, from), lt(crmRecords.nextActionAt, to),
    notExists(db.select({ one: sql`1` }).from(crmSequenceRuns)
      .where(and(eq(crmSequenceRuns.crmRecordId, crmRecords.id), eq(crmSequenceRuns.status, "active")))),
  ));
}

/** What the AI and the automatic jobs did, for the whole organization. */
async function loadActivity(limit: QueryLimiter, now: Date): Promise<TodayResponse["activity"]> {
  // No person did it: a message a person sent, or a stage they moved, is not the automation's.
  const automatic = and(inOrg(crmEvents), inArray(crmEvents.eventType, ACTIVITY_EVENTS), inArray(crmEvents.actorType, ["ai", "system", "integration"]));
  const [totals, events] = await Promise.all([
    limit(() => db.select({ type: crmEvents.eventType, total: count() }).from(crmEvents)
      .where(and(automatic, gte(crmEvents.createdAt, new Date(now.getTime() - 86_400_000)))).groupBy(crmEvents.eventType)),
    limit(() => db.select({
      id: crmEvents.id, type: crmEvents.eventType, recordId: crmEvents.crmRecordId, at: crmEvents.createdAt,
      fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email,
    }).from(crmEvents)
      .innerJoin(people, and(inOrg(people), eq(people.id, crmEvents.personId)))
      .where(and(automatic, gte(crmEvents.createdAt, new Date(now.getTime() - ACTIVITY_DAYS * 86_400_000))))
      .orderBy(desc(crmEvents.createdAt), desc(crmEvents.id)).limit(ACTIVITY_ROWS)),
  ]);
  return {
    counts: activityCounts(new Map(totals.map((row) => [row.type, row.total]))),
    recent: activityLines(events.map((event) => ({ id: event.id, type: event.type, recordId: event.recordId, at: event.at, who: personName(event) }))),
  };
}

export async function getToday(
  ctx: Pick<OrgContext, "userId" | "roles">,
  options: { scope: TodayScope; dayStart: Date; dayEnd: Date; now?: Date },
): Promise<TodayResponse> {
  const { scope, dayStart, dayEnd } = options;
  const now = options.now ?? new Date();
  const reviewer = canReview(ctx);
  const limit = createLimiter(3);

  const [members, queue, tasks, requests, threads, followUps, meetings, activity, accounts, fresh, contacted] = await Promise.all([
    limit(() => listOrgMembers()),
    limit(() => queueRows()),
    limit(() => openTasksDueBy(dayEnd)),
    limit(() => waitingRequests()),
    limit(() => threadsNeedingReply([], now)),
    limit(() => followUpsBetween(now, dayEnd)),
    limit(() => listCrmMeetingsAgenda({ from: dayStart, to: dayEnd })),
    loadActivity(limit, now),
    limit(() => accountHealth()),
    limit(() => newLeads()),
    limit(() => contactedLeads()),
  ]);
  const senders = new Map((await threadSenders(threads.map((thread) => thread.messageId))).map((sender) => [sender.messageId, sender]));
  const leads = await leadsOf([
    ...queue.map((row) => row.id), ...tasks.map((task) => task.recordId), ...requests.map((request) => request.recordId),
    ...followUps.map((row) => row.recordId), ...meetings.map((meeting) => meeting.recordId),
    ...[...senders.values()].flatMap((sender) => sender.recordId ?? []),
  ]);

  const onDesk = (lead: Lead | undefined, assigneeUserId: string | null = null) => scope === "all"
    || responsibleMembers([assigneeUserId, lead?.ownerUserId, lead?.pipelineOwnerUserId], members).members.some((member) => member.userId === ctx.userId);

  // --- what needs a person now
  const needs: TodayNeed[] = [];
  const pending = new Set(requests.map((request) => request.recordId));

  for (const row of queue) {
    const lead = leads.get(row.id);
    // Due tasks are added one by one below: they can be someone else's than the lead.
    if (!lead || !row.grp || row.grp === "task" || !onDesk(lead)) continue;
    const judged = judgeQueueRow({
      group: row.grp, draftStatus: row.draft_status, categoryKey: row.category_key, subcategoryKey: row.subcategory_key, leadTier: lead.leadTier,
      nextActionAt: date(row.next_action_at), lastInboundAt: date(row.last_inbound_at), lastOutboundAt: date(row.last_outbound_at),
    }, now);
    // The draft is written and with a reviewer: nothing for the lead's owner to do.
    if (pending.has(row.id) && (judged.bucket === "draft" || judged.bucket === "reply")) continue;
    needs.push({ leadKey: row.id, name: lead.name, company: lead.company, href: recordHref(row.id), ...judged });
  }
  for (const task of tasks) {
    const lead = leads.get(task.recordId);
    if (!lead || task.dueAt > now || !onDesk(lead, task.assigneeUserId)) continue;
    needs.push({ leadKey: task.recordId, name: lead.name, company: lead.company, href: recordHref(task.recordId), ...judgeTask({ ...task, categoryKey: lead.categoryKey, leadTier: lead.leadTier }, now) });
  }
  for (const thread of threads) {
    const sender = senders.get(thread.messageId);
    if (!sender || (sender.recordId && pending.has(sender.recordId))) continue;
    const lead = sender.recordId ? leads.get(sender.recordId) : undefined;
    if (!onDesk(lead)) continue;
    needs.push({
      leadKey: sender.recordId ?? `contact:${sender.id}`, name: lead?.name ?? personName(sender), company: lead?.company ?? sender.company,
      bucket: "reply", label: "Answer their email", reasons: thread.reasons, score: thread.score, since: thread.waitingSince,
      href: sender.recordId ? recordHref(sender.recordId) : "/outreach/inbox",
    });
  }
  // Any reviewer may decide, whoever the lead belongs to.
  if (reviewer) {
    for (const request of requests) {
      const lead = leads.get(request.recordId);
      if (lead) needs.push({ leadKey: request.recordId, name: lead.name, company: lead.company, href: "/crm/approvals", ...judgeApproval({ ...request, categoryKey: lead.categoryKey, leadTier: lead.leadTier }, now) });
    }
  }
  const items = rankNeeds(needs);

  // --- the day's plan
  const schedule: ScheduleEntry[] = [
    ...meetings.flatMap((meeting): ScheduleEntry[] => meeting.status !== "booked" || !onDesk(leads.get(meeting.recordId)) ? [] : [{
      id: `meeting:${meeting.id}`, kind: "meeting", at: meeting.startAt, endAt: meeting.endAt, title: meeting.title ?? "Meeting",
      name: meeting.personName, company: meeting.company, href: recordHref(meeting.recordId), joinUrl: meeting.meetingUrl,
    }]),
    ...tasks.flatMap((task): ScheduleEntry[] => {
      const lead = leads.get(task.recordId);
      return !lead || task.dueAt <= now || task.dueAt >= dayEnd || !onDesk(lead, task.assigneeUserId) ? [] : [{
        id: `task:${task.id}`, kind: "task", at: task.dueAt.toISOString(), endAt: null, title: task.title,
        name: lead.name, company: lead.company, href: recordHref(task.recordId), joinUrl: null,
      }];
    }),
    ...followUps.flatMap((row): ScheduleEntry[] => {
      const lead = leads.get(row.recordId);
      return !lead || !row.at || !onDesk(lead) ? [] : [{
        id: `follow_up:${row.recordId}`, kind: "follow_up", at: row.at.toISOString(), endAt: null, title: "Follow up",
        name: lead.name, company: lead.company, href: recordHref(row.recordId), joinUrl: null,
      }];
    }),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));

  const shown = (reviewer ? requests : requests.filter((request) => request.requestedByUserId === ctx.userId))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  return {
    counts: countItems(items),
    items: topOfEachBucket(items),
    newLeads: { ...fresh, contacted },
    schedule,
    approvals: {
      canReview: reviewer, total: shown.length,
      items: shown.slice(0, APPROVALS_SHOWN).map((request) => {
        const lead = leads.get(request.recordId);
        return { id: request.id, name: lead?.name ?? "a lead", company: lead?.company ?? null, requestedBy: request.requestedBy, requestedAt: request.createdAt.toISOString() };
      }),
    },
    activity, accounts,
  };
}
