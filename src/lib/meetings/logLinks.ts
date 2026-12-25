import "server-only";

/**
 * Link to lead / Unlink, from the meetings log (docs/crm/meetings-log-plan.md).
 *
 * Link (`{ recordId }`, or `{ create }`: a new person + company + record from
 * an attendee):
 * - a calendar meeting: every teammate's copy of the event gets the person
 *   (review_state 'added'); one that is not history becomes that record's
 *   CRM meeting exactly as matching makes one (processCalendarEvent with the
 *   record: booked, the stage moving to Meeting Booked); a meeting it already
 *   stood for on another lead is first undone as Unlink does;
 * - every recording of the meeting joins the record (recordings.ts
 *   linkRecordingToRecord: history event once, "Did they show up?" answered,
 *   action items as tasks when not history);
 * - notes written without this lead are written again with it, in the
 *   background.
 * A Cal.com booking (`mt:`) stays on the lead it was booked by.
 *
 * Unlink: the event copies lose the person (review_state 'pending', back in
 * "Not in the CRM yet"), a Google meeting made from them is cancelled like
 * a cancelled event (the stage goes back as for a cancellation) and let go
 * of the event, a Cal.com meeting it was joined to is let go, and its
 * recordings leave the lead. Refused once the meeting's outcome is answered.
 * What was written on the lead's history stays (crm_events is append-only).
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { applyCalendarEventToRecordInTransaction } from "@/lib/crm/meetings";
import { getOrCreateCrmRecordForCall } from "@/lib/crm/records";
import { CrmConflictError, CrmNotFoundError, withCrmTransaction } from "@/lib/crm/repository";
import { crmMeetings, crmRecords } from "@/lib/crm/schema";
import { upsertPerson } from "@/lib/leads/records";
import { inOrg } from "@/lib/tenancy/scope";
import { getMeetingLogEntry } from "./log";
import type { MeetingEntryRef } from "./logRules";
import { processCalendarEvent } from "./matching";
import { requestRecordingNotes, wantsNotesAfterLink } from "./notes";
import { linkRecordingToRecord, unlinkRecording } from "./recordings";
import { emailDomain, isFreeMailDomain } from "./rules";
import { calendarEvents, callRecordings } from "./schema";
import { isCalendarProvider, type MeetingLinkRequest, type MeetingLogEntry } from "./types";

type EventRow = typeof calendarEvents.$inferSelect;
type MeetingRow = typeof crmMeetings.$inferSelect;

/** Every teammate's copy of the meeting this event is (same iCalUID, else Google id, and start). */
async function eventGroup(eventId: string): Promise<EventRow[]> {
  const [event] = await db.select().from(calendarEvents)
    .where(and(inOrg(calendarEvents), eq(calendarEvents.id, eventId))).limit(1);
  if (!event) throw new CrmNotFoundError("Meeting", `ev:${eventId}`);
  const key = event.icalUid ?? event.googleEventId;
  return db.select().from(calendarEvents).where(and(
    inOrg(calendarEvents),
    eq(calendarEvents.startAt, event.startAt),
    sql`coalesce(${calendarEvents.icalUid}, ${calendarEvents.googleEventId}) = ${key}`,
  ));
}

/** The CRM meetings the copies stand for: one made from a copy, or one a copy points at. */
async function groupMeetings(group: EventRow[]): Promise<MeetingRow[]> {
  const ids = group.map((event) => event.id);
  const pointed = group.map((event) => event.crmMeetingId).filter((id): id is string => Boolean(id));
  return db.select().from(crmMeetings).where(and(
    inOrg(crmMeetings),
    or(inArray(crmMeetings.calendarEventId, ids), pointed.length ? inArray(crmMeetings.id, pointed) : undefined),
  ));
}

/** Recordings of the meeting: of any copy, or of its CRM meetings. */
async function groupRecordings(group: EventRow[], meetingIds: string[]) {
  return db.select().from(callRecordings).where(and(
    inOrg(callRecordings),
    or(
      inArray(callRecordings.calendarEventId, group.map((event) => event.id)),
      meetingIds.length ? inArray(callRecordings.crmMeetingId, meetingIds) : undefined,
    ),
  ));
}

