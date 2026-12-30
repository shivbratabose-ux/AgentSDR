import "server-only";

/**
 * What every calendar sync does with an event it read (calendarSync.ts for
 * Google, outlookSync.ts for Outlook): keep it in `calendar_events`, match it
 * to its lead (matching.ts) and join it with its Fathom recording.
 */
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { erasedAmong } from "@/lib/privacy/erased.server";
import { withoutErased } from "@/lib/privacy/rules";
import type { MemberConnection } from "./connections";
import { processCalendarEvent } from "./matching";
import { attachRecordingsToEvent } from "./recordingEvents";
import { isHistoricalEvent, type ParsedCalendarEvent } from "./rules";
import { calendarEvents } from "./schema";

/** Stores one event; returns its row id, or null for a deletion of an event never stored. */
async function storeEvent(connection: MemberConnection, parsed: ParsedCalendarEvent): Promise<string | null> {
  if (!parsed.startAt || !parsed.endAt) {
    // A cancelled instance Google sends without its times: only an event we hold can be cancelled.
    const [existing] = await db
      .update(calendarEvents)
      .set({ status: "cancelled", googleUpdatedAt: parsed.googleUpdatedAt, updatedAt: new Date() })
      .where(and(inOrg(calendarEvents), eq(calendarEvents.connectionId, connection.id), eq(calendarEvents.googleEventId, parsed.googleEventId)))
      .returning({ id: calendarEvents.id });
    return existing?.id ?? null;
  }
  const values = {
    icalUid: parsed.icalUid,
    title: parsed.title,
    startAt: parsed.startAt,
    endAt: parsed.endAt,
    allDay: parsed.allDay,
    status: parsed.status,
    organizerEmail: parsed.organizerEmail,
    attendees: parsed.attendees,
    externalEmails: parsed.externalEmails,
    meetingUrl: parsed.meetingUrl,
    htmlLink: parsed.htmlLink,
    googleUpdatedAt: parsed.googleUpdatedAt,
    historical: isHistoricalEvent(parsed.endAt, connection.connectedAt),
  };
  const [row] = await db
    .insert(calendarEvents)
    .values({ organizationId: currentOrganizationId(), connectionId: connection.id, googleEventId: parsed.googleEventId, ...values })
    .onConflictDoUpdate({
      target: [calendarEvents.connectionId, calendarEvents.googleEventId],
      set: { ...values, updatedAt: new Date() },
    })
    .returning({ id: calendarEvents.id });
  return row.id;
}

/** Stores the event and applies it to the CRM. Returns its row id; null when there was nothing to store. */
export async function applyCalendarEvent(connection: MemberConnection, read: ParsedCalendarEvent): Promise<string | null> {
  const erased = await erasedAmong({ emails: [read.organizerEmail, ...read.externalEmails, ...read.attendees.map((attendee) => attendee.email)] });
  const parsed = withoutErased(read, new Set([...erased].map((email) => email.trim().toLowerCase())));
  if (!parsed) return null;
  const eventId = await storeEvent(connection, parsed);
  if (!eventId) return null;
  await processCalendarEvent(eventId);
  // A Fathom recording of this meeting that has no event yet (recordingEvents.ts): the log shows it once.
  await attachRecordingsToEvent(eventId).catch((error) => {
    console.warn(`[meetings] event ${eventId}: recordings not linked: ${error instanceof Error ? error.message : String(error)}`);
  });
  return eventId;
}
