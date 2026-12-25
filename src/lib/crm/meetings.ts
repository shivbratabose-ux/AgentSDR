import "server-only";

/**
 * Meetings for every lead in the CRM, from Cal.com and from connected Google
 * Calendars (`crm_meetings`; the calendar side is src/lib/meetings/, which
 * hands each matched event to applyCalendarEventToRecordInTransaction — the
 * same book / move / cancel core as a Cal.com booking).
 *
 * The Cal.com webhook (src/lib/calls/aiCampaigns/booking.ts, already inside
 * the organization's scope) hands each booking event here after the AI
 * calling campaigns have had theirs. A booking finds its CRM record by:
 *   1. the record's booking code (`metadata[c]`, a `{{booking_link}}` sent
 *      from the CRM — src/lib/crm/bookingLink.ts);
 *   2. the Cal.com booking uid of a meeting already held (a reschedule or
 *      cancellation, or a retried delivery);
 *   3. an AI calling campaign lead's code (or legacy contact id): that
 *      person's CRM record, so one person has one meeting row;
 *   4. the attendee's email: that person's record, in whichever pipeline it is.
 *
 * Booked → the meeting is recorded (or the open one moved: a reschedule), and
 * a record not yet at Meeting Booked moves there with its sequence's first
 * message drafted, which also stops the chase it was on. Cancelled → the
 * meeting is closed and a record at Meeting Booked goes back to Meeting
 * Requested. Each step is idempotent: Cal.com retries deliveries.
 *
 * "Did they show up?" is asked in Action required once a meeting's end time
 * passes (actionGroups.server.ts); answering it is answerMeetingOutcome.
 */
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { callCampaignContacts, callCampaigns } from "@/lib/calls/schema";
import type { CalcomBookingEvent } from "@/lib/calls/aiCampaigns/engineRules";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import {
  bookedDecision,
  bookingMovesStage,
  bookingNote,
  cancelledMeetingId,
  isOpenMeeting,
  MEETING_STAGE_KEYS,
  type MeetingRow,
  type MeetingSourceName,
} from "./meetingRules";
import { calendarEventDecision, type CalendarEventDecision } from "@/lib/meetings/rules";
import { CALENDAR_PROVIDER_LABEL, type CalendarProvider } from "@/lib/meetings/types";
import { moveRecordStageInTransaction } from "./operations";
import { findPeopleCrmRecord, lockCrmRecord, type CrmRecord } from "./records";
import { type CrmExecutor, type CrmTransaction, withCrmTransaction } from "./repository";
import { crmMeetings, crmRecords, crmSequenceRuns, crmSequenceStepRuns, crmSequenceSteps, crmSubcategories, type CrmCategoryKey, type CrmMeetingProvider } from "./schema";
import { isPersonDoNotContact } from "./policies";
import { setStageWithoutReplyInTransaction } from "./stageSet";
import { rescheduleMeetingStepsInTransaction, startFollowUpsInTransaction } from "./sequences";
import type { StageMoveNext } from "./stageMove";

/**
 * How an event moves the record. A Cal.com webhook moves it with the stage's
 * reply drafted. A booking AgentSDR made itself, as a draft is sent
 * (calendar.server.ts), is recorded first with no move (the draft's send must
 * still find its sequence step), and the record moves once the message went
 * out, with follow-ups only: that message was the reply.
 */
type MeetingEventOptions = { moveStage: boolean; next: StageMoveNext; note?: string };
const WEBHOOK_EVENT: MeetingEventOptions = { moveStage: true, next: "reply" };

/** Cal.com always sends an end time; this covers a delivery that does not. */
const DEFAULT_MEETING_MS = 30 * 60 * 1000;

export type CrmMeetingEventResult = {
  recordId: string | null;
  action: "unmatched" | "ignored" | "booked" | "rescheduled" | "cancelled";
  stageMoved: boolean;
};

// --- matching --------------------------------------------------------------------

/** The CRM record of any of these people, in any pipeline: open before closed, then the most recently updated (records.ts findPeopleCrmRecord). */
async function personRecordFor(personIds: string[]): Promise<string | null> {
  return (await findPeopleCrmRecord(db, personIds))?.id ?? null;
}

