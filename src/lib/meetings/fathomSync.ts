import "server-only";

/**
 * Reads each connected Fathom account's recordings into `call_recordings`
 * and hands each to recordings.ts (docs/crm/meetings-integrations-plan.md,
 * "Fathom").
 *
 * - **Backfill**, started in the background when a person connects: every
 *   meeting created in the last 180 days, with summaries and action items.
 *   Those that ended before the connection are history: shown on the lead,
 *   moving nothing.
 * - **Reconciliation**, from the `meeting-sync` job at most once an hour per
 *   connection (production only, PAUSE_MEETING_SYNC) and from "Sync now":
 *   meetings created since the last sync, less a day, to catch a webhook
 *   Fathom never delivered. Until a backfill has finished, it runs the
 *   backfill instead.
 *
 * Fathom allows as few as 30 heavy requests a minute (include_summary /
 * include_action_items), so pages are spaced 2.1 s apart and a 429 waits for
 * its Retry-After (fathom.ts). Each run is in its connection's organization.
 */
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { isErased } from "@/lib/privacy/erased.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import {
  activeConnectionsForJob,
  activeOrgConnections,
  fathomCredentialsOf,
  getConnectionById,
  markConnectionError,
  markConnectionSynced,
  noteConnectionSyncFailure,
  orgInternalDomains,
} from "./connections";
import { FathomApiError, listFathomMeetings } from "./fathom";
import { FATHOM_BACKFILL_DAYS, parseFathomMeeting } from "./fathomRules";
import { processRecording, upsertRecording } from "./recordings";

export type FathomSyncMode = "backfill" | "reconcile";

export type FathomSyncResult = {
  connectionId: string;
  ok: boolean;
  mode: FathomSyncMode;
  /** Recordings read from Fathom this run. */
  recordings: number;
  error?: string;
};

const DAY_MS = 86_400_000;
/** Spacing between heavy page requests: under 30 a minute. */
const PAGE_GAP_MS = 2_100;
const MAX_PAGES_PER_RUN = 200;
/** How often the job reconciles one connection. */
export const FATHOM_RECONCILE_EVERY_MS = 60 * 60 * 1000;
const KEY_REJECTED = "Fathom no longer accepts this API key. Connect again with a new key.";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Connections syncing right now in this process: the backfill, the job and Sync now never overlap on one. */
const running = new Set<string>();

/** Syncs one Fathom connection of the organization in scope. Never throws: the result says how it went. */
export async function syncFathomConnection(connectionId: string, mode: FathomSyncMode, now: Date = new Date()): Promise<FathomSyncResult> {
  if (running.has(connectionId)) return { connectionId, ok: true, mode, recordings: 0 };
  running.add(connectionId);
  try {
    return await syncFathomConnectionOnce(connectionId, mode, now);
  } finally {
    running.delete(connectionId);
  }
}

