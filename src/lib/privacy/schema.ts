import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import type { ErasedKind, PrivacyAction } from "./rules";

/** How long an organization keeps things (scripts/add-data-privacy.ts). No row or an empty value: for ever. */
export const privacySettings = pgTable(
  "privacy_settings",
  {
    organizationId: uuid("organization_id").primaryKey().references(() => organizations.id),
    /** Erase people nobody has been in touch with for this long. */
    quietLeadMonths: integer("quiet_lead_months"),
    /** Delete call recordings, transcripts and call notes this old. */
    recordingMonths: integer("recording_months"),
    /** Delete raw technical records (webhook deliveries, enrichment requests) this old. */
    technicalDays: integer("technical_days"),
    updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("privacy_settings_updated_by_idx").on(table.updatedBy),
    check("privacy_settings_quiet_lead_chk", sql`${table.quietLeadMonths} IS NULL OR ${table.quietLeadMonths} BETWEEN 3 AND 120`),
    check("privacy_settings_recording_chk", sql`${table.recordingMonths} IS NULL OR ${table.recordingMonths} BETWEEN 1 AND 120`),
    check("privacy_settings_technical_chk", sql`${table.technicalDays} IS NULL OR ${table.technicalDays} BETWEEN 7 AND 3650`),
  ],
);

/** One-way fingerprints of erased people, so no sync or import brings them back (erased.server.ts). */
export const privacyErased = pgTable(
  "privacy_erased",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    /** The same for every fingerprint of one person, so allowing them again clears all of them. */
    erasureId: uuid("erasure_id").notNull(),
    kind: text("kind").notNull().$type<ErasedKind>(),
    fingerprint: text("fingerprint").notNull(),
    /** They had unsubscribed or were Do Not Contact: that comes back if they are allowed again. */
    optedOut: boolean("opted_out").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("privacy_erased_org_kind_fingerprint_uq").on(table.organizationId, table.kind, table.fingerprint),
    check("privacy_erased_kind_chk", sql`${table.kind} IN ('email', 'linkedin', 'linkedin_id', 'phone')`),
  ],
);

/** Who erased or exported what. Never whose data it was. */
export const privacyLog = pgTable(
  "privacy_log",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    action: text("action").notNull().$type<PrivacyAction>(),
    /** Null for the daily clean-up. */
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    userName: text("user_name"),
    counts: jsonb("counts").notNull().default({}).$type<Record<string, number>>(),
    /** Recording files still to be deleted from storage; the daily clean-up retries them. */
    pendingFiles: jsonb("pending_files").notNull().default([]).$type<string[]>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("privacy_log_org_created_idx").on(table.organizationId, table.createdAt),
    index("privacy_log_user_idx").on(table.userId),
    check("privacy_log_action_chk", sql`${table.action} IN ('person_erased', 'person_exported', 'organization_exported', 'allowed_again', 'settings_changed', 'retention')`),
  ],
);
