import "server-only";

import { and, asc, count, desc, eq, gt, inArray, isNull, lt, ne, notExists, or, sql, type SQL } from "drizzle-orm";
import { can, type OrgContext } from "@/lib/auth/context";
import { isOrgMember, listOrgMembers } from "@/lib/auth/members";
import { organizations } from "@/lib/auth/schema";
import { channelRules } from "@/lib/channels/rules.server";
import { CrmConfigurationValidationError } from "@/lib/crm/categories";
import { CrmConflictError, CrmNotFoundError } from "@/lib/crm/repository";
import { crmMeetings, crmPersonContactPolicies, crmPipelines, crmRecords, crmRecordTasks, crmSubcategories } from "@/lib/crm/schema";
import { createRecordTask } from "@/lib/crm/tasks";
import { db } from "@/lib/db";
import { companies, people, peopleContacted } from "@/lib/leads/schema";
import { isMigrationControlPaused } from "@/lib/migration/controls";
import { personName } from "@/lib/notifications/leads.server";
import { automationNotice } from "@/lib/notifications/rules";
import { addNotices } from "@/lib/notifications/store.server";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import {
  againAfterDays, AUTOMATION_LIMITS, latestSlot, nextSlot,
  type AutomationInput, type AutomationMatches, type AutomationRunView, type AutomationScope, type AutomationsResponse, type AutomationView,
} from "./rules";
import { automationRuns, automations } from "./schema";

/**
 * People's own automations. One runs as the person who made it, only while
 * they are a member, and can do two things: tell them, or add tasks. It never
 * writes to a lead.
 */

type Automation = typeof automations.$inferSelect;
const DAY_MS = 86_400_000;
const RUNS_SHOWN = 5;
const RUN_RETENTION_DAYS = 90;

const manages = (ctx: Pick<OrgContext, "roles">) => can(ctx as OrgContext, { organization: ["update"] });

// --- which leads -----------------------------------------------------------------------

function matching(scope: AutomationScope, userId: string, now: Date, taskOf: string | null): SQL {
  const quietSince = scope.quietDays ? new Date(now.getTime() - scope.quietDays * DAY_MS) : null;
  return and(
    inOrg(crmRecords), ne(crmRecords.workflowState, "closed"),
    scope.stageId ? eq(crmRecords.subcategoryId, scope.stageId) : undefined,
    scope.owner === "mine" ? eq(crmRecords.ownerUserId, userId) : scope.owner === "nobody" ? isNull(crmRecords.ownerUserId) : undefined,
    // Someone who asked not to be contacted is nobody's next task.
    notExists(db.select({ one: sql`1` }).from(crmPersonContactPolicies)
      .where(and(eq(crmPersonContactPolicies.personId, crmRecords.personId), eq(crmPersonContactPolicies.doNotContact, true)))),
    // Contact is a message either way, a mark that they were contacted elsewhere, or a meeting, also one still to come.
    quietSince ? and(
      lt(sql`coalesce(greatest(${crmRecords.lastInboundAt}, ${crmRecords.lastOutboundAt}), ${crmRecords.createdAt})`, sql`${quietSince.toISOString()}::timestamptz`),
      notExists(db.select({ one: sql`1` }).from(peopleContacted)
        .where(and(eq(peopleContacted.personId, crmRecords.personId), gt(peopleContacted.markedAt, quietSince)))),
      notExists(db.select({ one: sql`1` }).from(crmMeetings)
        .where(and(inOrg(crmMeetings), eq(crmMeetings.crmRecordId, crmRecords.id), eq(crmMeetings.status, "booked"), gt(crmMeetings.startAt, quietSince)))),
    ) : undefined,
    taskOf ? notExists(db.select({ one: sql`1` }).from(crmRecordTasks).where(and(
      inOrg(crmRecordTasks), eq(crmRecordTasks.automationId, taskOf), eq(crmRecordTasks.crmRecordId, crmRecords.id),
      or(eq(crmRecordTasks.status, "open"), gt(crmRecordTasks.createdAt, new Date(now.getTime() - againAfterDays(scope) * DAY_MS))),
    ))) : undefined,
  )!;
}

