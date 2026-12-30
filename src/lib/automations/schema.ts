import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { organizations, users } from "@/lib/auth/schema";
import type { AutomationAction, AutomationSchedule, AutomationScope } from "./rules";

/** What people asked to have watched (scripts/add-briefing-and-automations.ts). It runs as `userId`, while they are a member. */
export const automations = pgTable(
  "automations",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    schedule: jsonb("schedule").notNull().$type<AutomationSchedule>(),
    scope: jsonb("scope").notNull().$type<AutomationScope>(),
    action: jsonb("action").notNull().$type<AutomationAction>(),
    maxLeads: integer("max_leads").notNull().default(25),
    /** The latest scheduled time that is taken care of. Set to the current one on every change, so saving never runs it. */
    lastSlot: timestamp("last_slot", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("automations_org_idx").on(table.organizationId, table.createdAt),
    index("automations_user_idx").on(table.userId),
  ],
);

/** How each run went. Counts only: who was found is on the leads themselves. */
export const automationRuns = pgTable(
  "automation_runs",
  {
    organizationId: uuid("organization_id").notNull().references(() => organizations.id),
    id: uuid("id").primaryKey().defaultRandom(),
    automationId: uuid("automation_id").notNull().references(() => automations.id, { onDelete: "cascade" }),
    manual: boolean("manual").notNull().default(false),
    status: text("status").notNull().default("running").$type<"running" | "ok" | "failed">(),
    found: integer("found").notNull().default(0),
    done: integer("done").notNull().default(0),
    error: text("error"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("automation_runs_automation_idx").on(table.automationId, table.startedAt),
    index("automation_runs_org_idx").on(table.organizationId),
  ],
);
