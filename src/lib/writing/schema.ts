/**
 * How each person writes (Settings → Writing style), one row per person and
 * organization. Built by scripts/create-writing-profiles.ts; kept in sync
 * with it by hand. Scoped (organization_id NOT NULL, src/lib/tenancy/registry.ts).
 */
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizations, users } from "@/lib/auth/schema";
import type { WritingFormality, WritingLength, WritingMode } from "./style";

export const writingProfiles = pgTable(
  "writing_profiles",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tone: text("tone"),
    formality: text("formality").$type<WritingFormality>(),
    length: text("length").$type<WritingLength>(),
    sentenceStructure: text("sentence_structure"),
    vocabulary: text("vocabulary"),
    greeting: text("greeting"),
    signOff: text("sign_off"),
    defaultMode: text("default_mode").$type<WritingMode>(),
    /** string[]: messages the person wrote and likes. */
    examples: jsonb("examples").$type<string[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("writing_profiles_org_user_uq").on(table.organizationId, table.userId),
    index("writing_profiles_user_idx").on(table.userId),
    check("writing_profiles_formality_chk", sql`${table.formality} IN ('casual', 'neutral', 'formal')`),
    check("writing_profiles_length_chk", sql`${table.length} IN ('short', 'medium', 'long')`),
    check("writing_profiles_default_mode_chk", sql`${table.defaultMode} IN ('executive', 'professional', 'conversational', 'persuasive', 'diplomatic', 'brief', 'thought_leadership')`),
  ],
);
