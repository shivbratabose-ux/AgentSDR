import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { CrmActionGroup } from "./actionGroups";
import { FOLLOW_UP_EVENT } from "./followUpNote";
import { WHATSAPP_GROUP_RECENT_DEMO_DAYS } from "./whatsappGroupContract";

/** The crm_records columns the grouping reads — Drizzle columns, or raw `r.<column>` under an alias. */
export type CrmRecordColumns = { id: SQLWrapper; workflowState: SQLWrapper; nextActionAt: SQLWrapper; pipelineId: SQLWrapper };

/**
 * The Action required condition: a draft or classification to review, an
 * error to clear, a follow-up or a task that has come due, or a lead with
 * nothing planned that has been quiet for its stage's days
 * (crmNoReplyNeedsNextStepSql). Records mid-flight (classifying,
 * waiting on a future step) are not actionable yet.
 */
export function crmActionableSql(r: CrmRecordColumns): SQL {
  return sql`(${r.workflowState} in ('action_required', 'error')
    or (${r.workflowState} = 'waiting' and ${r.nextActionAt} <= now())
    or (${r.workflowState} <> 'closed' and (${crmMeetingOutcomeDueSql(r)} or ${crmReferralPendingSql(r)} or ${crmTaskDueSql(r)} or ${crmStuckSql(r)} or ${crmWhatsappGroupDueSql(r)}))
    or ${crmNoReplyNeedsNextStepSql(r)})`;
}

/**
 * When a person parked the record with "Follow up later" (scheduleFollowUpOn,
 * operations.ts), or NULL when it is not parked. Parked = still waiting for
 * that very date (next_action_at equals the event's dueAt and is ahead) with
 * nothing newer since: the event carries the record's current context
 * version, which a reply, a stage move or a close bumps.
 *
 * A parked record is off the queue until the date. Choosing "later" is a
 * decision about everything already on the desk, so what was waiting when the
 * person chose it (a pending referral, a meeting outcome, a task already due,
 * being stuck in the stage) comes back with the follow-up on the day, not
 * before. Something that comes due after the choice still reaches them.
 *
 * `recordId` is a column of the enclosing subquery (e.g. due_task.crm_record_id),
 * so the condition stays uncorrelated with the outer record.
 */
function followUpParkedAtSql(recordId: SQL): SQL {
  return sql`(select parked_event.created_at from crm_records parked
    join crm_events parked_event on parked_event.crm_record_id = parked.id
    where parked.id = ${recordId}
      and parked.workflow_state = 'waiting' and parked.next_action_at > now()
      and parked_event.event_type = '${sql.raw(FOLLOW_UP_EVENT)}'
      and parked_event.context_version = parked.context_version
      and (case when parked_event.to_data->>'dueAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
        then (parked_event.to_data->>'dueAt')::timestamptz end) = parked.next_action_at
    order by parked_event.created_at desc limit 1)`;
}

/** True when `at` came after the record was parked, or the record is not parked. */
export function afterParkedSql(at: SQL, recordId: SQL): SQL {
  return sql`${at} > coalesce(${followUpParkedAtSql(recordId)}, '-infinity'::timestamptz)`;
}

/**
 * The record has an open task past its due time (crm_record_tasks,
 * src/lib/crm/tasks.ts) that came due after any "Follow up later" parking.
 * Reached through the record, which the caller scopes to the organization;
 * uncorrelated for the reason given below.
 */
export function crmTaskDueSql(r: Pick<CrmRecordColumns, "id">): SQL {
  return sql`${r.id} in (select due_task.crm_record_id from crm_record_tasks due_task
    where due_task.status = 'open' and due_task.due_at <= now()
      and ${afterParkedSql(sql.raw("due_task.due_at"), sql.raw("due_task.crm_record_id"))})`;
}

/**
 * The record has been in its stage longer than the stage's "Flag as stuck
 * after N days" limit (crm_subcategories.stale_after_days, counted from
 * crm_records.stage_entered_at; docs/crm/deal-fields-plan.md) and nothing is
 * scheduled: no open task due later than now. It stays until the record
 * moves (stage_entered_at resets), gets a task due later, is parked with
 * "Follow up later", or is closed (the caller excludes closed records). A task already past due puts the record
 * in `task` first.
 *
 * Uncorrelated, for the reason given at crmMeetingOutcomeDueSql: the stage
 * limit is read through the record's own row inside the subquery.
 */
