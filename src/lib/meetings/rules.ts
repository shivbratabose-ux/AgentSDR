/**
 * The decisions behind calendar meetings (docs/crm/meetings-integrations-plan.md),
 * kept pure so they can be tested: who is outside the team, what a Google
 * event says, which person it belongs to, and what it does to the lead's
 * meetings. Outlook's events are read by outlookRules.ts into the same shape.
 */
import type { CalendarEventAttendee, CalendarEventStatus } from "./schema";
import { isCalendarProvider } from "./types";

// --- emails and domains ----------------------------------------------------------

/**
 * Free-mail providers: an address there says nothing about a company, so a
 * domain match never uses them. Matched on the domain's first label, so
 * yahoo.co.in and hotmail.co.uk count too.
 */
const FREE_MAIL_NAMES = new Set([
  "gmail", "googlemail", "yahoo", "hotmail", "outlook", "icloud", "rediffmail",
  "live", "me", "proton", "protonmail", "ymail", "aol",
]);

export function normalizeMeetingEmail(value: string | null | undefined): string | null {
  const email = value?.trim().toLowerCase() ?? "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : null;
}

export function emailDomain(email: string | null | undefined): string | null {
  const normalized = normalizeMeetingEmail(email);
  return normalized ? normalized.slice(normalized.lastIndexOf("@") + 1) : null;
}

/** gmail.com, yahoo.co.in, proton.me, … — a provider's name with at most a two-part suffix. */
export function isFreeMailDomain(domain: string | null | undefined): boolean {
  const labels = domain?.trim().toLowerCase().split(".").filter(Boolean) ?? [];
  if (labels.length < 2 || labels.length > 3) return false;
  return FREE_MAIL_NAMES.has(labels[0]);
}

/**
 * The organization's own domains: the email domains of its members, except
 * free-mail ones (a member signed up with Gmail does not make every Gmail
 * user a colleague).
 */
export function internalDomainsFrom(memberEmails: readonly string[]): Set<string> {
  const domains = new Set<string>();
  for (const email of memberEmails) {
    const domain = emailDomain(email);
    if (domain && !isFreeMailDomain(domain)) domains.add(domain);
  }
  return domains;
}

/** Internal = at one of the organization's domains. Free-mail addresses are always external. */
export function isInternalEmail(email: string, internalDomains: ReadonlySet<string>): boolean {
  const domain = emailDomain(email);
  return Boolean(domain && internalDomains.has(domain));
}

/**
 * The attendees outside the team, lower-cased and unique: resources (rooms),
 * the calendar's own address and internal addresses are left out.
 */
export function externalAttendees(
  attendees: readonly CalendarEventAttendee[],
  internalDomains: ReadonlySet<string>,
  ownEmail: string | null,
): CalendarEventAttendee[] {
  const own = normalizeMeetingEmail(ownEmail);
  const seen = new Set<string>();
  const result: CalendarEventAttendee[] = [];
  for (const attendee of attendees) {
    const email = normalizeMeetingEmail(attendee.email);
    if (!email || attendee.resource || attendee.self || email === own) continue;
    if (isInternalEmail(email, internalDomains) || seen.has(email)) continue;
    seen.add(email);
    result.push({ ...attendee, email });
  }
  return result;
}

/** An event is a meeting with a lead while at least one outside attendee has not declined. */
export function hasLiveExternalAttendee(external: readonly CalendarEventAttendee[]): boolean {
  return external.some((attendee) => attendee.responseStatus !== "declined");
}

// --- Google events ---------------------------------------------------------------

/** The fields of a Google Calendar `Event` this code reads (calendar v3). */
export type GoogleEventLike = {
  id?: string | null;
  iCalUID?: string | null;
  status?: string | null;
  summary?: string | null;
  start?: { dateTime?: string | null; date?: string | null } | null;
  end?: { dateTime?: string | null; date?: string | null } | null;
  organizer?: { email?: string | null } | null;
  attendees?: {
    email?: string | null;
    displayName?: string | null;
    responseStatus?: string | null;
    organizer?: boolean | null;
    self?: boolean | null;
    resource?: boolean | null;
  }[] | null;
  hangoutLink?: string | null;
  conferenceData?: { entryPoints?: { entryPointType?: string | null; uri?: string | null }[] | null } | null;
  location?: string | null;
  htmlLink?: string | null;
  updated?: string | null;
};

