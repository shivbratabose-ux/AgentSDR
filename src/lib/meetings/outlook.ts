import "server-only";

/**
 * Microsoft Graph for "Connect my Outlook Calendar": each person signs in to
 * the organization's own Entra app (the one saved under Settings → Email →
 * Connection) and lets it read their calendar. The pure half is
 * outlookRules.ts.
 */
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { requirePlatformCredentials } from "@/lib/platform/credentials";
import { GraphError, requestPersonToken, type PersonToken } from "@/lib/platform/microsoft";
import {
  OUTLOOK_CALENDAR_SCOPES,
  OUTLOOK_EVENT_FIELDS,
  outlookAccountEmail,
  outlookCalendarRedirectUri,
  type OutlookEventLike,
} from "./outlookRules";
import { normalizeMeetingEmail } from "./rules";

const GRAPH = "https://graph.microsoft.com/v1.0";
const REQUEST_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 100;

export function currentOutlookRedirectUri(): string | null {
  return outlookCalendarRedirectUri(publicAppUrl());
}

async function graphGet<T>(accessToken: string, url: string): Promise<T> {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      // An id that survives a move, and times in UTC.
      Prefer: 'IdType="ImmutableId", outlook.timezone="UTC"',
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as (T & { error?: { code?: string; message?: string } }) | null;
  if (!response.ok || !body) throw new GraphError(response.status, body?.error?.code ?? `http_${response.status}`, body?.error?.message ?? "Microsoft gave no reason");
  return body;
}

/** The code the person came back with, for tokens. The organization's scope must be open. */
export async function exchangeOutlookCode(code: string, redirectUri: string): Promise<PersonToken> {
  return requestPersonToken(await requirePlatformCredentials("microsoft"), { code, redirectUri }, OUTLOOK_CALENDAR_SCOPES);
}

export async function refreshOutlookToken(refreshToken: string): Promise<PersonToken> {
  return requestPersonToken(await requirePlatformCredentials("microsoft"), { refreshToken }, OUTLOOK_CALENDAR_SCOPES);
}

/** Opens the calendar once and says whose it is; throws when the account has none. */
export async function outlookCalendarOwner(token: PersonToken): Promise<string | null> {
  const calendar = await graphGet<{ owner?: { address?: string | null } | null }>(token.accessToken, `${GRAPH}/me/calendar?$select=id,owner`);
  return normalizeMeetingEmail(calendar.owner?.address) ?? outlookAccountEmail(token.idToken);
}

/** Every meeting of the person's main calendar in the window, occurrences one by one. `complete` is false when there were too many to read. */
export async function listOutlookEvents(accessToken: string, from: Date, to: Date): Promise<{ events: OutlookEventLike[]; complete: boolean }> {
  const query = new URLSearchParams({ startDateTime: from.toISOString(), endDateTime: to.toISOString(), $select: OUTLOOK_EVENT_FIELDS, $orderby: "start/dateTime", $top: String(PAGE_SIZE) });
  let url: string | undefined = `${GRAPH}/me/calendar/calendarView?${query}`;
  const events: OutlookEventLike[] = [];
  for (let page = 0; url && page < MAX_PAGES; page++) {
    const body: { value?: OutlookEventLike[]; "@odata.nextLink"?: string } = await graphGet(accessToken, url);
    events.push(...(body.value ?? []));
    url = body["@odata.nextLink"];
    if (url && !url.startsWith("https://graph.microsoft.com/")) throw new Error("Microsoft sent a next page at an unexpected address");
  }
  return { events, complete: !url };
}

/** One event by id; null when Microsoft no longer has it. */
export async function getOutlookEvent(accessToken: string, id: string): Promise<OutlookEventLike | null> {
  try {
    return await graphGet<OutlookEventLike>(accessToken, `${GRAPH}/me/events/${encodeURIComponent(id)}?$select=${OUTLOOK_EVENT_FIELDS}`);
  } catch (error) {
    if (error instanceof GraphError && error.status === 404) return null;
    throw error;
  }
}
