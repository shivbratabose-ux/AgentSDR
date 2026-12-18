import { boolean, index, jsonb, pgTable, smallint, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { organizations } from "@/lib/auth/schema";
import { companies, people } from "@/lib/leads/schema";
import type { LeadTier, ScoreReason } from "./icp";

/**
 * Lead scoring (src/lib/scoring/). Created by scripts/create-lead-scoring-tables.ts.
 *
 * icp_profiles — the organization's Ideal Customer Profile, one per
 *   organization (created lazily: no row means the default profile).
 * lead_scores — the latest score of each person against it, recomputed on
 *   demand. Derived data: deleting every row loses nothing a recompute
 *   cannot rebuild.
 */
export const icpProfiles = pgTable(
  "icp_profiles",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    /** IcpConfig (./icp.ts), validated by parseIcpConfig before it is written. */
    config: jsonb("config").$type<unknown>().notNull(),
    updatedByUserId: uuid("updated_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("icp_profiles_org_uq").on(t.organizationId)],
);

export const leadScores = pgTable(
  "lead_scores",
  {
    organizationId: uuid("organization_id")
      .notNull()
      .references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    fit: smallint("fit").notNull(),
    intent: smallint("intent").notNull(),
    score: smallint("score").notNull(),
    tier: text("tier").notNull().$type<LeadTier>(),
    excluded: boolean("excluded").notNull().default(false),
    reasons: jsonb("reasons").$type<ScoreReason[]>().notNull().default([]),
    modelVersion: text("model_version").notNull(),
    computedAt: timestamp("computed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("lead_scores_org_person_uq").on(t.organizationId, t.personId),
    index("lead_scores_org_score_idx").on(t.organizationId, t.score),
    index("lead_scores_company_idx").on(t.companyId),
  ],
);