export type ParsedCalendarEvent = {
  googleEventId: string;
  icalUid: string | null;
  title: string | null;
  /** Null on a cancelled instance Google sends without its times (an incremental delete). */
  startAt: Date | null;
  endAt: Date | null;
  allDay: boolean;
  status: CalendarEventStatus;
  organizerEmail: string | null;
  attendees: CalendarEventAttendee[];
  externalEmails: string[];
  meetingUrl: string | null;
  htmlLink: string | null;
  googleUpdatedAt: Date | null;
};

function parseTime(value: { dateTime?: string | null; date?: string | null } | null | undefined): { at: Date | null; allDay: boolean } {
  if (value?.dateTime) {
    const at = new Date(value.dateTime);
    return { at: Number.isNaN(at.getTime()) ? null : at, allDay: false };
  }
  if (value?.date) {
    // An all-day event: its date at 00:00 UTC is close enough to order and compare by.
    const at = new Date(`${value.date}T00:00:00Z`);
    return { at: Number.isNaN(at.getTime()) ? null : at, allDay: true };
  }
  return { at: null, allDay: false };
}

export const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/i;

/** The call link: Meet's hangoutLink, else the conference's video entry point, else a URL in the location. */
export function meetingUrlOf(event: GoogleEventLike): string | null {
  if (event.hangoutLink) return event.hangoutLink;
  const video = event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === "video" && entry.uri);
  if (video?.uri) return video.uri;
  const inLocation = event.location?.match(URL_IN_TEXT)?.[0];
  return inLocation ?? null;
}

function eventStatus(value: string | null | undefined): CalendarEventStatus {
  return value === "cancelled" ? "cancelled" : value === "tentative" ? "tentative" : "confirmed";
}

/** A Google event as `calendar_events` keeps it; null without an id. */
export function parseGoogleEvent(
  event: GoogleEventLike,
  context: { internalDomains: ReadonlySet<string>; ownEmail: string | null },
): ParsedCalendarEvent | null {
  if (!event.id) return null;
  const start = parseTime(event.start);
  const end = parseTime(event.end);
  const attendees: CalendarEventAttendee[] = (event.attendees ?? [])
    .map((attendee) => ({
      email: normalizeMeetingEmail(attendee.email) ?? "",
      name: attendee.displayName?.trim() || null,
      responseStatus: attendee.responseStatus ?? null,
      organizer: Boolean(attendee.organizer),
      self: Boolean(attendee.self),
      resource: Boolean(attendee.resource),
    }))
    .filter((attendee) => attendee.email);
  const startAt = start.at;
  const endAt = end.at && startAt && end.at.getTime() >= startAt.getTime() ? end.at : startAt;
  const updated = event.updated ? new Date(event.updated) : null;
  return {
    googleEventId: event.id,
    icalUid: event.iCalUID ?? null,
    title: event.summary?.trim() || null,
    startAt,
    endAt,
    allDay: start.allDay,
    status: eventStatus(event.status),
    organizerEmail: normalizeMeetingEmail(event.organizer?.email),
    attendees,
    externalEmails: externalAttendees(attendees, context.internalDomains, context.ownEmail).map((attendee) => attendee.email),
    meetingUrl: meetingUrlOf(event),
    htmlLink: event.htmlLink ?? null,
    googleUpdatedAt: updated && !Number.isNaN(updated.getTime()) ? updated : null,
  };
}

/** Historical: it ended before the calendar was connected. Shown for reference only. */
export function isHistoricalEvent(endAt: Date, connectedAt: Date): boolean {
  return endAt.getTime() < connectedAt.getTime();
}

// --- matching --------------------------------------------------------------------

export type MatchCandidate = {
  personId: string;
  /** The person already has a CRM record (any pipeline). */
  hasRecord: boolean;
};

/**
 * The person an event belongs to: anyone with an outside attendee's email;
 * else anyone at an outside attendee's (non-free) domain. Either way one who
 * already has a CRM record is preferred; candidates keep their given order
 * otherwise.
 */
