/**
 * The pure half of Outlook calendars (outlook.ts and outlookSync.ts are the
 * other): Microsoft's sign-in URL and refusals, and an Outlook event in the
 * shape a Google one is kept in (rules.ts), so that everything after it is
 * the same.
 */
import { normalizeTenantId } from "@/lib/platform/microsoft";
import { externalAttendees, normalizeMeetingEmail, URL_IN_TEXT, type ParsedCalendarEvent } from "./rules";
import type { CalendarEventAttendee } from "./schema";
import type { OutlookConnectErrorCode } from "./types";

// --- sign-in ---------------------------------------------------------------------

/** Read-only. Nothing about mail: that is the app's own access, limited in Exchange. */
export const OUTLOOK_CALENDAR_SCOPE = "https://graph.microsoft.com/Calendars.Read";
export const OUTLOOK_CALENDAR_SCOPES = ["openid", "profile", "email", "offline_access", OUTLOOK_CALENDAR_SCOPE].join(" ");
export const OUTLOOK_CALENDAR_PATH = "/api/integrations/outlook-calendar";

/** `${origin}/api/integrations/outlook-calendar/callback`, or null without a public origin. */
export function outlookCalendarRedirectUri(origin: string | null): string | null {
  return origin ? `${origin.replace(/\/+$/, "")}${OUTLOOK_CALENDAR_PATH}/callback` : null;
}

/** Microsoft's sign-in page of the organization's own directory, so only its accounts can be connected. */
export function outlookAuthorizeUrl(input: { tenantId: string; clientId: string; redirectUri: string; state: string; loginHint?: string | null }): string {
  const params = new URLSearchParams({
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: OUTLOOK_CALENDAR_SCOPES,
    prompt: "select_account",
    state: input.state,
  });
  if (input.loginHint) params.set("login_hint", input.loginHint);
  return `https://login.microsoftonline.com/${normalizeTenantId(input.tenantId)}/oauth2/v2.0/authorize?${params.toString()}`;
}

/** Why Microsoft sent the person back without a code. */
export function outlookSignInRefusal(error: string, description: string | null): OutlookConnectErrorCode {
  if (/AADSTS(65001|90093|90094|90095|650056)\b/.test(description ?? "")) return "outlook_admin_approval";
  if (error === "consent_required") return "outlook_admin_approval";
  return error === "access_denied" ? "outlook_access_denied" : "outlook_exchange_failed";
}

/** Microsoft names scopes with or without the Graph address, in any case. */
export function grantsOutlookCalendarRead(scope: string | null | undefined): boolean {
  return (scope ?? "").toLowerCase().split(/\s+/).some((name) => name === "calendars.read" || name === OUTLOOK_CALENDAR_SCOPE.toLowerCase());
}

/** The address in the id_token, straight from Microsoft's token endpoint over TLS; used when the calendar does not name its owner. */
export function outlookAccountEmail(idToken: string | null | undefined): string | null {
  const payload = idToken?.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { email?: unknown; preferred_username?: unknown };
    for (const value of [claims.email, claims.preferred_username]) {
      const email = typeof value === "string" ? normalizeMeetingEmail(value) : null;
      if (email) return email;
    }
  } catch {
    // Not a token we can read.
  }
  return null;
}

// --- events ----------------------------------------------------------------------

/** What is asked for: never the body or the attachments. */
export const OUTLOOK_EVENT_FIELDS = [
  "id", "iCalUId", "subject", "start", "end", "isAllDay", "isCancelled", "isDraft", "showAs",
  "organizer", "attendees", "location", "onlineMeeting", "onlineMeetingUrl", "webLink", "type",
].join(",");

type GraphAddress = { emailAddress?: { address?: string | null; name?: string | null } | null };
export type OutlookEventLike = {
  id?: string | null;
  iCalUId?: string | null;
  subject?: string | null;
  start?: { dateTime?: string | null; timeZone?: string | null } | null;
  end?: { dateTime?: string | null; timeZone?: string | null } | null;
  isAllDay?: boolean | null;
  isCancelled?: boolean | null;
  isDraft?: boolean | null;
  showAs?: string | null;
  organizer?: GraphAddress | null;
  attendees?: (GraphAddress & { type?: string | null; status?: { response?: string | null } | null })[] | null;
  location?: { displayName?: string | null; locationUri?: string | null } | null;
  onlineMeeting?: { joinUrl?: string | null } | null;
  onlineMeetingUrl?: string | null;
  webLink?: string | null;
};

/** Graph writes UTC as "2026-12-20T10:00:00.0000000" beside a zone name; read as is, that would be this machine's time. */
export function graphUtc(value: { dateTime?: string | null; timeZone?: string | null } | null | undefined): Date | null {
  if (!value?.dateTime || (value.timeZone && value.timeZone !== "UTC")) return null;
  const at = new Date(`${value.dateTime.slice(0, 19)}Z`);
  return Number.isNaN(at.getTime()) ? null : at;
}