async function recordFor(request: MeetingLinkRequest, actorRef: string): Promise<{ id: string; personId: string }> {
  if ("recordId" in request) {
    const [record] = await db.select({ id: crmRecords.id, personId: crmRecords.personId }).from(crmRecords)
      .where(and(inOrg(crmRecords), eq(crmRecords.id, request.recordId))).limit(1);
    if (!record) throw new CrmNotFoundError("CRM record", request.recordId);
    return record;
  }
  const { email, name, company } = request.create;
  const domain = emailDomain(email);
  const companyDomain = domain && !isFreeMailDomain(domain) ? domain : null;
  return withCrmTransaction(async (tx) => {
    const person = await upsertPerson(tx, {
      email,
      fullName: name ?? null,
      company: companyDomain || company ? { domain: companyDomain, name: company ?? null } : null,
      source: "meetings_log",
    });
    const { record } = await getOrCreateCrmRecordForCall(tx, { personId: person.id, cause: "first_meeting", actorType: "human", actorRef });
    return { id: record.id, personId: record.personId };
  });
}

/** Undoes the copies' link (see the file comment). Refused once a meeting's outcome is answered. */
async function detachEventGroup(group: EventRow[]): Promise<string[]> {
  const ids = new Set(group.map((event) => event.id));
  const meetings = await groupMeetings(group);
  const answered = meetings.find((meeting) => meeting.outcome);
  if (answered) throw new CrmConflictError("Whether they showed up is already answered for this meeting, so it stays on its lead");
  for (const meeting of meetings) {
    const ownEvent = meeting.calendarEventId && ids.has(meeting.calendarEventId) ? meeting.calendarEventId : null;
    await withCrmTransaction(async (tx) => {
      if (ownEvent && isCalendarProvider(meeting.provider) && meeting.status === "booked") {
        // As if the event were cancelled: the meeting closes and the stage goes back like a cancellation.
        await applyCalendarEventToRecordInTransaction(tx, meeting.crmRecordId, {
          provider: meeting.provider,
          calendarEventId: ownEvent,
          live: false,
          startAt: meeting.startAt,
          endAt: meeting.endAt,
        });
      }
      if (ownEvent) {
        await tx.update(crmMeetings).set({ calendarEventId: null, updatedAt: new Date() })
          .where(and(inOrg(crmMeetings), eq(crmMeetings.id, meeting.id)));
      }
    });
  }
  const representative = group[0]?.id ?? null;
  for (const recording of await groupRecordings(group, meetings.map((meeting) => meeting.id))) {
    await unlinkRecording(recording.id, representative);
  }
  await db.update(calendarEvents)
    .set({ personId: null, crmMeetingId: null, reviewState: "pending", updatedAt: new Date() })
    .where(and(inOrg(calendarEvents), inArray(calendarEvents.id, [...ids])));
  return meetings.map((meeting) => meeting.id);
}

async function queueNotesForLink(recordingIds: string[], recordId: string): Promise<void> {
  if (!recordingIds.length) return;
  const rows = await db.select({ id: callRecordings.id, aiNotesStatus: callRecordings.aiNotesStatus, aiNotesRecordId: callRecordings.aiNotesRecordId })
    .from(callRecordings).where(and(inOrg(callRecordings), inArray(callRecordings.id, recordingIds)));
  for (const row of rows) {
    if (wantsNotesAfterLink(row, recordId)) await requestRecordingNotes(row.id);
  }
}

