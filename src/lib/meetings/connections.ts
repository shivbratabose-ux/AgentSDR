import "server-only";

/**
 * Each person's own calendar (Google, Outlook) / Fathom connection in an organization
 * (`member_connections`, docs/crm/meetings-integrations-plan.md). Credentials
 * are encrypted with the integration key and never leave the server. Every
 * query is scoped to the organization in scope, except
 * `activeConnectionsForJob`, which is how the platform job finds the
 * organizations to visit.
 */
import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { listOrgMembers } from "@/lib/auth/members";
import { members, users } from "@/lib/auth/schema";
import { decryptCredentialText, encryptCredentialText } from "@/lib/integrations/credential-crypto";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { forgetGoogleClient, revokeGoogleToken } from "./google";
import { connectionView, parseGoogleCredentials, type GoogleCredentials, type OutlookCredentials } from "./connectionRules";
import { deleteFathomWebhook } from "./fathom";
import { parseFathomCredentials, type FathomCredentials } from "./fathomRules";
import { internalDomainsFrom } from "./rules";
import { memberConnections, type MemberConnectionSyncState } from "./schema";
import type { MemberConnectionProvider, MemberConnectionView } from "./types";

export type MemberConnection = typeof memberConnections.$inferSelect;

/**
 * The organization's own email domains (free-mail ones aside): its members',
 * and those of the Outlook accounts they connected. Someone may sign in here
 * with a private address, and their Outlook account is always of the
 * organization's own directory. A Google account proves no such thing.
 */
export async function orgInternalDomains(): Promise<Set<string>> {
  const [people, outlook] = await Promise.all([
    listOrgMembers(),
    db.select({ email: memberConnections.accountEmail })
      .from(memberConnections)
      .innerJoin(members, and(eq(members.userId, memberConnections.userId), eq(members.organizationId, memberConnections.organizationId)))
      .where(and(inOrg(memberConnections), eq(memberConnections.provider, "outlook_calendar"))),
  ]);
  return internalDomainsFrom([...people.map((person) => person.email), ...outlook.flatMap(({ email }) => email ?? [])]);
}

/** Every connection in the organization, with whose it is, for Settings → Meetings & calls. */
export async function listMemberConnections(currentUserId: string): Promise<MemberConnectionView[]> {
  const rows = await db
    .select({ connection: memberConnections, userName: users.name, userEmail: users.email })
    .from(memberConnections)
    .innerJoin(users, eq(users.id, memberConnections.userId))
    // Only people still in the organization: a removed member's connection is not shown.
    .innerJoin(members, and(eq(members.userId, memberConnections.userId), eq(members.organizationId, memberConnections.organizationId)))
    .where(inOrg(memberConnections))
    .orderBy(asc(users.name), asc(memberConnections.provider));
  return rows.map((row) => connectionView(row.connection, { name: row.userName, email: row.userEmail }, currentUserId));
}

export async function getMemberConnection(userId: string, provider: MemberConnectionProvider): Promise<MemberConnection | null> {
  const [row] = await db
    .select()
    .from(memberConnections)
    .where(and(inOrg(memberConnections), eq(memberConnections.userId, userId), eq(memberConnections.provider, provider)))
    .limit(1);
  return row ?? null;
}

export async function getConnectionById(connectionId: string): Promise<MemberConnection | null> {
  const [row] = await db
    .select()
    .from(memberConnections)
    .where(and(inOrg(memberConnections), eq(memberConnections.id, connectionId)))
    .limit(1);
  return row ?? null;
}

/**
 * Saves the person's Google Calendar connection (a first connect or a
 * reconnect). A reconnect keeps `connected_at` — what counts as history does
 * not move — unless the old one was disconnected; the sync starts over from
 * a full sync either way.
 */
export async function saveGoogleConnection(input: {
  userId: string;
  accountEmail: string;
  credentials: GoogleCredentials;
}): Promise<MemberConnection> {
  const existing = await getMemberConnection(input.userId, "google_calendar");
  const now = new Date();
  const credentials = encryptCredentialText(JSON.stringify(input.credentials));
  const syncState: MemberConnectionSyncState = { calendarId: "primary", syncToken: null, fullSyncAt: null };
  if (existing) {
    forgetGoogleClient(existing.id);
    const [updated] = await db
      .update(memberConnections)
      .set({
        accountEmail: input.accountEmail,
        credentials,
        status: "active",
        lastError: null,
        syncState,
        ...(existing.status === "revoked" ? { connectedAt: now, lastSyncedAt: null } : {}),
        updatedAt: now,
      })
      .where(and(inOrg(memberConnections), eq(memberConnections.id, existing.id)))
      .returning();
    return updated;
  }
  const [created] = await db
    .insert(memberConnections)
    .values({
      organizationId: currentOrganizationId(),
      userId: input.userId,
      provider: "google_calendar",
      accountEmail: input.accountEmail,
      credentials,
      status: "active",
      connectedAt: now,
      syncState,
    })
    .onConflictDoUpdate({
      target: [memberConnections.organizationId, memberConnections.userId, memberConnections.provider],
      set: { accountEmail: input.accountEmail, credentials, status: "active", lastError: null, syncState, updatedAt: now },
    })
    .returning();
  return created;
}