export function pickMatchedPerson(byEmail: readonly MatchCandidate[], byDomain: readonly MatchCandidate[]): MatchCandidate | null {
  const best = (candidates: readonly MatchCandidate[]) => candidates.find((candidate) => candidate.hasRecord) ?? candidates[0] ?? null;
  return best(byEmail) ?? best(byDomain);
}

/** The outside attendees' company domains a domain match may use (free-mail ones never). */
export function matchableDomains(externalEmails: readonly string[]): string[] {
  const domains = new Set<string>();
  for (const email of externalEmails) {
    const domain = emailDomain(email);
    if (domain && !isFreeMailDomain(domain)) domains.add(domain);
  }
  return [...domains];
}

// --- what an event does to the lead's meetings -----------------------------------

/** A Cal.com booking also lands on the calendar; within this of each other they are one meeting. */
export const SAME_MEETING_WINDOW_MS = 30 * 60 * 1000;

export type LeadMeetingRow = {
  id: string;
  provider: "calcom" | "google_calendar" | "outlook_calendar" | "fathom";
  calendarEventId: string | null;
  status: "booked" | "cancelled";
  startAt: Date;
  endAt: Date;
  outcome: "showed" | "no_show" | null;
  /** What a person said happened (meetingAnswerRules.ts); "rescheduled" closes the meeting until its event moves. */
  answer?: string | null;
};

export type CalendarEventDecision =
  | { action: "none"; reason: string }
  /** A Cal.com meeting (or one made from a recording) at about this time: link it. Cal.com's webhook keeps governing its own. */
  | { action: "link"; meetingId: string }
  /** The Cal.com meeting this event was linked to: the event is gone (a Cal.com reschedule cancels it), so just unlink. */
  | { action: "unlink"; meetingId: string }
  | { action: "insert" }
  | { action: "update"; meetingId: string; startChanged: boolean }
  /** A meeting answered "Rescheduled" whose event has now moved: open it again at the new time. */
  | { action: "reopen"; meetingId: string }
  | { action: "cancel"; meetingId: string };

/**
 * One calendar event against the lead's meetings. `live` is false when the
 * event was cancelled or every outside attendee declined.
 */
export function calendarEventDecision(
  event: { id: string; live: boolean; startAt: Date; endAt: Date },
  meetings: readonly LeadMeetingRow[],
): CalendarEventDecision {
  const linked = meetings.find((meeting) => meeting.calendarEventId === event.id);
  if (!event.live) {
    if (!linked) return { action: "none", reason: "Not a meeting, and none was recorded" };
    if (linked.provider === "calcom") return { action: "unlink", meetingId: linked.id };
    if (linked.status === "booked" && linked.outcome === null) return { action: "cancel", meetingId: linked.id };
    return { action: "none", reason: "Already cancelled or answered" };
  }
  if (linked) {
    if (linked.provider === "calcom") return { action: "none", reason: "A Cal.com booking; Cal.com keeps it current" };
    if (linked.status === "cancelled" && linked.answer === "rescheduled" && linked.startAt.getTime() !== event.startAt.getTime()) {
      return { action: "reopen", meetingId: linked.id };
    }
    if (linked.status === "cancelled") return { action: "none", reason: "That meeting was cancelled" };
    if (linked.outcome !== null) return { action: "none", reason: "That meeting is already answered" };
    if (linked.startAt.getTime() === event.startAt.getTime() && linked.endAt.getTime() === event.endAt.getTime()) {
      return { action: "none", reason: "Already recorded" };
    }
    return { action: "update", meetingId: linked.id, startChanged: linked.startAt.getTime() !== event.startAt.getTime() };
  }
  const calcom = meetings
    .filter((meeting) => !isCalendarProvider(meeting.provider) && meeting.calendarEventId === null)
    .filter((meeting) => Math.abs(meeting.startAt.getTime() - event.startAt.getTime()) <= SAME_MEETING_WINDOW_MS)
    .sort((a, b) => Number(b.status === "booked") - Number(a.status === "booked"))[0];
  if (calcom) return { action: "link", meetingId: calcom.id };
  return { action: "insert" };
}