/** The leads it finds now, quietest first. `taskOf`: without those this automation gave a task lately. */
export async function findLeads(scope: AutomationScope, userId: string, options: { limit: number; taskOf?: string | null; now?: Date }): Promise<AutomationMatches> {
  const where = matching(scope, userId, options.now ?? new Date(), options.taskOf ?? null);
  const [[total], rows] = await Promise.all([
    db.select({ total: count() }).from(crmRecords).where(where),
    db.select({
      id: crmRecords.id, fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email, company: companies.name,
    }).from(crmRecords)
      .innerJoin(people, and(inOrg(people), eq(people.id, crmRecords.personId)))
      .leftJoin(companies, and(inOrg(companies), eq(companies.id, people.companyId)))
      .where(where)
      .orderBy(sql`coalesce(greatest(${crmRecords.lastInboundAt}, ${crmRecords.lastOutboundAt}), ${crmRecords.createdAt})`, asc(crmRecords.id)).limit(options.limit),
  ]);
  return { total: total?.total ?? 0, items: rows.map((row) => ({ id: row.id, name: personName(row), company: row.company, href: `/crm/records/${row.id}` })) };
}

// --- running ---------------------------------------------------------------------------

async function perform(automation: Automation, runId: string, now: Date): Promise<{ found: number; done: number }> {
  const { action, scope, userId, maxLeads } = automation;
  const taskOf = action.kind === "task" ? automation.id : null;
  const leads = await findLeads(scope, userId, { limit: maxLeads, taskOf, now });
  let done = leads.items.length;
  if (action.kind === "task") {
    done = 0;
    for (const lead of leads.items) {
      try {
        await createRecordTask(lead.id, {
          title: action.title, notes: `From the automation “${automation.name}”`, dueAt: new Date(now.getTime() + action.dueInDays * DAY_MS),
          assigneeUserId: action.assignTo === "me" ? userId : undefined, automationId: automation.id,
        }, { actorType: "system", actorRef: automation.name });
        done += 1;
      } catch (error) {
        // Closed or merged since it was found.
        if (!(error instanceof CrmConflictError || error instanceof CrmNotFoundError)) throw error;
      }
    }
  }
  if (done) await addNotices([{ userId, ...automationNotice({ id: automation.id, name: automation.name, runId }, { found: leads.total, tasks: action.kind === "task" ? done : null }) }]);
  return { found: leads.total, done };
}

async function runAutomation(automation: Automation, manual: boolean, now: Date): Promise<"ok" | "failed"> {
  const [run] = await db.insert(automationRuns)
    .values({ organizationId: currentOrganizationId(), automationId: automation.id, manual, startedAt: now }).returning({ id: automationRuns.id });
  const finish = (values: Partial<typeof automationRuns.$inferInsert>) =>
    db.update(automationRuns).set({ ...values, finishedAt: new Date() }).where(and(inOrg(automationRuns), eq(automationRuns.id, run!.id)));
  try {
    await finish({ status: "ok", ...await perform(automation, run!.id, now) });
    return "ok";
  } catch (error) {
    console.error(`[automations] ${automation.id}:`, error instanceof Error ? error.message : error);
    await finish({ status: "failed", error: "Something went wrong. It is tried again at its next time." });
    await addNotices([{ userId: automation.userId, ...automationNotice({ id: automation.id, name: automation.name, runId: run!.id }, null) }]);
    return "failed";
  }
}

export type AutomationJobSummary = { ran: number; failed: number };

/** Runs what is due in the organization in scope. Taking the slot is one atomic update, so two processes never both run it. */
export async function runDueAutomations(now = new Date()): Promise<AutomationJobSummary> {
  const summary: AutomationJobSummary = { ran: 0, failed: 0 };
  const all = await db.select().from(automations).where(and(inOrg(automations), eq(automations.enabled, true)));
  if (!all.length) return summary;
  const { timeZone } = await channelRules("general");
  for (const automation of all) {
    const slot = latestSlot(automation.schedule, timeZone, now);
    if (!slot || slot <= automation.lastSlot) continue;
    const still = await isOrgMember(automation.userId);
    const [taken] = await db.update(automations).set({ lastSlot: slot, ...(still ? {} : { enabled: false }) })
      .where(and(inOrg(automations), eq(automations.id, automation.id), eq(automations.enabled, true), lt(automations.lastSlot, slot))).returning();
    if (!taken || !still) continue;
    if (await runAutomation(taken, false, now) === "ok") summary.ran += 1;
    else summary.failed += 1;
  }
  return summary;
}