/**
 * Saves the person's Outlook calendar connection, as saveGoogleConnection
 * does Google's. Signing in with another account than before starts a new
 * account in the same row: `accountSince` keeps the earlier one's events from
 * being read as deleted.
 */
export async function saveOutlookConnection(input: { userId: string; accountEmail: string; credentials: OutlookCredentials }): Promise<MemberConnection> {
  const existing = await getMemberConnection(input.userId, "outlook_calendar");
  const now = new Date();
  const credentials = encryptCredentialText(JSON.stringify(input.credentials));
  const switched = Boolean(existing && existing.accountEmail !== input.accountEmail);
  const values = {
    accountEmail: input.accountEmail,
    credentials,
    status: "active" as const,
    lastError: null,
    syncState: { fullSyncAt: null, accountSince: switched ? now.toISOString() : existing?.syncState.accountSince ?? null },
    updatedAt: now,
  };
  const [saved] = await db
    .insert(memberConnections)
    .values({ organizationId: currentOrganizationId(), userId: input.userId, provider: "outlook_calendar", connectedAt: now, ...values })
    .onConflictDoUpdate({
      target: [memberConnections.organizationId, memberConnections.userId, memberConnections.provider],
      set: { ...values, ...(switched || existing?.status === "revoked" ? { connectedAt: now, lastSyncedAt: null } : {}) },
    })
    .returning();
  return saved;
}

/** The connection's decrypted Outlook credentials (the same shape as Google's); null when they cannot be read. */
export const outlookCredentialsOf: (connection: Pick<MemberConnection, "credentials">) => OutlookCredentials | null = googleCredentialsOf;

/**
 * Microsoft hands out a new refresh token with every use. Kept only while
 * the row still holds the one it replaces; false when the person reconnected
 * or disconnected meanwhile, and then this sync must stop.
 */
export async function replaceOutlookCredentials(connection: MemberConnection, credentials: OutlookCredentials): Promise<MemberConnection | null> {
  const [updated] = await db
    .update(memberConnections)
    .set({ credentials: encryptCredentialText(JSON.stringify(credentials)) })
    .where(and(
      inOrg(memberConnections),
      eq(memberConnections.id, connection.id),
      eq(memberConnections.status, "active"),
      eq(memberConnections.credentials, connection.credentials),
    ))
    .returning();
  return updated ?? null;
}

/** Whether the row still holds the sign-in this sync started with. */
export async function isSameSignIn(connection: MemberConnection): Promise<boolean> {
  const current = await getConnectionById(connection.id);
  return current?.status === "active" && current.credentials === connection.credentials;
}

/** The connection's decrypted Google credentials; null when they cannot be read. */
export function googleCredentialsOf(connection: Pick<MemberConnection, "credentials">): GoogleCredentials | null {
  try {
    return parseGoogleCredentials(decryptCredentialText(connection.credentials));
  } catch {
    return null;
  }
}

/** The connection's decrypted Fathom credentials; null when they cannot be read. */
export function fathomCredentialsOf(connection: Pick<MemberConnection, "credentials">): FathomCredentials | null {
  try {
    return parseFathomCredentials(decryptCredentialText(connection.credentials));
  } catch {
    return null;
  }
}

/**
 * Saves the person's Fathom connection with a verified key (a first connect,
 * a replaced key or a reconnect). As for Google, `connected_at` — what counts
 * as history — moves only when the old one was disconnected. The webhook is
 * created after, once the row's id (its URL) is known: setFathomWebhook.
 */
export async function saveFathomConnection(input: { userId: string; accountEmail: string | null; apiKey: string }): Promise<MemberConnection> {
  const existing = await getMemberConnection(input.userId, "fathom");
  const now = new Date();
  const credentials = encryptCredentialText(JSON.stringify({ apiKey: input.apiKey, webhookId: null, webhookSecret: null } satisfies FathomCredentials));
  if (existing) {
    const [updated] = await db
      .update(memberConnections)
      .set({
        accountEmail: input.accountEmail,
        credentials,
        status: "active",
        lastError: null,
        ...(existing.status === "revoked" ? { connectedAt: now, lastSyncedAt: null, syncState: {} } : {}),
        updatedAt: now,
      })
      .where(and(inOrg(memberConnections), eq(memberConnections.id, existing.id)))
      .returning();
    return updated;
  }
  const [created] = await db
    .insert(memberConnections)
    .values({
      organizationId: currentOrganizationId(),
      userId: input.userId,
      provider: "fathom",
      accountEmail: input.accountEmail,
      credentials,
      status: "active",
      connectedAt: now,
      syncState: {},
    })
    .onConflictDoUpdate({
      target: [memberConnections.organizationId, memberConnections.userId, memberConnections.provider],
      set: { accountEmail: input.accountEmail, credentials, status: "active", lastError: null, updatedAt: now },
    })
    .returning();
  return created;
}