/** The CRM record a Cal.com booking names; null when none (see the header for the order). */
export async function matchCrmRecordForBooking(event: CalcomBookingEvent): Promise<string | null> {
  if (event.bookingCode) {
    const [byCode] = await db
      .select({ id: crmRecords.id })
      .from(crmRecords)
      .where(and(inOrg(crmRecords), eq(crmRecords.bookingCode, event.bookingCode)))
      .limit(1);
    if (byCode) return byCode.id;
  }

  const uids = [event.uid, event.rescheduleUid].filter((uid): uid is string => !!uid);
  if (uids.length) {
    const [byUid] = await db
      .select({ recordId: crmMeetings.crmRecordId })
      .from(crmMeetings)
      .where(and(inOrg(crmMeetings), eq(crmMeetings.provider, "calcom"), inArray(crmMeetings.providerBookingUid, uids)))
      .orderBy(desc(crmMeetings.createdAt))
      .limit(1);
    if (byUid) return byUid.recordId;
  }

  const named = event.bookingCode
    ? eq(callCampaignContacts.aiBookingCode, event.bookingCode)
    : event.contactId
      ? eq(callCampaignContacts.id, event.contactId)
      : null;
  if (named) {
    const contacts = await db
      .select({ personId: callCampaignContacts.personId })
      .from(callCampaignContacts)
      .innerJoin(callCampaigns, eq(callCampaigns.id, callCampaignContacts.campaignId))
      .where(and(inOrg(callCampaigns), named));
    const recordId = await personRecordFor([...new Set(contacts.map((contact) => contact.personId))]);
    if (recordId) return recordId;
  }

  if (event.emails.length) {
    const matched = await db
      .select({ id: people.id })
      .from(people)
      .where(and(inOrg(people), isNotNull(people.email), inArray(sql`lower(${people.email})`, event.emails)));
    return personRecordFor(matched.map((person) => person.id));
  }
  return null;
}

// --- stages ----------------------------------------------------------------------

type StageRow = { id: string; categoryKey: string; stageRank: number | null };

/** The active sub-stage with this key in the pipeline (crm_subcategories is reached through the record's scoped pipeline). */
async function stageByKey(executor: CrmExecutor, pipelineId: string, key: string): Promise<StageRow | null> {
  const [row] = await executor
    .select({ id: crmSubcategories.id, categoryKey: crmSubcategories.categoryKey, stageRank: crmSubcategories.stageRank })
    .from(crmSubcategories)
    .where(and(eq(crmSubcategories.pipelineId, pipelineId), eq(crmSubcategories.key, key), eq(crmSubcategories.active, true)))
    .limit(1);
  return row ?? null;
}

async function stageRankOf(executor: CrmExecutor, subcategoryId: string | null): Promise<number | null> {
  if (!subcategoryId) return null;
  const [row] = await executor
    .select({ stageRank: crmSubcategories.stageRank })
    .from(crmSubcategories)
    .where(eq(crmSubcategories.id, subcategoryId))
    .limit(1);
  return row?.stageRank ?? null;
}

/**
 * Moves the record to `stage` with its sequence's first message drafted. In
 * a savepoint: a move the CRM refuses (no reply on the record to continue
 * from, its reply not classified yet, the context changed) leaves the
 * meeting recorded and is logged rather than failing the caller.
 */
async function tryMoveStage(
  tx: CrmTransaction,
  record: CrmRecord,
  stage: StageRow,
  input: { note: string; source: "human" | "integration"; actorRef?: string | null; occurredAt?: Date; next?: StageMoveNext },
): Promise<{ moved: true } | { moved: false; reason: string }> {
  if (record.subcategoryId === stage.id) return { moved: false, reason: "The record is already at this stage" };
  if (!record.latestInboundMessageId) {
    console.info(`[crm-meetings] record ${record.id} has no reply to continue from; stage left as it is`);
    return { moved: false, reason: "The record has no reply to continue from, so its stage was left as it is" };
  }
  try {
    await tx.transaction((savepoint) =>
      moveRecordStageInTransaction(savepoint, {
        recordId: record.id,
        categoryKey: stage.categoryKey as CrmCategoryKey,
        subcategoryId: stage.id,
        expectedContextVersion: record.contextVersion,
        occurredAt: input.occurredAt,
        note: input.note,
        next: input.next ?? "reply",
        source: input.source,
        actorRef: input.actorRef,
      }),
    );
    return { moved: true };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`[crm-meetings] record ${record.id}: stage move to ${stage.id} skipped: ${reason}`);
    return { moved: false, reason };
  }
}