/** The `automations` job (every 5 minutes), for every organization. */
export async function runAutomations(now = new Date()): Promise<AutomationJobSummary & { organizations: number }> {
  const summary = { organizations: 0, ran: 0, failed: 0 };
  if (isMigrationControlPaused("automations")) return summary;
  // Platform-wide on purpose: this is how the job finds which organizations to visit.
  for (const { id } of await db.select({ id: organizations.id }).from(organizations)) {
    summary.organizations += 1;
    try {
      const done = await runInOrganization(id, () => runDueAutomations(now));
      summary.ran += done.ran;
      summary.failed += done.failed;
    } catch (error) {
      summary.failed += 1;
      console.error(`[automations] organization ${id}:`, error instanceof Error ? error.message : error);
    }
  }
  return summary;
}

/** Old runs, for every organization (the daily history-prune job). */
export async function pruneAutomationRuns(now = new Date()): Promise<number> {
  const rows = await db.delete(automationRuns)
    .where(lt(automationRuns.startedAt, new Date(now.getTime() - RUN_RETENTION_DAYS * DAY_MS))).returning({ id: automationRuns.id });
  return rows.length;
}

// --- the page --------------------------------------------------------------------------

/** The person's own, and everyone's for an owner or admin. */
export async function listAutomations(ctx: Pick<OrgContext, "userId" | "roles">, now = new Date()): Promise<AutomationsResponse> {
  const all = manages(ctx);
  const [rows, members, stages, { timeZone }] = await Promise.all([
    db.select().from(automations).where(and(inOrg(automations), all ? undefined : eq(automations.userId, ctx.userId))).orderBy(desc(automations.createdAt)),
    listOrgMembers(),
    db.select({ id: crmSubcategories.id, name: crmSubcategories.name, pipeline: crmPipelines.name }).from(crmSubcategories)
      .innerJoin(crmPipelines, eq(crmPipelines.id, crmSubcategories.pipelineId))
      .where(and(inOrg(crmPipelines), eq(crmPipelines.active, true), eq(crmSubcategories.active, true)))
      .orderBy(asc(crmPipelines.name), asc(crmSubcategories.sortOrder), asc(crmSubcategories.name)),
    channelRules("general"),
  ]);
  const runs = new Map<string, AutomationRunView[]>();
  if (rows.length) {
    const ranked = db.select({
      id: automationRuns.id, automationId: automationRuns.automationId, manual: automationRuns.manual, status: automationRuns.status, found: automationRuns.found,
      done: automationRuns.done, error: automationRuns.error, startedAt: automationRuns.startedAt,
      place: sql<number>`row_number() over (partition by ${automationRuns.automationId} order by ${automationRuns.startedAt} desc)`.as("place"),
    }).from(automationRuns).where(and(inOrg(automationRuns), inArray(automationRuns.automationId, rows.map((row) => row.id)))).as("ranked");
    for (const run of await db.select().from(ranked).where(sql`${ranked.place} <= ${RUNS_SHOWN}`).orderBy(asc(ranked.place))) {
      const { id, manual, status, found, done, error } = run;
      runs.set(run.automationId, [...(runs.get(run.automationId) ?? []), { id, manual, status, found, done, error, at: run.startedAt.toISOString() }]);
    }
  }
  const names = new Map(members.map((member) => [member.userId, member.name]));
  const pipelines = new Set(stages.map((stage) => stage.pipeline));
  return {
    timeZone,
    stages: stages.map((stage) => ({ id: stage.id, label: pipelines.size > 1 ? `${stage.pipeline}: ${stage.name}` : stage.name })),
    items: rows.map((row): AutomationView => ({
      id: row.id, name: row.name, enabled: row.enabled, schedule: row.schedule, scope: row.scope, action: row.action, maxLeads: row.maxLeads,
      owner: { id: row.userId, name: names.get(row.userId) ?? "Someone who left" }, canChange: true,
      nextAt: row.enabled ? nextSlot(row.schedule, timeZone, now)?.toISOString() ?? null : null, runs: runs.get(row.id) ?? [],
    })),
  };
}