/** Stores the connection's Fathom credentials again (its webhook was created, or a note about it). */
export async function updateFathomCredentials(connectionId: string, credentials: FathomCredentials, lastError: string | null = null): Promise<void> {
  await db
    .update(memberConnections)
    .set({ credentials: encryptCredentialText(JSON.stringify(credentials)), lastError, updatedAt: new Date() })
    .where(and(inOrg(memberConnections), eq(memberConnections.id, connectionId)));
}

/**
 * A connection by id in ANY organization — for the Fathom webhook only,
 * which finds its organization from the connection named in its URL (as
 * other webhooks find theirs from the data) and then runs in that scope.
 */
export async function connectionForWebhook(connectionId: string): Promise<MemberConnection | null> {
  const [row] = await db.select().from(memberConnections).where(eq(memberConnections.id, connectionId)).limit(1);
  return row ?? null;
}

/**
 * The person disconnects their own connection: Google's grant is revoked
 * (Fathom's webhook deleted), best effort; Microsoft has no way to revoke one
 * app's access, so there only our copy goes. The stored credentials are wiped,
 * and the row stays as `revoked` so its calendar events, recordings and the
 * meetings they made remain.
 */
export async function disconnectMemberConnection(userId: string, provider: MemberConnectionProvider): Promise<boolean> {
  const existing = await getMemberConnection(userId, provider);
  if (!existing || existing.status === "revoked") return false;
  if (provider === "google_calendar") {
    const credentials = googleCredentialsOf(existing);
    if (credentials) await revokeGoogleToken(credentials.refreshToken);
    forgetGoogleClient(existing.id);
  }
  if (provider === "fathom") {
    const credentials = fathomCredentialsOf(existing);
    if (credentials?.webhookId) {
      await deleteFathomWebhook(credentials.apiKey, credentials.webhookId).catch((error) => {
        console.warn(`[meetings] connection ${existing.id}: Fathom webhook not deleted: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }
  await db
    .update(memberConnections)
    .set({
      credentials: encryptCredentialText("{}"),
      status: "revoked",
      lastError: null,
      syncState: provider === "outlook_calendar" ? { accountSince: existing.syncState.accountSince ?? null } : {},
      updatedAt: new Date(),
    })
    .where(and(inOrg(memberConnections), eq(memberConnections.id, existing.id)));
  return true;
}

export async function markConnectionError(connectionId: string, message: string): Promise<void> {
  await db
    .update(memberConnections)
    .set({ status: "error", lastError: message.slice(0, 1000), updatedAt: new Date() })
    // Never one the person disconnected while the sync was running.
    .where(and(inOrg(memberConnections), eq(memberConnections.id, connectionId), ne(memberConnections.status, "revoked")));
}

/** A sync went through: its state is kept, and an earlier transient error is cleared. */
export async function markConnectionSynced(connectionId: string, syncState: MemberConnectionSyncState): Promise<void> {
  const now = new Date();
  await db
    .update(memberConnections)
    .set({ syncState, lastSyncedAt: now, lastError: null, updatedAt: now })
    .where(and(inOrg(memberConnections), eq(memberConnections.id, connectionId), inArray(memberConnections.status, ["active"])));
}

/** A sync failed for a reason that may pass (Google down, a timeout): noted, the connection stays active. */
export async function noteConnectionSyncFailure(connectionId: string, message: string): Promise<void> {
  await db
    .update(memberConnections)
    .set({ lastError: message.slice(0, 1000), updatedAt: new Date() })
    .where(and(inOrg(memberConnections), eq(memberConnections.id, connectionId)));
}

/** The organization's active connections of a provider. */
export async function activeOrgConnections(provider: MemberConnectionProvider): Promise<MemberConnection[]> {
  return db
    .select()
    .from(memberConnections)
    .where(and(inOrg(memberConnections), eq(memberConnections.provider, provider), eq(memberConnections.status, "active")))
    .orderBy(asc(memberConnections.createdAt));
}

/**
 * Active connections of a provider in EVERY organization — platform-wide on
 * purpose: this is how the meeting-sync job finds whom to visit. The caller
 * runs each in `runInOrganization(row.organizationId, …)`.
 */
export async function activeConnectionsForJob(
  provider: MemberConnectionProvider,
): Promise<{ id: string; organizationId: string; lastSyncedAt: Date | null }[]> {
  return db
    .select({ id: memberConnections.id, organizationId: memberConnections.organizationId, lastSyncedAt: memberConnections.lastSyncedAt })
    .from(memberConnections)
    .where(and(eq(memberConnections.provider, provider), eq(memberConnections.status, "active")))
    .orderBy(asc(memberConnections.organizationId), asc(memberConnections.createdAt));
}