export function crmStuckSql(r: Pick<CrmRecordColumns, "id">): SQL {
  return sql`${r.id} in (select stuck_record.id from crm_records stuck_record
    join crm_subcategories stuck_stage on stuck_stage.id = stuck_record.subcategory_id
    where stuck_stage.stale_after_days is not null
      and stuck_record.workflow_state <> 'closed'
      and stuck_record.stage_entered_at <= now() - make_interval(days => stuck_stage.stale_after_days)
      and ${followUpParkedAtSql(sql.raw("stuck_record.id"))} is null
      and stuck_record.id not in (select later_task.crm_record_id from crm_record_tasks later_task
        where later_task.status = 'open' and later_task.due_at > now()))`;
}

/**
 * Whole days the record has been in its stage, or NULL when it is not stuck
 * (crmStuckSql). For a select list where the record's columns are qualified.
 */
export function crmStuckDaysSql(r: Pick<CrmRecordColumns, "id"> & { stageEnteredAt: SQLWrapper }): SQL<number | null> {
  return sql<number | null>`case when ${crmStuckSql(r)}
    then floor(extract(epoch from (now() - ${r.stageEnteredAt})) / 86400)::int end`;
}

/**
 * A customer WhatsApp group is due (docs/crm/whatsapp-groups-plan.md): the
 * record is open, anywhere in the onboarding pipeline (the one with the
 * `demo_done` stage, shown as "Meeting done": it, App installed and every step after), with a meeting
 * that took place within WHATSAPP_GROUP_RECENT_DEMO_DAYS days (a person's
 * answer, docs/crm/meeting-answers-plan.md), nobody (Do Not Contact) has said stop,
 * no group exists (or "no group" was chosen: a failed one does not count, so
 * it is asked for again), and the organization has a customer number that is
 * not banned. Reached through the record (`id in (select …)`, uncorrelated,
 * as above); the organization comes from the record's own row, so no
 * `currentOrganizationId()` here.
 */
export function crmWhatsappGroupDueSql(r: Pick<CrmRecordColumns, "id">): SQL {
  return sql`${r.id} in (select wg_record.id from crm_records wg_record
    join crm_subcategories wg_stage on wg_stage.id = wg_record.subcategory_id
    where wg_record.workflow_state <> 'closed'
      and wg_stage.pipeline_id in (select wg_onboarding.pipeline_id from crm_subcategories wg_onboarding where wg_onboarding.key = 'demo_done')
      and wg_record.id in (select wg_meeting.crm_record_id from crm_meetings wg_meeting
        where wg_meeting.outcome = 'showed'
          and wg_meeting.start_at >= now() - make_interval(days => ${sql.raw(String(WHATSAPP_GROUP_RECENT_DEMO_DAYS))}))
      and wg_record.person_id not in (select wg_policy.person_id from crm_person_contact_policies wg_policy where wg_policy.do_not_contact)
      and wg_record.id not in (select wg_group.crm_record_id from crm_whatsapp_groups wg_group where wg_group.status <> 'failed')
      and wg_record.organization_id in (select wg_station.organization_id from calling_stations wg_station
        where wg_station.purpose = 'customer' and wg_station.status <> 'banned'))`;
}