/** One the person may see and change: their own, or any for an owner or admin. */
async function changeable(ctx: Pick<OrgContext, "userId" | "roles">, id: string): Promise<Automation> {
  const [row] = await db.select().from(automations)
    .where(and(inOrg(automations), eq(automations.id, id), manages(ctx) ? undefined : eq(automations.userId, ctx.userId))).limit(1);
  if (!row) throw new CrmNotFoundError("Automation", id);
  return row;
}

async function checkStage(stageId: string | null) {
  if (!stageId) return;
  const [stage] = await db.select({ id: crmSubcategories.id }).from(crmSubcategories)
    .innerJoin(crmPipelines, eq(crmPipelines.id, crmSubcategories.pipelineId)).where(and(inOrg(crmPipelines), eq(crmSubcategories.id, stageId))).limit(1);
  if (!stage) throw new CrmConfigurationValidationError("That stage does not exist any more. Choose another");
}

/** The current slot counts as taken care of, so nothing runs because of a save. */
async function currentSlot(input: Pick<AutomationInput, "schedule">, now: Date): Promise<Date> {
  return latestSlot(input.schedule, (await channelRules("general")).timeZone, now) ?? now;
}

export async function createAutomation(ctx: Pick<OrgContext, "userId">, input: AutomationInput, now = new Date()): Promise<string> {
  await checkStage(input.scope.stageId);
  const [held] = await db.select({ total: count() }).from(automations).where(and(inOrg(automations), eq(automations.userId, ctx.userId)));
  if ((held?.total ?? 0) >= AUTOMATION_LIMITS.perPerson) throw new CrmConfigurationValidationError(`You can have at most ${AUTOMATION_LIMITS.perPerson} automations. Delete one first`);
  const [row] = await db.insert(automations)
    .values({ organizationId: currentOrganizationId(), userId: ctx.userId, ...input, lastSlot: await currentSlot(input, now) }).returning({ id: automations.id });
  return row!.id;
}

export async function changeAutomation(ctx: Pick<OrgContext, "userId" | "roles">, id: string, change: AutomationInput | { enabled: boolean }, now = new Date()): Promise<void> {
  const before = await changeable(ctx, id);
  if ("scope" in change) await checkStage(change.scope.stageId);
  if ("enabled" in change && change.enabled && !(await isOrgMember(before.userId))) {
    throw new CrmConfigurationValidationError("The person it runs for has left the organization. Make a new one instead");
  }
  const lastSlot = await currentSlot("schedule" in change ? change : before, now);
  await db.update(automations).set({ ...change, lastSlot, updatedAt: now }).where(and(inOrg(automations), eq(automations.id, id)));
}

export async function deleteAutomation(ctx: Pick<OrgContext, "userId" | "roles">, id: string): Promise<void> {
  await changeable(ctx, id);
  await db.delete(automations).where(and(inOrg(automations), eq(automations.id, id)));
}

/** "Run now". Works while it is off too, so that it can be tried before it is switched on. */
export async function runNow(ctx: Pick<OrgContext, "userId" | "roles">, id: string, now = new Date()): Promise<void> {
  const automation = await changeable(ctx, id);
  if (!(await isOrgMember(automation.userId))) throw new CrmConfigurationValidationError("The person it runs for has left the organization");
  await runAutomation(automation, true, now);
}

/** The leads one finds now, whether or not they already have its task. */
export async function leadsOfAutomation(ctx: Pick<OrgContext, "userId" | "roles">, id: string): Promise<AutomationMatches> {
  const automation = await changeable(ctx, id);
  return findLeads(automation.scope, automation.userId, { limit: AUTOMATION_LIMITS.maxLeads });
}