// --- the shared core: book, move, cancel ----------------------------------------
//
// What a meeting event does to the record, whoever reports it: a Cal.com
// webhook (applyBooked / applyCancelled below), a booking AgentSDR made
// itself, or an event on a connected calendar
// (applyCalendarEventToRecord, src/lib/meetings/matching.ts).

type MeetingSource = { via: MeetingSourceName; actorRef: string };
const CALCOM: MeetingSource = { via: "Cal.com", actorRef: "Cal.com" };
const calendarSource = (provider: CalendarProvider): MeetingSource => ({ via: CALENDAR_PROVIDER_LABEL[provider], actorRef: CALENDAR_PROVIDER_LABEL[provider] });

type LeadMeeting = MeetingRow & { provider: CrmMeetingProvider; calendarEventId: string | null; answer: string | null };

async function meetingsOf(tx: CrmTransaction, recordId: string): Promise<LeadMeeting[]> {
  return tx
    .select({
      id: crmMeetings.id,
      provider: crmMeetings.provider,
      providerBookingUid: crmMeetings.providerBookingUid,
      calendarEventId: crmMeetings.calendarEventId,
      status: crmMeetings.status,
      startAt: crmMeetings.startAt,
      endAt: crmMeetings.endAt,
      outcome: crmMeetings.outcome,
      answer: crmMeetings.answer,
    })
    .from(crmMeetings)
    .where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, recordId)))
    .orderBy(desc(crmMeetings.startAt))
    .for("update");
}

/**
 * Records a new booked meeting and moves the record to Meeting Booked when
 * that is a step forward (bookingMovesStage); otherwise the record's
 * sequence still learns when the meeting is. Null when the row already
 * existed (a concurrent delivery got there first).
 */
async function bookMeetingInTransaction(
  tx: CrmTransaction,
  record: CrmRecord,
  meeting: { provider: CrmMeetingProvider; providerBookingUid?: string | null; calendarEventId?: string | null; startAt: Date; endAt: Date },
  options: MeetingEventOptions,
  source: MeetingSource,
): Promise<{ meetingId: string; stageMoved: boolean } | null> {
  const now = new Date();
  const [inserted] = await tx
    .insert(crmMeetings)
    .values({
      organizationId: currentOrganizationId(),
      crmRecordId: record.id,
      personId: record.personId,
      provider: meeting.provider,
      providerBookingUid: meeting.providerBookingUid ?? null,
      calendarEventId: meeting.calendarEventId ?? null,
      status: "booked",
      startAt: meeting.startAt,
      endAt: meeting.endAt,
      bookedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: crmMeetings.id });
  if (!inserted) return null;

  const target = await stageByKey(tx, record.pipelineId, MEETING_STAGE_KEYS.booked);
  const current = { categoryKey: record.categoryKey, subcategoryId: record.subcategoryId, stageRank: await stageRankOf(tx, record.subcategoryId) };
  if (options.moveStage && target && bookingMovesStage(current, target)) {
    const move = await tryMoveStage(tx, record, target, { note: options.note ?? bookingNote("booked", meeting.startAt, source.via), source: "integration", actorRef: source.actorRef, next: options.next });
    if (move.moved) return { meetingId: inserted.id, stageMoved: true };
  }
  // The reminders of a run that finished before the meeting existed (every
  // reminder skipped, the run over): start them again, timed from it.
  if (target && record.subcategoryId === target.id) await tryRestartRemindersForLateMeeting(tx, record, meeting.startAt, source);
  await rescheduleMeetingStepsInTransaction(tx, record.id, meeting.startAt);
  return { meetingId: inserted.id, stageMoved: false };
}

class NoReminderToStart extends Error {}

/**
 * A record already at Meeting Booked whose stage run ended before its meeting
 * was known (the reply was sent, every 'before_meeting' step skipped for lack
 * of a meeting, the run completed, the record idle): starts the stage's
 * follow-ups again so the reminders are timed from the new meeting. Only for
 * a record that is idle (or waiting with nothing due), whose latest run is a
 * completed run of this very stage, and only when the restart really
 * schedules a reminder — otherwise it is rolled back, so an idle record never
 * gets chased again by a booking. In a savepoint; a refusal never fails the
 * booking.
 */
