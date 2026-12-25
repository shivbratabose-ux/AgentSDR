/**
 * The pure half of connections.ts: what a connection's encrypted credentials
 * hold, and how a connection is shown (never with its credentials).
 */
import type { MemberConnectionProvider, MemberConnectionStatus, MemberConnectionView } from "./types";

/** What a Google Calendar connection keeps, encrypted. */
export type GoogleCredentials = { refreshToken: string; scope: string | null };
/** An Outlook calendar connection keeps the same. */
export type OutlookCredentials = GoogleCredentials;

export function parseGoogleCredentials(text: string): GoogleCredentials | null {
  try {
    const value = JSON.parse(text) as { refreshToken?: unknown; scope?: unknown };
    if (typeof value?.refreshToken !== "string" || !value.refreshToken) return null;
    return { refreshToken: value.refreshToken, scope: typeof value.scope === "string" ? value.scope : null };
  } catch {
    return null;
  }
}

type ConnectionRow = {
  id: string;
  provider: MemberConnectionProvider;
  userId: string;
  accountEmail: string | null;
  status: MemberConnectionStatus;
  lastError: string | null;
  connectedAt: Date;
  lastSyncedAt: Date | null;
};

export function connectionView(
  row: ConnectionRow,
  user: { name: string | null; email: string },
  currentUserId: string,
): MemberConnectionView {
  return {
    id: row.id,
    provider: row.provider,
    userId: row.userId,
    userName: user.name?.trim() || user.email,
    userEmail: user.email,
    accountEmail: row.accountEmail,
    status: row.status,
    lastError: row.lastError,
    connectedAt: row.connectedAt.toISOString(),
    lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
    mine: row.userId === currentUserId,
  };
}