async function syncFathomConnectionOnce(connectionId: string, requested: FathomSyncMode, now: Date): Promise<FathomSyncResult> {
  const connection = await getConnectionById(connectionId);
  if (!connection || connection.provider !== "fathom" || connection.status !== "active") {
    return { connectionId, ok: false, mode: requested, recordings: 0, error: "Not an active Fathom connection" };
  }
  const credentials = fathomCredentialsOf(connection);
  if (!credentials) {
    await markConnectionError(connection.id, "The stored Fathom key can't be read. Connect Fathom again.");
    return { connectionId, ok: false, mode: requested, recordings: 0, error: "Unreadable credentials" };
  }
  const mode: FathomSyncMode = connection.syncState.fathomBackfilledAt ? requested : "backfill";
  const since = mode === "backfill"
    ? new Date(now.getTime() - FATHOM_BACKFILL_DAYS * DAY_MS)
    : new Date((connection.lastSyncedAt ?? connection.connectedAt).getTime() - DAY_MS);
  const internalDomains = await orgInternalDomains();

  let cursor: string | null = null;
  let recordings = 0;
  let failed = 0;
  try {
    for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
      if (page > 0) await sleep(PAGE_GAP_MS);
      const response = await listFathomMeetings(credentials.apiKey, {
        createdAfter: since,
        cursor,
        includeSummary: true,
        includeActionItems: true,
      });
      for (const meeting of response.items ?? []) {
        const parsed = parseFathomMeeting(meeting, { internalDomains });
        // A recording holds the voice and words of everyone on the call.
        if (!parsed || (await isErased({ emails: parsed.externalEmails }))) continue;
        recordings++;
        try {
          const recordingId = await upsertRecording(connection, parsed);
          await processRecording(recordingId, now);
        } catch (error) {
          // One recording that cannot be applied must not hold up the rest.
          failed++;
          console.warn(`[fathom] connection ${connection.id}: recording ${parsed.providerRecordingId} failed: ${errorMessage(error)}`);
        }
      }
      cursor = response.next_cursor ?? null;
      if (!cursor) {
        await markConnectionSynced(connection.id, {
          ...connection.syncState,
          fathomBackfilledAt: connection.syncState.fathomBackfilledAt ?? (mode === "backfill" ? now.toISOString() : null),
        });
        if (failed) console.warn(`[fathom] connection ${connection.id}: ${failed} recording(s) could not be applied`);
        return { connectionId, ok: true, mode, recordings };
      }
    }
    console.info(`[fathom] connection ${connection.id}: stopped after ${MAX_PAGES_PER_RUN} pages`);
    return { connectionId, ok: true, mode, recordings };
  } catch (error) {
    if (error instanceof FathomApiError && (error.status === 401 || error.status === 403)) {
      await markConnectionError(connection.id, KEY_REJECTED);
      return { connectionId, ok: false, mode, recordings, error: KEY_REJECTED };
    }
    const message = `Fathom sync failed: ${errorMessage(error)}`;
    console.warn(`[fathom] connection ${connection.id}: ${message}`);
    await noteConnectionSyncFailure(connection.id, message);
    return { connectionId, ok: false, mode, recordings, error: message };
  }
}

export type FathomOrgSyncSummary = { connections: number; synced: number; failed: number; recordings: number };

/** "Sync now": every active Fathom connection of the organization in scope, reconciled. */
export async function syncOrganizationFathom(): Promise<FathomOrgSyncSummary> {
  const connections = await activeOrgConnections("fathom");
  const summary: FathomOrgSyncSummary = { connections: connections.length, synced: 0, failed: 0, recordings: 0 };
  for (const connection of connections) {
    const result = await syncFathomConnection(connection.id, "reconcile");
    summary.recordings += result.recordings;
    if (result.ok) summary.synced++;
    else summary.failed++;
  }
  return summary;
}

/** When the job last tried each connection in this process: a failing one is retried hourly, not every 5 min. */
const lastJobAttempt = new Map<string, number>();

export type FathomJobSummary = FathomOrgSyncSummary & { due: number; paused: boolean };

/**
 * The `meeting-sync` job's Fathom half: each active Fathom connection in
 * every organization whose last sync is an hour old (or that never synced),
 * reconciled in its own organization's scope.
 */
export async function runFathomReconciliation(now: Date = new Date()): Promise<FathomJobSummary> {
  const summary: FathomJobSummary = { connections: 0, due: 0, synced: 0, failed: 0, recordings: 0, paused: false };
  if (isMigrationControlPaused("meetingSync")) return { ...summary, paused: true };
  const connections = await activeConnectionsForJob("fathom");
  summary.connections = connections.length;
  for (const connection of connections) {
    const last = Math.max(connection.lastSyncedAt?.getTime() ?? 0, lastJobAttempt.get(connection.id) ?? 0);
    if (now.getTime() - last < FATHOM_RECONCILE_EVERY_MS) continue;
    lastJobAttempt.set(connection.id, now.getTime());
    summary.due++;
    try {
      const result = await runInOrganization(connection.organizationId, () => syncFathomConnection(connection.id, "reconcile", now));
      summary.recordings += result.recordings;
      if (result.ok) summary.synced++;
      else summary.failed++;
    } catch (error) {
      summary.failed++;
      console.warn(`[fathom] connection ${connection.id}: sync crashed: ${errorMessage(error)}`);
    }
  }
  return summary;
}
