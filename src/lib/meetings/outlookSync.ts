import "server-only";

/**
 * Reads a connected Outlook calendar into `calendar_events`; everything after
 * that (matching, booking, moving, cancelling) is what a Google event goes
 * through (calendarEvents.ts).
 *
 * Microsoft's change feed covers a fixed date range, so each sync reads the
 * whole window (outlookWindow) and applies only what differs from what is
 * stored. A listing leaves deleted meetings out without a word: once it is
 * complete, a stored meeting it lacks is looked up, and cancelled only when
 * Microsoft says it is not on the calendar any more.
 */
import { and, eq, gt, gte, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { isPlatformNotConnectedError } from "@/lib/platform/credentials";
import { GraphError, needsPersonSignIn } from "@/lib/platform/microsoft";
import { inOrg } from "@/lib/tenancy/scope";
import { applyCalendarEvent } from "./calendarEvents";
import type { ConnectionSyncResult } from "./calendarSync";
import {
  getConnectionById,
  isSameSignIn,
  markConnectionError,
  markConnectionSynced,
  noteConnectionSyncFailure,
  orgInternalDomains,
  outlookCredentialsOf,
  replaceOutlookCredentials,
  type MemberConnection,
} from "./connections";
import { getOutlookEvent, listOutlookEvents, refreshOutlookToken } from "./outlook";
import { isUnchanged, outlookWindow, parseOutlookEvent, type OutlookEventLike } from "./outlookRules";
import type { ParsedCalendarEvent } from "./rules";
import { calendarEvents } from "./schema";

const RECONNECT_MESSAGE = "Microsoft no longer accepts this sign-in. Reconnect your calendar.";
/** Vanished meetings looked up per run; the rest wait for the next one. */
const MAX_LOOKUPS = 50;

type StoredEvent = typeof calendarEvents.$inferSelect;

const running = new Set<string>();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Syncs one connection of the organization in scope. Never throws: the result says how it went. */
export async function syncOutlookConnection(connectionId: string, now: Date = new Date()): Promise<ConnectionSyncResult> {
  if (running.has(connectionId)) return { connectionId, ok: true, events: 0 };
  running.add(connectionId);
  try {
    return await syncOnce(connectionId, now);
  } finally {
    running.delete(connectionId);
  }
}

/** Applies the event and marks it done; one that fails stays unmarked, so the next sync tries it again. */
async function apply(connection: MemberConnection, parsed: ParsedCalendarEvent): Promise<boolean> {
  try {
    const eventId = await applyCalendarEvent(connection, parsed);
    if (eventId) await db.update(calendarEvents).set({ googleUpdatedAt: new Date() }).where(and(inOrg(calendarEvents), eq(calendarEvents.id, eventId)));
    return true;
  } catch (error) {
    console.warn(`[meetings] connection ${connection.id}: event ${parsed.googleEventId} failed: ${errorMessage(error)}`);
    return false;
  }
}

/** A stored event as it was read, cancelled. */
function cancelled(event: StoredEvent): ParsedCalendarEvent {
  return { ...event, status: "cancelled", googleUpdatedAt: null };
}

/** Stored events of the account now connected that touch the window and are not settled as cancelled. */
function storedInWindow(connection: MemberConnection, from: Date, to: Date): Promise<StoredEvent[]> {
  const since = connection.syncState.accountSince;
  return db.select().from(calendarEvents).where(and(
    inOrg(calendarEvents),
    eq(calendarEvents.connectionId, connection.id),
    gt(calendarEvents.endAt, from),
    lt(calendarEvents.startAt, to),
    since ? gte(calendarEvents.createdAt, new Date(since)) : undefined,
    or(ne(calendarEvents.status, "cancelled"), isNull(calendarEvents.googleUpdatedAt)),
  )).orderBy(calendarEvents.startAt);
}

/**
 * What became of a stored meeting the listing lacks; null leaves it as it is
 * until the next sync. Trouble with this one meeting stays with it; trouble
 * with the account or with Microsoft ends the sync.
 */
async function lookUpVanished(
  accessToken: string,
  event: StoredEvent,
  window: { from: Date; to: Date },
  parse: (event: OutlookEventLike) => ParsedCalendarEvent | null,
): Promise<ParsedCalendarEvent | null> {
  try {
    const current = await getOutlookEvent(accessToken, event.googleEventId);
    if (!current || current.isDraft) return cancelled(event);
    const parsed = parse(current);
    if (!parsed?.startAt || !parsed.endAt) return null;
    if (parsed.endAt <= window.from || parsed.startAt >= window.to) return parsed;
    // Deleted meetings can still be opened by id, and a listing can skip one that is there: ask for its own time.
    const around = await listOutlookEvents(accessToken, parsed.startAt, new Date(Math.max(parsed.endAt.getTime(), parsed.startAt.getTime() + 60_000)));
    if (around.events.some((item) => item.id === event.googleEventId)) return parsed;
    return around.complete ? cancelled(event) : null;
  } catch (error) {
    if (!(error instanceof GraphError) || error.status === 401 || error.status === 408 || error.status === 429 || error.status >= 500) throw error;
    console.warn(`[meetings] event ${event.id} could not be looked up: ${errorMessage(error)}`);
    return null;
  }
}

async function syncOnce(connectionId: string, now: Date): Promise<ConnectionSyncResult> {
  const found = await getConnectionById(connectionId);
  if (!found || found.provider !== "outlook_calendar" || found.status !== "active") {
    return { connectionId, ok: false, events: 0, error: "Not an active Outlook Calendar connection" };
  }
  let connection: MemberConnection = found;
  let events = 0;
  try {
    const credentials = outlookCredentialsOf(connection);
    if (!credentials) {
      await markConnectionError(connection.id, "The stored Microsoft access can't be read. Reconnect your calendar.");
      return { connectionId, ok: false, events, error: "Unreadable credentials" };
    }
    const token = await refreshOutlookToken(credentials.refreshToken);
    if (token.refreshToken) {
      const kept = await replaceOutlookCredentials(connection, { refreshToken: token.refreshToken, scope: token.scope ?? credentials.scope });
      if (!kept) return { connectionId, ok: true, events };
      connection = kept;
    }

    const context = { internalDomains: await orgInternalDomains(), ownEmail: connection.accountEmail };
    const parse = (event: OutlookEventLike) => parseOutlookEvent(event, context);
    const window = outlookWindow(now, connection.syncState, connection.lastSyncedAt);
    const listing = await listOutlookEvents(token.accessToken, window.from, window.to);
    // Disconnected or reconnected during the download: nothing more is stored.
    if (!(await isSameSignIn(connection))) return { connectionId, ok: true, events };

    const read = new Map(listing.events.flatMap((event) => {
      const parsed = parse(event);
      return parsed ? [[parsed.googleEventId, parsed] as const] : [];
    }));
    events = read.size;

    const inWindow = await storedInWindow(connection, window.from, window.to);
    const vanished = listing.complete ? inWindow.filter((event) => !read.has(event.googleEventId)) : [];
    const stored = new Map<string, StoredEvent>();
    const ids = [...read.keys()];
    for (let i = 0; i < ids.length; i += 500) {
      const rows = await db.select().from(calendarEvents).where(and(
        inOrg(calendarEvents),
        eq(calendarEvents.connectionId, connection.id),
        inArray(calendarEvents.googleEventId, ids.slice(i, i + 500)),
      ));
      for (const row of rows) stored.set(row.googleEventId, row);
    }

    let failed = 0;
    for (const [id, parsed] of read) {
      let row = stored.get(id);
      if (!row && parsed.icalUid) {
        // The same meeting under a new id (one occurrence of a series was edited): the row follows it.
        const earlier = vanished.filter((event) => event.icalUid === parsed.icalUid);
        if (earlier.length === 1) {
          await db.update(calendarEvents).set({ googleEventId: id }).where(and(inOrg(calendarEvents), eq(calendarEvents.id, earlier[0].id)));
          vanished.splice(vanished.indexOf(earlier[0]), 1);
          row = { ...earlier[0], googleEventId: id };
        }
      }
      if (row && isUnchanged(row, parsed)) continue;
      if (!(await apply(connection, parsed))) failed++;
    }

    for (const event of vanished.slice(0, MAX_LOOKUPS)) {
      const next = await lookUpVanished(token.accessToken, event, window, parse);
      if (!next || isUnchanged(event, next)) continue;
      if (!(await apply(connection, next))) failed++;
    }

    if (failed) console.warn(`[meetings] connection ${connection.id}: ${failed} event(s) could not be applied`);
    if (!listing.complete) console.warn(`[meetings] connection ${connection.id}: too many events to read in one go`);
    if (await isSameSignIn(connection)) {
      await markConnectionSynced(connection.id, { ...connection.syncState, fullSyncAt: connection.syncState.fullSyncAt ?? now.toISOString() });
    }
    return { connectionId, ok: true, events };
  } catch (error) {
    const message = needsPersonSignIn(error)
      ? RECONNECT_MESSAGE
      : isPlatformNotConnectedError(error)
        ? "Microsoft 365 is not connected for your organization. An admin connects it in Settings → Email → Connection."
        : error instanceof GraphError && error.code.startsWith("sign_in_failed")
          ? `Microsoft refused your organization's app: ${error.detail}. An admin can fix it in Settings → Email → Connection.`
          : `Calendar sync failed: ${errorMessage(error)}`;
    console.warn(`[meetings] connection ${connection.id}: ${message}`);
    // An answer about a sign-in that was replaced meanwhile says nothing about the new one.
    if (await isSameSignIn(connection)) {
      if (needsPersonSignIn(error)) await markConnectionError(connection.id, message);
      else await noteConnectionSyncFailure(connection.id, message);
    }
    return { connectionId, ok: false, events, error: message };
  }
}