async function tryRestartRemindersForLateMeeting(
  tx: CrmTransaction,
  record: CrmRecord,
  meetingStartAt: Date,
  source: MeetingSource,
): Promise<void> {
  if (meetingStartAt.getTime() <= Date.now()) return;
  if (!record.latestInboundMessageId || !record.subcategoryId) return;
  const quiet = record.workflowState === "idle" || (record.workflowState === "waiting" && !record.nextActionAt);
  if (!quiet) return;
  try {
    await tx.transaction(async (savepoint) => {
      const [latest] = await savepoint.select().from(crmSequenceRuns)
        .where(and(inOrg(crmSequenceRuns), eq(crmSequenceRuns.crmRecordId, record.id)))
        .orderBy(desc(crmSequenceRuns.createdAt))
        .limit(1);
      if (!latest || latest.status !== "completed" || latest.subcategoryId !== record.subcategoryId) throw new NoReminderToStart();
      if (await isPersonDoNotContact(savepoint, record.personId)) throw new NoReminderToStart();
      const started = await startFollowUpsInTransaction(savepoint, {
        recordId: record.id,
        conversationId: latest.conversationId,
        triggerMessageId: record.latestInboundMessageId!,
        expectedContextVersion: record.contextVersion,
        actorType: "ai",
        actorRef: source.actorRef,
      });
      const run = started.sequenceRun?.run;
      if (!run || run.status !== "active") throw new NoReminderToStart();
      const [reminder] = await savepoint.select({ id: crmSequenceStepRuns.id })
        .from(crmSequenceStepRuns)
        .innerJoin(crmSequenceSteps, eq(crmSequenceSteps.id, crmSequenceStepRuns.sequenceStepId))
        .where(and(
          eq(crmSequenceStepRuns.sequenceRunId, run.id),
          eq(crmSequenceStepRuns.status, "scheduled"),
          eq(crmSequenceSteps.timing, "before_meeting"),
        ))
        .limit(1);
      if (!reminder) throw new NoReminderToStart();
    });
  } catch (error) {
    if (error instanceof NoReminderToStart) return;
    console.warn(`[crm-meetings] record ${record.id}: reminders were not restarted: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Moves a meeting to new times (a reschedule); steps timed before the meeting follow its start. */
async function moveMeetingInTransaction(
  tx: CrmTransaction,
  record: CrmRecord,
  input: { meetingId: string; startAt: Date; endAt: Date; startChanged: boolean; set?: Partial<typeof crmMeetings.$inferInsert> },
): Promise<void> {
  await tx
    .update(crmMeetings)
    .set({ ...input.set, startAt: input.startAt, endAt: input.endAt, updatedAt: new Date() })
    .where(and(inOrg(crmMeetings), eq(crmMeetings.id, input.meetingId)));
  if (input.startChanged) await rescheduleMeetingStepsInTransaction(tx, record.id, input.startAt);
}

/**
 * Cancels the meeting; a record at Meeting Booked with no other open meeting
 * ahead goes back to Meeting Requested.
 */
async function cancelMeetingInTransaction(
  tx: CrmTransaction,
  record: CrmRecord,
  meetingId: string,
  meetings: readonly MeetingRow[],
  options: MeetingEventOptions,
  source: MeetingSource,
): Promise<{ stageMoved: boolean }> {
  const now = new Date();
  await tx
    .update(crmMeetings)
    .set({ status: "cancelled", cancelledAt: now, updatedAt: now })
    .where(and(inOrg(crmMeetings), eq(crmMeetings.id, meetingId)));
  await rescheduleMeetingStepsInTransaction(tx, record.id, null);

  const stillBooked = meetings.some((meeting) => meeting.id !== meetingId && isOpenMeeting(meeting) && meeting.endAt.getTime() > now.getTime());
  const booked = await stageByKey(tx, record.pipelineId, MEETING_STAGE_KEYS.booked);
  if (!options.moveStage || stillBooked || !booked || record.subcategoryId !== booked.id) return { stageMoved: false };
  const requested = await stageByKey(tx, record.pipelineId, MEETING_STAGE_KEYS.requested);
  if (!requested) return { stageMoved: false };
  const cancelledAt = meetings.find((meeting) => meeting.id === meetingId)?.startAt ?? null;
  const move = await tryMoveStage(tx, record, requested, { note: options.note ?? bookingNote("cancelled", cancelledAt, source.via), source: "integration", actorRef: source.actorRef, next: options.next });
  return { stageMoved: move.moved };
}

// --- Cal.com events --------------------------------------------------------------

async function applyBooked(tx: CrmTransaction, record: CrmRecord, event: CalcomBookingEvent, options: MeetingEventOptions = WEBHOOK_EVENT): Promise<CrmMeetingEventResult> {
  const result = (action: CrmMeetingEventResult["action"], stageMoved = false): CrmMeetingEventResult => ({ recordId: record.id, action, stageMoved });
  if (!event.startTime) return result("ignored");
  const startAt = event.startTime;
  const endAt = event.endTime && event.endTime.getTime() > startAt.getTime() ? event.endTime : new Date(startAt.getTime() + DEFAULT_MEETING_MS);
  const decision = bookedDecision({ uid: event.uid, rescheduleUid: event.rescheduleUid, startAt, endAt }, await meetingsOf(tx, record.id), new Date());

  if (decision.action === "none") return result("ignored");
  if (decision.action === "update") {
    // A meeting first read from a calendar becomes Cal.com's once its booking arrives.
    const set = event.uid ? { providerBookingUid: event.uid, provider: "calcom" as const } : {};
    await moveMeetingInTransaction(tx, record, { meetingId: decision.meetingId, startAt, endAt, startChanged: decision.startChanged, set });
    return result("rescheduled");
  }
  const booked = await bookMeetingInTransaction(tx, record, { provider: "calcom", providerBookingUid: event.uid, startAt, endAt }, options, CALCOM);
  // The uid is already held (a concurrent delivery got there first).
  if (!booked) return result("ignored");
  return result("booked", booked.stageMoved);
}

async function applyCancelled(tx: CrmTransaction, record: CrmRecord, event: CalcomBookingEvent, options: MeetingEventOptions = WEBHOOK_EVENT): Promise<CrmMeetingEventResult> {
  const meetings = await meetingsOf(tx, record.id);
  const meetingId = cancelledMeetingId({ uid: event.uid, startAt: event.startTime }, meetings);
  if (!meetingId) return { recordId: record.id, action: "ignored", stageMoved: false };
  const { stageMoved } = await cancelMeetingInTransaction(tx, record, meetingId, meetings, options, CALCOM);
  return { recordId: record.id, action: "cancelled", stageMoved };
}

/**
 * One Cal.com booking event against the CRM. Runs inside the organization's
 * scope (the webhook's). Idempotent: the record is locked and its meetings
 * read FOR UPDATE, so a retried delivery finds its own work done.
 */
export async function handleCrmMeetingEvent(event: CalcomBookingEvent): Promise<CrmMeetingEventResult> {
  const recordId = await matchCrmRecordForBooking(event);
  if (!recordId) return { recordId: null, action: "unmatched", stageMoved: false };
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, recordId);
    return event.kind === "booked" ? applyBooked(tx, record, event) : applyCancelled(tx, record, event);
  });
}

/**
 * A booking AgentSDR made through Cal.com's API for this record (a draft's
 * meeting, calendar.server.ts): the meeting is recorded (or moved, or
 * cancelled) at once, so Cal.com's own webhook for it finds the work done,
 * but the stage is left for `moveRecordAfterSentMeeting`.
 */
export async function recordOwnCalcomBooking(recordId: string, event: CalcomBookingEvent): Promise<CrmMeetingEventResult> {
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, recordId);
    const options: MeetingEventOptions = { moveStage: false, next: "follow_up" };
    return event.kind === "booked" ? applyBooked(tx, record, event, options) : applyCancelled(tx, record, event, options);
  });
}

// --- calendar events --------------------------------------------------------------

export type CalendarMeetingResult = {
  action: CalendarEventDecision["action"];
  /** The meeting the event now stands for (null when none). */
  meetingId: string | null;
  stageMoved: boolean;
};

/**
 * One event on a connected Google or Outlook calendar against the record it was matched
 * to (src/lib/meetings/matching.ts), through the same core as a Cal.com
 * booking: a new event books a meeting and moves the record to Meeting
 * Booked; a moved one reschedules it; a cancelled one (or every outside
 * attendee declining) cancels it and moves the record back. A Cal.com
 * meeting at about the same time is linked instead of doubled, and Cal.com's
 * webhook keeps governing it. Runs in the caller's transaction, with the
 * record locked here.
 */
export async function applyCalendarEventToRecordInTransaction(
  tx: CrmTransaction,
  recordId: string,
  event: { provider: CalendarProvider; calendarEventId: string; live: boolean; startAt: Date; endAt: Date },
): Promise<CalendarMeetingResult> {
  const record = await lockCrmRecord(tx, recordId);
  const meetings = await meetingsOf(tx, record.id);
  const endAt = event.endAt.getTime() > event.startAt.getTime() ? event.endAt : new Date(event.startAt.getTime() + DEFAULT_MEETING_MS);
  const decision = calendarEventDecision({ id: event.calendarEventId, live: event.live, startAt: event.startAt, endAt }, meetings);
  const now = new Date();
  switch (decision.action) {
    case "none": {
      const linked = meetings.find((meeting) => meeting.calendarEventId === event.calendarEventId);
      return { action: "none", meetingId: linked?.id ?? null, stageMoved: false };
    }
    case "link":
      await tx
        .update(crmMeetings)
        .set({ calendarEventId: event.calendarEventId, updatedAt: now })
        .where(and(inOrg(crmMeetings), eq(crmMeetings.id, decision.meetingId)));
      return { action: "link", meetingId: decision.meetingId, stageMoved: false };
    case "unlink":
      await tx
        .update(crmMeetings)
        .set({ calendarEventId: null, updatedAt: now })
        .where(and(inOrg(crmMeetings), eq(crmMeetings.id, decision.meetingId)));
      return { action: "unlink", meetingId: null, stageMoved: false };
    case "update":
      await moveMeetingInTransaction(tx, record, { meetingId: decision.meetingId, startAt: event.startAt, endAt, startChanged: decision.startChanged });
      return { action: "update", meetingId: decision.meetingId, stageMoved: false };
    case "reopen":
      // Answered "Rescheduled", and now the event moved: the meeting is open again at its new time.
      await tx
        .update(crmMeetings)
        .set({ status: "booked", cancelledAt: null, answer: null, updatedAt: now })
        .where(and(inOrg(crmMeetings), eq(crmMeetings.id, decision.meetingId)));
      await moveMeetingInTransaction(tx, record, { meetingId: decision.meetingId, startAt: event.startAt, endAt, startChanged: true });
      return { action: "update", meetingId: decision.meetingId, stageMoved: false };
    case "cancel": {
      const { stageMoved } = await cancelMeetingInTransaction(tx, record, decision.meetingId, meetings, WEBHOOK_EVENT, calendarSource(event.provider));
      return { action: "cancel", meetingId: decision.meetingId, stageMoved };
    }
    case "insert": {
      const booked = await bookMeetingInTransaction(
        tx,
        record,
        { provider: event.provider, calendarEventId: event.calendarEventId, startAt: event.startAt, endAt },
        WEBHOOK_EVENT,
        calendarSource(event.provider),
      );
      if (booked) return { action: "insert", meetingId: booked.meetingId, stageMoved: booked.stageMoved };
      // Another sync recorded this event's meeting first.
      const [existing] = await tx
        .select({ id: crmMeetings.id })
        .from(crmMeetings)
        .where(and(inOrg(crmMeetings), eq(crmMeetings.calendarEventId, event.calendarEventId)))
        .limit(1);
      return { action: "none", meetingId: existing?.id ?? null, stageMoved: false };
    }
  }
}

/**
 * After the message that booked, moved or cancelled a meeting went out: a
 * booking moves the record to Meeting Booked, a cancellation from there back
 * to Meeting Requested — with that stage's follow-ups (reminders before the
 * meeting), not another reply, since the sent message was the reply.
 */
export async function moveRecordAfterSentMeeting(recordId: string, kind: "booked" | "cancelled", startAt: Date | null): Promise<boolean> {
  return withCrmTransaction(async (tx) => {
    const record = await lockCrmRecord(tx, recordId);
    if (kind === "booked") {
      const target = await stageByKey(tx, record.pipelineId, MEETING_STAGE_KEYS.booked);
      const current = { categoryKey: record.categoryKey, subcategoryId: record.subcategoryId, stageRank: await stageRankOf(tx, record.subcategoryId) };
      if (!target || !bookingMovesStage(current, target)) return false;
      const note = startAt ? `Booked a meeting for ${startAt.toISOString()} in our reply (Cal.com)` : "Booked a meeting in our reply (Cal.com)";
      return (await tryMoveStage(tx, record, target, { note, source: "integration", actorRef: "Cal.com", next: "follow_up" })).moved;
    }
    const booked = await stageByKey(tx, record.pipelineId, MEETING_STAGE_KEYS.booked);
    if (!booked || record.subcategoryId !== booked.id) return false;
    const stillBooked = (await meetingsOf(tx, record.id)).some((meeting) => isOpenMeeting(meeting) && meeting.endAt.getTime() > Date.now());
    if (stillBooked) return false;
    const requested = await stageByKey(tx, record.pipelineId, MEETING_STAGE_KEYS.requested);
    if (!requested) return false;
    return (await tryMoveStage(tx, record, requested, { note: "Cancelled the meeting in our reply (Cal.com)", source: "integration", actorRef: "Cal.com", next: "follow_up" })).moved;
  });
}

/** The record's open meeting still ahead, with its Cal.com booking: what a reschedule or cancel acts on. */
export async function openMeetingAheadInTransaction(tx: CrmTransaction, recordId: string, now: Date = new Date()) {
  const [meeting] = await tx
    .select({ id: crmMeetings.id, providerBookingUid: crmMeetings.providerBookingUid, startAt: crmMeetings.startAt, endAt: crmMeetings.endAt })
    .from(crmMeetings)
    .where(and(
      inOrg(crmMeetings),
      eq(crmMeetings.crmRecordId, recordId),
      eq(crmMeetings.status, "booked"),
      isNull(crmMeetings.outcome),
      gt(crmMeetings.endAt, now),
    ))
    .orderBy(desc(crmMeetings.startAt))
    .limit(1);
  return meeting ?? null;
}

/**
 * A lead met only through a meeting (no reply, no stage yet) is put at
 * Meeting Booked — also when the meeting is already over: it then waits in
 * Needs an answer, and the answer moves it (meetingAnswer.ts). A record that already has a
 * stage keeps it — the booking core moves it as it moves any lead. Skipped
 * when the pipeline has no such stage. Runs in the caller's transaction.
 */
export async function stageMeetingOnlyRecordInTransaction(
  tx: CrmTransaction,
  recordId: string,
  meeting: { endAt: Date },
  actor: { actorType: "integration" | "human"; actorRef: string },
  now: Date = new Date(),
): Promise<boolean> {
  const record = await lockCrmRecord(tx, recordId);
  if (record.categoryKey || record.subcategoryId || record.latestInboundMessageId) return false;
  // Meeting Booked even when the meeting is over: the stage moves on only when a person says what happened (meetingAnswer.ts).
  const stage = await stageByKey(tx, record.pipelineId, MEETING_STAGE_KEYS.booked);
  if (!stage) return false;
  const reason = meeting.endAt.getTime() <= now.getTime() ? `Had a meeting with us (${actor.actorRef})` : `A meeting is booked with us (${actor.actorRef})`;
  try {
    await tx.transaction((savepoint) =>
      setStageWithoutReplyInTransaction(savepoint, record, {
        categoryKey: stage.categoryKey as CrmCategoryKey,
        subcategoryId: stage.id,
        doNotContact: false,
        source: actor.actorType === "human" ? "human" : "integration",
        actorType: actor.actorType,
        actorRef: actor.actorRef,
        reason,
        doNotContactReason: "",
        eventMeta: { via: "meeting" },
        interruptReason: "stage_set_from_meeting",
        workflowReason: reason,
      }),
    );
    return true;
  } catch (error) {
    console.warn(`[crm-meetings] record ${record.id}: meeting stage skipped: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** A record's meetings, newest first, for its page. */
export async function listRecordMeetings(recordId: string) {
  return db
    .select({
      id: crmMeetings.id,
      provider: crmMeetings.provider,
      status: crmMeetings.status,
      startAt: crmMeetings.startAt,
      endAt: crmMeetings.endAt,
      bookedAt: crmMeetings.bookedAt,
      cancelledAt: crmMeetings.cancelledAt,
      outcome: crmMeetings.outcome,
      outcomeAt: crmMeetings.outcomeAt,
      outcomeBy: crmMeetings.outcomeBy,
    })
    .from(crmMeetings)
    .where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, recordId)))
    .orderBy(desc(crmMeetings.startAt));
}
