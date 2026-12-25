import "server-only";

/**
 * A synced calendar event finds its lead (docs/crm/meetings-integrations-plan.md,
 * "Matching"). An event with at least one outside attendee who has not
 * declined belongs to the person with an outside attendee's email, else to
 * anyone at an outside attendee's (non-free) company domain — preferring one
 * who already has a CRM record.
 *
 * - Found, not historical: the person's record (any pipeline; created like a
 *   call-only record when missing) gets the meeting through the same core as
 *   a Cal.com booking (applyCalendarEventToRecordInTransaction,
 *   src/lib/crm/meetings.ts): booked / rescheduled / cancelled, the stage
 *   moving with it.
 * - Found, historical (ended before the calendar was connected): the event
 *   only remembers the person. Nothing moves.
 * - Not found: the event waits in "Not in the CRM yet" (`review_state =
 *   'pending'`) for Add as lead or Ignore.
 *
 * The same meeting on two connected calendars (two of the team invited) is
 * one meeting: the second event points at the first one's meeting and
 * leaves it to that event to keep current.
 *
 * Runs inside the organization's scope (the sync's or the route's).
 */
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { applyCalendarEventToRecordInTransaction, stageMeetingOnlyRecordInTransaction } from "@/lib/crm/meetings";
import { findPeopleCrmRecord, getOrCreateCrmRecordForCall } from "@/lib/crm/records";
import { CrmConflictError, CrmNotFoundError, withCrmTransaction } from "@/lib/crm/repository";
import { crmMeetings } from "@/lib/crm/schema";
import { upsertPerson } from "@/lib/leads/records";
import { companies, people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { nameToFill } from "./fathomRules";
import { hasLiveExternalAttendee, isFreeMailDomain, emailDomain, matchableDomains, normalizeMeetingEmail, pickMatchedPerson, type MatchCandidate } from "./rules";
import { calendarEvents, memberConnections } from "./schema";
import { CALENDAR_PROVIDER_LABEL, isCalendarProvider, type CalendarProvider } from "./types";

export type CalendarEventRow = typeof calendarEvents.$inferSelect;

export type CalendarMatchOutcome =
  /** No one from outside the team: not a lead meeting. */
  | "internal"
  /** Nobody in AgentSDR: waits in "Not in the CRM yet". */
  | "pending"
  /** Matched, but it ended before the calendar was connected: reference only. */
  | "historical"
  /** Matched; the lead's meetings follow it. */
  | "meeting"
  /** Matched, but there is nothing to do (a cancelled event that never was a meeting). */
  | "matched";

const MAX_DOMAIN_CANDIDATES = 200;

/** Candidates in the given order, flagging the one whose record findPeopleCrmRecord would pick. */
async function candidatesOf(personIds: string[]): Promise<MatchCandidate[]> {
  if (!personIds.length) return [];
  const record = await findPeopleCrmRecord(db, personIds);
  return personIds.map((personId) => ({ personId, hasRecord: record?.personId === personId }));
}

/** The person outside attendees with these emails belong to; null when nobody is in AgentSDR. */
export async function matchPersonForEmails(externalEmails: readonly string[]): Promise<string | null> {
  if (!externalEmails.length) return null;
  const byEmail = await db
    .select({ id: people.id })
    .from(people)
    .where(and(inOrg(people), isNotNull(people.email), inArray(sql`lower(${people.email})`, [...externalEmails])))
    .orderBy(asc(people.createdAt));
  const emailCandidates = await candidatesOf(byEmail.map((row) => row.id));
  if (emailCandidates.length) return pickMatchedPerson(emailCandidates, [])?.personId ?? null;

  const domains = matchableDomains(externalEmails);
  if (!domains.length) return null;
  const byDomain = await db
    .select({ id: people.id })
    .from(people)
    .where(and(
      inOrg(people),
      or(
        inArray(sql`split_part(lower(${people.email}), '@', 2)`, domains),
        inArray(people.companyId, db.select({ id: companies.id }).from(companies).where(and(inOrg(companies), inArray(companies.domain, domains)))),
      ),
    ))
    .orderBy(asc(people.createdAt))
    .limit(MAX_DOMAIN_CANDIDATES);
  return pickMatchedPerson([], await candidatesOf(byDomain.map((row) => row.id)))?.personId ?? null;
}

/**
 * People met in a meeting who are in AgentSDR with no name (or only their
 * email as one) take the name the meeting gives them: a calendar attendee's
 * displayName, a Fathom invitee's name. Never overwrites a real name.
 */
export async function fillMissingPersonNames(attendees: readonly { email: string; name: string | null }[]): Promise<number> {
  const named = new Map<string, string>();
  for (const attendee of attendees) {
    const email = normalizeMeetingEmail(attendee.email);
    const name = attendee.name?.trim();
    if (email && name && !name.includes("@") && !named.has(email)) named.set(email, name);
  }
  if (!named.size) return 0;
  const rows = await db
    .select({ id: people.id, email: people.email, fullName: people.fullName, firstName: people.firstName, lastName: people.lastName })
    .from(people)
    .where(and(
      inOrg(people),
      inArray(sql`lower(${people.email})`, [...named.keys()]),
      or(isNull(people.fullName), sql`lower(trim(${people.fullName})) = lower(trim(${people.email}))`),
    ));
  let filled = 0;
  for (const row of rows) {
    const name = nameToFill(row, named.get(row.email?.trim().toLowerCase() ?? ""));
    if (!name) continue;
    const [first, ...rest] = name.split(/\s+/);
    await db
      .update(people)
      .set({
        fullName: name,
        ...(row.firstName ? {} : { firstName: first }),
        ...(row.lastName || !rest.length ? {} : { lastName: rest.join(" ") }),
        updatedAt: new Date(),
      })
      .where(and(inOrg(people), eq(people.id, row.id), or(isNull(people.fullName), sql`lower(trim(${people.fullName})) = lower(trim(${people.email}))`)));
    filled++;
  }
  return filled;
}

async function loadEvent(eventId: string): Promise<CalendarEventRow | null> {
  const [row] = await db
    .select()
    .from(calendarEvents)
    .where(and(inOrg(calendarEvents), eq(calendarEvents.id, eventId)))
    .limit(1);
  return row ?? null;
}

/** Which calendar service the event was read from. */
async function calendarProviderOf(event: Pick<CalendarEventRow, "connectionId">): Promise<CalendarProvider> {
  const [row] = await db
    .select({ provider: memberConnections.provider })
    .from(memberConnections)
    .where(and(inOrg(memberConnections), eq(memberConnections.id, event.connectionId)))
    .limit(1);
  return isCalendarProvider(row?.provider) ? row.provider : "google_calendar";
}

/** Whether the event is (still) a meeting with someone outside the team. */
export function isLiveLeadEvent(event: Pick<CalendarEventRow, "status" | "attendees" | "externalEmails">): boolean {
  if (event.status === "cancelled" || !event.externalEmails.length) return false;
  const external = new Set(event.externalEmails);
  return hasLiveExternalAttendee(event.attendees.filter((attendee) => external.has(attendee.email.toLowerCase())));
}

/** A pending review settles once the event is matched or stops being a lead meeting; ignored / added stay. */
function settledReviewState(current: CalendarEventRow["reviewState"]): CalendarEventRow["reviewState"] {
  return current === "pending" ? "none" : current;
}

async function updateEvent(eventId: string, set: Partial<typeof calendarEvents.$inferInsert>) {
  await db
    .update(calendarEvents)
    .set({ ...set, updatedAt: new Date() })
    .where(and(inOrg(calendarEvents), eq(calendarEvents.id, eventId)));
}

/**
 * Matches one synced event and applies it to the lead's meetings. Idempotent:
 * re-running it changes nothing. `recordId`: the record a person linked the
 * meeting to (the meetings log), used when the event has no meeting yet in
 * place of the person's record in any pipeline.
 */
export async function processCalendarEvent(eventId: string, options: { recordId?: string } = {}): Promise<CalendarMatchOutcome> {
  const event = await loadEvent(eventId);
  if (!event) throw new CrmNotFoundError("Calendar event", eventId);
  const live = isLiveLeadEvent(event);

  // An all-day entry (a trip, a conference) is not a meeting to show up to.
  if ((!event.externalEmails.length || event.allDay) && !event.crmMeetingId) {
    if (event.reviewState === "pending") await updateEvent(event.id, { reviewState: "none" });
    return "internal";
  }

  const personId = event.personId ?? (await matchPersonForEmails(event.externalEmails));
  if (!personId && !event.crmMeetingId) {
    const reviewState = live ? (event.reviewState === "none" ? "pending" : event.reviewState) : settledReviewState(event.reviewState);
    if (reviewState !== event.reviewState) await updateEvent(event.id, { reviewState });
    return "pending";
  }

  if (personId) {
    const external = new Set(event.externalEmails);
    await fillMissingPersonNames(event.attendees.filter((attendee) => external.has(attendee.email.toLowerCase()))).catch((error) => {
      console.warn(`[meetings] event ${event.id}: names not filled: ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  if (event.historical) {
    await updateEvent(event.id, { personId, reviewState: settledReviewState(event.reviewState) });
    return "historical";
  }

  // A cancelled event that never became a meeting creates nothing (no record for it either).
  if (!live && !event.crmMeetingId) {
    await updateEvent(event.id, { personId, reviewState: settledReviewState(event.reviewState) });
    return "matched";
  }

  const provider = await calendarProviderOf(event);
  const actorRef = CALENDAR_PROVIDER_LABEL[provider];
  return withCrmTransaction(async (tx) => {
    // The same meeting already recorded from a colleague's calendar.
    const [sibling] = await tx
      .select({ crmMeetingId: calendarEvents.crmMeetingId })
      .from(calendarEvents)
      .innerJoin(crmMeetings, and(eq(crmMeetings.id, calendarEvents.crmMeetingId), eq(crmMeetings.calendarEventId, calendarEvents.id)))
      .where(and(
        inOrg(calendarEvents),
        ne(calendarEvents.id, event.id),
        or(
          eq(calendarEvents.googleEventId, event.googleEventId),
          event.icalUid ? and(eq(calendarEvents.icalUid, event.icalUid), eq(calendarEvents.startAt, event.startAt)) : undefined,
        ),
      ))
      .limit(1);
    const ownsMeeting = event.crmMeetingId
      ? Boolean((await tx.select({ id: crmMeetings.id }).from(crmMeetings).where(and(inOrg(crmMeetings), eq(crmMeetings.calendarEventId, event.id))).limit(1))[0])
      : false;
    if (sibling?.crmMeetingId && !ownsMeeting) {
      await tx
        .update(calendarEvents)
        .set({ personId, crmMeetingId: sibling.crmMeetingId, reviewState: settledReviewState(event.reviewState), updatedAt: new Date() })
        .where(and(inOrg(calendarEvents), eq(calendarEvents.id, event.id)));
      return "meeting" as const;
    }

    let recordId: string | null = null;
    if (event.crmMeetingId) {
      const [meeting] = await tx
        .select({ recordId: crmMeetings.crmRecordId })
        .from(crmMeetings)
        .where(and(inOrg(crmMeetings), eq(crmMeetings.id, event.crmMeetingId)))
        .limit(1);
      recordId = meeting?.recordId ?? null;
    }
    if (!recordId && options.recordId && live) recordId = options.recordId;
    if (!recordId) {
      if (!live || !personId) {
        await tx
          .update(calendarEvents)
          .set({ personId, crmMeetingId: null, reviewState: settledReviewState(event.reviewState), updatedAt: new Date() })
          .where(and(inOrg(calendarEvents), eq(calendarEvents.id, event.id)));
        return "matched" as const;
      }
      const { record } = await getOrCreateCrmRecordForCall(tx, {
        personId,
        cause: "first_meeting",
        actorType: "integration",
        actorRef,
      });
      recordId = record.id;
    }
    // A lead met only through this meeting gets onto the meeting ladder; a staged one keeps its stage.
    if (live) await stageMeetingOnlyRecordInTransaction(tx, recordId, { endAt: event.endAt }, { actorType: "integration", actorRef });

    const result = await applyCalendarEventToRecordInTransaction(tx, recordId, {
      provider,
      calendarEventId: event.id,
      live,
      startAt: event.startAt,
      endAt: event.endAt,
    });
    await tx
      .update(calendarEvents)
      .set({ personId: personId ?? event.personId, crmMeetingId: result.meetingId, reviewState: settledReviewState(event.reviewState), updatedAt: new Date() })
      .where(and(inOrg(calendarEvents), eq(calendarEvents.id, event.id)));
    return "meeting" as const;
  });
}

/** The first outside attendee of the event, as "Add as lead" creates them. */
function firstExternalAttendee(event: CalendarEventRow): { email: string; name: string | null } | null {
  const external = new Set(event.externalEmails);
  const attendee = event.attendees.find((candidate) => external.has(candidate.email.toLowerCase()));
  if (attendee) return { email: attendee.email.toLowerCase(), name: attendee.name };
  const email = event.externalEmails[0];
  return email ? { email, name: null } : null;
}

/**
 * "Add as lead": the event's first outside attendee becomes a Person (with
 * their company, unless it is a free-mail address) and a CRM record, and the
 * event is matched again — so a meeting ahead becomes the lead's meeting.
 */
export async function addCalendarEventAttendeeAsLead(eventId: string, actorRef: string): Promise<{ personId: string; recordId: string }> {
  const event = await loadEvent(eventId);
  if (!event) throw new CrmNotFoundError("Calendar event", eventId);
  const attendee = firstExternalAttendee(event);
  if (!attendee) throw new CrmConflictError("This meeting has nobody from outside the team to add");
  const domain = emailDomain(attendee.email);
  const provider = await calendarProviderOf(event);

  const created = await withCrmTransaction(async (tx) => {
    const person = await upsertPerson(tx, {
      email: attendee.email,
      fullName: attendee.name,
      company: domain && !isFreeMailDomain(domain) ? { domain } : null,
      source: provider,
    });
    const { record } = await getOrCreateCrmRecordForCall(tx, {
      personId: person.id,
      cause: "first_meeting",
      actorType: "human",
      actorRef,
    });
    await tx
      .update(calendarEvents)
      .set({ personId: person.id, reviewState: "added", updatedAt: new Date() })
      .where(and(inOrg(calendarEvents), eq(calendarEvents.id, event.id)));
    return { personId: person.id, recordId: record.id };
  });
  await processCalendarEvent(event.id);
  return created;
}

/** "Ignore": the event leaves "Not in the CRM yet" and is never matched again unless someone adds the person. */
export async function ignoreCalendarEvent(eventId: string): Promise<void> {
  const event = await loadEvent(eventId);
  if (!event) throw new CrmNotFoundError("Calendar event", eventId);
  await updateEvent(event.id, { reviewState: "ignored" });
}
