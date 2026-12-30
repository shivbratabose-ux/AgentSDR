import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import type { NotificationKind, SwitchableKind } from "./rules";

/** What each person was told (scripts/create-notifications.ts). Always read with the organization AND the person. */
export const notifications = pgTable(
  "notifications",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().$type<NotificationKind>(),
    /** The thing it is about, e.g. "task:<id>:<due time>": a person is told once. */
    dedupeKey: text("dedupe_key").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    /** A path in the app. */
    href: text("href").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Read by the person, or an approval that has been decided. Other notices that stop being true are deleted. */
    readAt: timestamp("read_at", { withTimezone: true }),
    emailedAt: timestamp("emailed_at", { withTimezone: true }),
  },
  (table) => [
    uniqueIndex("notifications_org_user_key_uq").on(table.organizationId, table.userId, table.dedupeKey),
    index("notifications_org_user_created_idx").on(table.organizationId, table.userId, table.createdAt),
    index("notifications_unread_idx").on(table.organizationId, table.userId).where(sql`${table.readAt} IS NULL`),
    index("notifications_user_idx").on(table.userId),
  ],
);

/** No row: everything in the app, no email. */
export const notificationPreferences = pgTable(
  "notification_preferences",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    offKinds: jsonb("off_kinds").notNull().default([]).$type<SwitchableKind[]>(),
    email: boolean("email").notNull().default(false),
    /** When their daily briefing comes, "HH:MM" in the organization's time zone; null is off. */
    briefingAt: text("briefing_at"),
    briefingWeekdays: boolean("briefing_weekdays").notNull().default(true),
    /** Emails go out at most once an hour (EMAIL_GAP_MINUTES). */
    lastEmailedAt: timestamp("last_emailed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("notification_preferences_org_user_uq").on(table.organizationId, table.userId),
    index("notification_preferences_user_idx").on(table.userId),
  ],
);