async function linkEventGroup(eventId: string, record: { id: string; personId: string }): Promise<void> {
  let group = await eventGroup(eventId);
  const meetings = await groupMeetings(group);
  if (meetings.some((meeting) => meeting.crmRecordId !== record.id)) {
    await detachEventGroup(group);
    group = await eventGroup(eventId);
  }
  await db.update(calendarEvents)
    .set({ personId: record.personId, reviewState: "added", updatedAt: new Date() })
    .where(and(inOrg(calendarEvents), inArray(calendarEvents.id, group.map((event) => event.id))));

  // Not history: the record's CRM meeting, as matching makes it (from the copy that stands for it, if one does).
  const owner = group.find((event) => event.crmMeetingId) ?? group.find((event) => event.status !== "cancelled") ?? group[0]!;
  if (!owner.historical) await processCalendarEvent(owner.id, { recordId: record.id });
  const [current] = await db.select({ crmMeetingId: calendarEvents.crmMeetingId }).from(calendarEvents)
    .where(and(inOrg(calendarEvents), eq(calendarEvents.id, owner.id))).limit(1);
  const meetingId = current?.crmMeetingId ?? null;
  if (meetingId) {
    await db.update(calendarEvents).set({ crmMeetingId: meetingId, updatedAt: new Date() })
      .where(and(inOrg(calendarEvents), inArray(calendarEvents.id, group.map((event) => event.id))));
  }
  const [meeting] = meetingId
    ? await db.select().from(crmMeetings).where(and(inOrg(crmMeetings), eq(crmMeetings.id, meetingId))).limit(1)
    : [];

  const recordings = await groupRecordings(group, meeting ? [meeting.id] : []);
  for (const recording of recordings) {
    await linkRecordingToRecord(
      recording.id,
      record.id,
      meeting ? { meetingId: meeting.id, calendarEventId: meeting.calendarEventId ?? recording.calendarEventId ?? owner.id, cancelled: meeting.status === "cancelled" } : null,
    );
  }
  await queueNotesForLink(recordings.map((recording) => recording.id), record.id);
}

/** POST /api/meetings/log/:id/link → the entry as it now reads. */
export async function linkMeetingEntry(ref: MeetingEntryRef, request: MeetingLinkRequest, actor: { actorRef: string }): Promise<MeetingLogEntry> {
  const current = await getMeetingLogEntry(ref);
  if (ref.kind === "mt") {
    const [meeting] = await db.select().from(crmMeetings).where(and(inOrg(crmMeetings), eq(crmMeetings.id, ref.id))).limit(1);
    if (!meeting) throw new CrmNotFoundError("Meeting", `mt:${ref.id}`);
    if ("recordId" in request && request.recordId === meeting.crmRecordId) return current;
    throw new CrmConflictError("A booking stays on the lead it was booked by");
  }
  const record = await recordFor(request, actor.actorRef);
  if (ref.kind === "ev") {
    await linkEventGroup(ref.id, record);
  } else {
    const [recording] = await db.select().from(callRecordings)
      .where(and(inOrg(callRecordings), eq(callRecordings.id, ref.id))).limit(1);
    if (!recording) throw new CrmNotFoundError("Meeting", `rec:${ref.id}`);
    if (recording.calendarEventId) {
      await linkEventGroup(recording.calendarEventId, record);
    } else {
      await linkRecordingToRecord(recording.id, record.id, null);
      await queueNotesForLink([recording.id], record.id);
    }
  }
  return getMeetingLogEntry(ref);
}

/** POST /api/meetings/log/:id/unlink → the entry as it now reads. */
export async function unlinkMeetingEntry(ref: MeetingEntryRef): Promise<MeetingLogEntry> {
  await getMeetingLogEntry(ref);
  if (ref.kind === "mt") throw new CrmConflictError("A booking stays on the lead it was booked by");
  if (ref.kind === "ev") {
    await detachEventGroup(await eventGroup(ref.id));
  } else {
    const [recording] = await db.select().from(callRecordings)
      .where(and(inOrg(callRecordings), eq(callRecordings.id, ref.id))).limit(1);
    if (!recording) throw new CrmNotFoundError("Meeting", `rec:${ref.id}`);
    if (recording.calendarEventId) await detachEventGroup(await eventGroup(recording.calendarEventId));
    else await unlinkRecording(recording.id);
  }
  return getMeetingLogEntry(ref);
}