/** Microsoft's answers in Google's words, which the rules read. */
const RESPONSE: Record<string, string> = {
  accepted: "accepted",
  organizer: "accepted",
  tentativelyAccepted: "tentative",
  declined: "declined",
};

/** An Outlook event as `calendar_events` keeps it; null for one that is not a meeting anyone was sent (a draft), or has no id or times. */
export function parseOutlookEvent(
  event: OutlookEventLike,
  context: { internalDomains: ReadonlySet<string>; ownEmail: string | null },
): ParsedCalendarEvent | null {
  const startAt = graphUtc(event.start);
  if (!event.id || event.isDraft || !startAt) return null;
  const end = graphUtc(event.end);
  const own = normalizeMeetingEmail(context.ownEmail);
  const organizer = normalizeMeetingEmail(event.organizer?.emailAddress?.address);
  const attendees: CalendarEventAttendee[] = (event.attendees ?? []).flatMap((attendee) => {
    const email = normalizeMeetingEmail(attendee.emailAddress?.address);
    if (!email) return [];
    return [{
      email,
      name: attendee.emailAddress?.name?.trim() || null,
      responseStatus: email === organizer ? "accepted" : RESPONSE[attendee.status?.response ?? ""] ?? "needsAction",
      organizer: email === organizer,
      self: email === own,
      resource: attendee.type === "resource",
    }];
  });
  // Outlook keeps the organizer apart from the attendees: a lead who invited us would otherwise be missing.
  if (organizer && !attendees.some((attendee) => attendee.email === organizer)) {
    attendees.unshift({ email: organizer, name: event.organizer?.emailAddress?.name?.trim() || null, responseStatus: "accepted", organizer: true, self: organizer === own, resource: false });
  }
  return {
    googleEventId: event.id,
    icalUid: event.iCalUId ?? null,
    title: event.subject?.trim() || null,
    startAt,
    endAt: end && end.getTime() >= startAt.getTime() ? end : startAt,
    allDay: Boolean(event.isAllDay),
    status: event.isCancelled ? "cancelled" : event.showAs === "tentative" ? "tentative" : "confirmed",
    organizerEmail: organizer,
    attendees,
    externalEmails: externalAttendees(attendees, context.internalDomains, context.ownEmail).map((attendee) => attendee.email),
    meetingUrl: event.onlineMeeting?.joinUrl || event.onlineMeetingUrl
      || [event.location?.locationUri, event.location?.displayName].map((text) => text?.match(URL_IN_TEXT)?.[0]).find(Boolean) || null,
    htmlLink: event.webLink ?? null,
    googleUpdatedAt: null,
  };
}

type Compared = Pick<ParsedCalendarEvent, "icalUid" | "title" | "startAt" | "endAt" | "allDay" | "status" | "organizerEmail" | "attendees" | "externalEmails" | "meetingUrl" | "htmlLink">;

function contentKey(event: Compared): string {
  return JSON.stringify([
    event.icalUid, event.title, event.startAt?.getTime(), event.endAt?.getTime(), event.allDay, event.status, event.organizerEmail,
    event.attendees.map((a) => [a.email, a.name, a.responseStatus, a.organizer, a.self, a.resource]),
    event.externalEmails, event.meetingUrl, event.htmlLink,
  ]);
}

/**
 * Whether the stored event says the same and was applied. Every sync reads
 * the whole window, and only what changed may touch a lead: applying an
 * unchanged event again would undo what a person did with it since.
 */
export function isUnchanged(stored: Compared & { googleUpdatedAt: Date | null }, read: ParsedCalendarEvent): boolean {
  return stored.googleUpdatedAt !== null && contentKey(stored) === contentKey(read);
}

// --- the window ------------------------------------------------------------------

const DAY_MS = 86_400_000;
export const OUTLOOK_HISTORY_DAYS = 180;
/** Meetings further ahead come into view by themselves as time passes. */
export const OUTLOOK_AHEAD_DAYS = 180;
/** Answers and moves of a meeting just past still count. */
const OUTLOOK_RECENT_DAYS = 7;

/** What a sync reads: 180 days back the first time, then the last week (or since the last sync, if longer ago), and 180 days ahead. */
export function outlookWindow(now: Date, state: { fullSyncAt?: string | null }, lastSyncedAt: Date | null): { from: Date; to: Date } {
  const history = now.getTime() - OUTLOOK_HISTORY_DAYS * DAY_MS;
  const recent = Math.min(now.getTime() - OUTLOOK_RECENT_DAYS * DAY_MS, (lastSyncedAt?.getTime() ?? 0) - DAY_MS);
  return { from: new Date(state.fullSyncAt ? Math.max(history, recent) : history), to: new Date(now.getTime() + OUTLOOK_AHEAD_DAYS * DAY_MS) };
}
