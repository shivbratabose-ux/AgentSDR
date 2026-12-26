/**
 * How each person writes (Settings → Writing style), one row per person and
 * organization. Built by scripts/create-writing-profiles.ts; kept in sync
 * with it by hand. Scoped (organization_id NOT NULL, src/lib/tenancy/registry.ts).
 */
import { boolean, check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizations, users } from "@/lib/auth/schema";
import { crmDrafts } from "@/lib/crm/schema";
import type { LearnedKind } from "./learning";
import type { WritingChannel, WritingFormality, WritingLength, WritingMode } from "./style";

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
    /** Whether sent messages are kept to learn from (writing_learned_messages). */
    learnFromSent: boolean("learn_from_sent").notNull().default(true),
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

/**
 * Messages kept to reuse: a person's own, or shared with the organization.
 * This and writing_learned_messages are built by
 * scripts/create-writing-templates-and-learning.ts. Both scoped.
 */
export const writingTemplates = pgTable(
  "writing_templates",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    shared: boolean("shared").notNull().default(false),
    name: text("name").notNull(),
    /** null: any channel. */
    channel: text("channel").$type<WritingChannel>(),
    subject: text("subject"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("writing_templates_org_name_idx").on(table.organizationId, table.name),
    index("writing_templates_user_idx").on(table.createdByUserId),
    check("writing_templates_channel_chk", sql`${table.channel} IN ('email', 'linkedin', 'whatsapp')`),
  ],
);

/** Messages a person wrote, edited or approved that were sent, with customer details already removed (learning.ts). */
export const writingLearnedMessages = pgTable(
  "writing_learned_messages",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    draftId: uuid("draft_id").notNull().references(() => crmDrafts.id, { onDelete: "cascade" }),
    channel: text("channel").notNull().$type<WritingChannel>(),
    kind: text("kind").notNull().$type<LearnedKind>(),
    /** What the AI had written, when the person changed it. */
    firstDraft: text("first_draft"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("writing_learned_messages_draft_uq").on(table.draftId),
    index("writing_learned_messages_org_user_idx").on(table.organizationId, table.userId, table.createdAt),
    index("writing_learned_messages_user_idx").on(table.userId),
    check("writing_learned_messages_channel_chk", sql`${table.channel} IN ('email', 'linkedin', 'whatsapp')`),
    check("writing_learned_messages_kind_chk", sql`${table.kind} IN ('edited', 'written', 'approved')`),
  ],
);