/**
 * The one "nothing is happening" rule: a lead comes back to Action required
 * when nothing is planned for it and nothing has happened for N days, N being
 * its stage's "Bring back after N quiet days" (crm_subcategories.quiet_after_days;
 * empty = never; a record with no sub-stage is not matched). Every pipeline,
 * human-run or AI-run.
 *
 * Nothing planned: open (idle or waiting), no scheduled next action (which
 * also rules out "Follow up later" parking), no open task, no open draft, no
 * active sequence run, no upcoming booked meeting.
 *
 * Nothing happened: the newest of our last message, their last message, the
 * day it entered the stage and the date their newest reply named (an
 * out-of-office's return day: nothing applies before it) is at least N days
 * old (and there is some such date), and no call to the person in that time.
 *
 * What then happens is the stage's choice (crm_subcategories.when_quiet):
 * "bring_back" puts the lead here; "close" and "loop" are done by the
 * nothing-left job (finishedClose.ts), which only touches a lead WE wrote to
 * last. A reply nobody answered always comes back here, whatever the stage
 * says: someone who wrote to us is never closed or looped. The exception is
 * an out-of-office notice (newest classification), an auto-reply that is not
 * "waiting for us". Out of Office and Do Not Contact are ordinary stages here,
 * set like any other. Everything is read through the record's own row in an
 * uncorrelated `id in (select …)`, for the reason given at
 * crmMeetingOutcomeDueSql; `r` only supplies the id.
 */
export function crmNoReplyNeedsNextStepSql(r: Pick<CrmRecordColumns, "id">): SQL {
  const lastActivity = sql`greatest(coalesce(quiet.last_outbound_at, '-infinity'::timestamptz), coalesce(quiet.last_inbound_at, '-infinity'::timestamptz), coalesce(quiet.stage_entered_at, '-infinity'::timestamptz),
    coalesce((select quiet_named.suggested_next_action_at from crm_classifications quiet_named where quiet_named.crm_record_id = quiet.id order by quiet_named.created_at desc limit 1), '-infinity'::timestamptz))`;
  return sql`${r.id} in (select quiet.id from crm_records quiet
    join crm_subcategories quiet_stage on quiet_stage.id = quiet.subcategory_id
    where quiet_stage.quiet_after_days is not null
      and quiet.workflow_state in ('idle', 'waiting')
      and quiet.next_action_at is null
      and quiet.category_key is not null
      and ${lastActivity} > '-infinity'::timestamptz
      and ${lastActivity} <= now() - make_interval(days => quiet_stage.quiet_after_days)
      and quiet.person_id not in (select quiet_call.person_id from call_sessions quiet_call
        where quiet_call.person_id is not null and quiet_call.started_at > now() - make_interval(days => quiet_stage.quiet_after_days))
      and quiet.id not in (select quiet_task.crm_record_id from crm_record_tasks quiet_task where quiet_task.status = 'open' and quiet_task.crm_record_id is not null)
      and quiet.id not in (select quiet_draft.crm_record_id from crm_drafts quiet_draft
        where quiet_draft.status in ('generating', 'awaiting_review', 'failed', 'delivery_uncertain') and quiet_draft.crm_record_id is not null)
      and quiet.id not in (select quiet_run.crm_record_id from crm_sequence_runs quiet_run where quiet_run.status = 'active' and quiet_run.crm_record_id is not null)
      and quiet.id not in (select quiet_meeting.crm_record_id from crm_meetings quiet_meeting
        where quiet_meeting.status = 'booked' and quiet_meeting.start_at > now() and quiet_meeting.crm_record_id is not null)
      and (quiet_stage.when_quiet = 'bring_back'
        or (quiet.last_inbound_at is not null
          and quiet.last_inbound_at >= coalesce(quiet.last_outbound_at, '-infinity'::timestamptz)
          and not coalesce((select ooo.key = 'out_of_office' from crm_classifications quiet_class
            join crm_subcategories ooo on ooo.id = coalesce(quiet_class.applied_subcategory_id, quiet_class.proposed_subcategory_id)
            where quiet_class.crm_record_id = quiet.id
            order by quiet_class.created_at desc limit 1), false))))`;
}

/**
 * The record has a meeting that is over and nobody has said what happened
 * (crm_meetings; docs/crm/meeting-answers-plan.md) — a recording does not
 * answer it, only prefills the answer — on a person's desk whatever the record is
 * otherwise waiting on, unless it ended before the record was parked with
 * "Follow up later" (followUpParkedAtSql). crm_meetings is reached
 * through the record, which the caller scopes to the organization.
 *
 * Written as `id in (…)` rather than a correlated EXISTS: in a single-table
 * select list Drizzle prints the record's column unqualified ("id"), which
 * inside the subquery would bind to the meeting's own id.
 */
