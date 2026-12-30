import "server-only";

import { and, count, desc, eq, inArray, isNull, lt } from "drizzle-orm";
import { db } from "@/lib/db";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { NOTIFICATION_LIST_LIMIT, NOTIFICATION_RETENTION_DAYS, type NewNotice, type NotificationKind, type NotificationListResponse, type NotificationSettings } from "./rules";
import { notificationPreferences, notifications } from "./schema";

/** A notice belongs to one person: the organization alone is never enough. */
const own = (userId: string) => and(inOrg(notifications), eq(notifications.userId, userId));

export async function countUnread(userId: string): Promise<number> {
  const [row] = await db.select({ total: count() }).from(notifications).where(and(own(userId), isNull(notifications.readAt)));
  return row?.total ?? 0;
}

export async function listNotifications(userId: string): Promise<NotificationListResponse> {
  const [rows, unread] = await Promise.all([
    db.select().from(notifications).where(own(userId))
      .orderBy(desc(notifications.createdAt), desc(notifications.id)).limit(NOTIFICATION_LIST_LIMIT),
    countUnread(userId),
  ]);
  return {
    items: rows.map((row) => ({
      id: row.id, kind: row.kind, title: row.title, body: row.body, href: row.href,
      createdAt: row.createdAt.toISOString(), read: row.readAt !== null,
    })),
    unread,
  };
}

/** Marks these of the person's own notices read, or all of them (`null`). */
export async function markRead(userId: string, ids: string[] | null): Promise<void> {
  if (ids && !ids.length) return;
  await db.update(notifications).set({ readAt: new Date() })
    .where(and(own(userId), isNull(notifications.readAt), ids ? inArray(notifications.id, ids) : undefined));
}

export async function loadSettings(userId: string): Promise<NotificationSettings> {
  const settings = (await loadAllSettings()).get(userId);
  return { off: settings?.off ?? [], email: settings?.email ?? false, briefing: settings?.briefing ?? { at: null, weekdays: true } };
}

export async function loadAllSettings(): Promise<Map<string, NotificationSettings & { lastEmailedAt: Date | null }>> {
  const rows = await db.select().from(notificationPreferences).where(inOrg(notificationPreferences));
  return new Map(rows.map((row) => [row.userId, { off: row.offKinds, email: row.email, briefing: { at: row.briefingAt, weekdays: row.briefingWeekdays }, lastEmailedAt: row.lastEmailedAt }]));
}

export async function saveSettings(userId: string, settings: NotificationSettings): Promise<void> {
  const values = {
    offKinds: settings.off, email: settings.email, updatedAt: new Date(),
    briefingAt: settings.briefing.at, briefingWeekdays: settings.briefing.weekdays,
  };
  await db.insert(notificationPreferences).values({ organizationId: currentOrganizationId(), userId, ...values })
    .onConflictDoUpdate({ target: [notificationPreferences.organizationId, notificationPreferences.userId], set: values });
}

/** The kinds without a switch cannot be off. */
export const isOff = (settings: Pick<NotificationSettings, "off"> | undefined, kind: NotificationKind): boolean =>
  (settings?.off as readonly NotificationKind[] | undefined)?.includes(kind) ?? false;

/** Tells people, once per thing, leaving out what they switched off. Returns how many were new. */
export async function addNotices(notices: readonly NewNotice[]): Promise<number> {
  if (!notices.length) return 0;
  const settings = await loadAllSettings();
  const wanted = notices.filter((item) => !isOff(settings.get(item.userId), item.kind));
  let added = 0;
  for (let index = 0; index < wanted.length; index += 500) {
    const rows = await db.insert(notifications)
      .values(wanted.slice(index, index + 500).map(({ userId, kind, dedupeKey, title, body, href }) => (
        { organizationId: currentOrganizationId(), userId, kind, dedupeKey, title, body, href })))
      .onConflictDoNothing({ target: [notifications.organizationId, notifications.userId, notifications.dedupeKey] })
      .returning({ id: notifications.id });
    added += rows.length;
  }
  return added;
}

/** Old notices, for every organization (the daily history-prune job). */
export async function pruneNotifications(now = new Date()): Promise<number> {
  const rows = await db.delete(notifications)
    .where(lt(notifications.createdAt, new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * 86_400_000)))
    .returning({ id: notifications.id });
  return rows.length;
}