export function crmMeetingOutcomeDueSql(r: Pick<CrmRecordColumns, "id">): SQL {
  return sql`${r.id} in (select due_meeting.crm_record_id from crm_meetings due_meeting
    where due_meeting.status = 'booked' and due_meeting.outcome is null
      and due_meeting.end_at <= now()
      and ${afterParkedSql(sql.raw("due_meeting.end_at"), sql.raw("due_meeting.crm_record_id"))})`;
}

/**
 * The record has a referral nobody has decided on yet (crm_referrals,
 * src/lib/crm/referrals.ts): a person it named to talk to. On a person's desk
 * whatever the record is otherwise waiting on, like a meeting outcome (and,
 * like it, set aside with the record when it was parked with "Follow up later").
 * crm_referrals is reached through the record, which the caller scopes to the
 * organization (a referral's record is always its own organization's), and
 * uncorrelated, for the same reason as above. No `currentOrganizationId()`
 * here: queries.ts builds this at import time, outside any scope.
 */
export function crmReferralPendingSql(r: Pick<CrmRecordColumns, "id">): SQL {
  return sql`${r.id} in (select pending_referral.crm_record_id from crm_referrals pending_referral
    where pending_referral.status = 'pending'
      and ${afterParkedSql(sql.raw("pending_referral.created_at"), sql.raw("pending_referral.crm_record_id"))})`;
}

/** A send of the record is waiting to be reconciled: that stays first, as 'problem'. Uncorrelated for the same reason. */
function deliveryUncertainSql(r: Pick<CrmRecordColumns, "id">): SQL {
  return sql`${r.id} in (select uncertain.crm_record_id from crm_drafts uncertain where uncertain.status = 'delivery_uncertain')`;
}

/**
 * The record's CrmActionGroup, or NULL when it is not in the queue. Mirrors the
 * precedence listCrmActions uses to name each row's action — error (or a
 * delivery to reconcile), then a meeting to answer "Did they show up?" for,
 * then a pending referral, then a proposed classification, then the newest open draft, then a task past
 * due, then a record stuck in its stage past the stage's limit, then the schedule (a follow-up past due, else "Needs a next step") — so
 * a count or filter on a group agrees with the labels the rows show. Only the
 * newest open draft counts, and a failed one falls through to the schedule.
 *
 * Follow-ups are the drafted ones awaiting approval plus those past their
 * time with nothing drafted. Counting only `waiting` records past due, as the
 * Follow-ups due figure once did, read 0 while 96 sat in the queue: a record
 * holding a follow-up draft is `action_required`, not `waiting`.
 */
export function crmActionGroupSql(r: CrmRecordColumns): SQL<CrmActionGroup | null> {
  return sql<CrmActionGroup | null>`case when ${crmActionableSql(r)} then
    case when ${r.workflowState} = 'error' then 'problem'
      when ${crmMeetingOutcomeDueSql(r)} and not (${deliveryUncertainSql(r)}) then 'meeting_outcome'
      when ${crmReferralPendingSql(r)} and not (${deliveryUncertainSql(r)}) then 'referral'
      when (select c.status from crm_classifications c where c.crm_record_id = ${r.id}
             order by c.created_at desc limit 1) = 'proposed' then 'classification'
      else coalesce(
        (select case when d.status = 'delivery_uncertain' then 'problem'
                     when d.status = 'awaiting_review' then case when st.step_type = 'follow_up' then 'follow_up' else 'reply' end
                end
           from crm_drafts d
           left join crm_sequence_step_runs sr on sr.id = d.sequence_step_run_id
           left join crm_sequence_steps st on st.id = sr.sequence_step_id
          where d.crm_record_id = ${r.id} and d.status in ('awaiting_review', 'failed', 'delivery_uncertain')
          order by d.updated_at desc limit 1),
        case when ${crmWhatsappGroupDueSql(r)} then 'whatsapp_group'
          when ${crmTaskDueSql(r)} then 'task'
          when ${crmStuckSql(r)} then 'stuck'
          when ${r.nextActionAt} <= now() then 'follow_up'
          else 'next_step' end)
    end
  end`;
}
