/**
 * CRM tasks (docs/crm/multi-pipeline-plan.md, "Tasks"): the definitions a
 * stage carries (crm_stage_tasks) and the instances on a record
 * (crm_record_tasks). Entering a stage creates its tasks (stageHooks.ts);
 * close and Do Not Contact cancel every open one; a person adds, completes,
 * reopens, edits and deletes them, each writing a `task.*` event under the
 * record's current pipeline.
 *
 * Every read is scoped to the organization in scope: record tasks by their
 * own organization_id, definitions through their stage's (scoped) pipeline.
 */
import { and, asc, desc, eq, gte, ilike, inArray, isNull, lte, max, ne, or, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { companies, people } from "@/lib/leads/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { isOrgMember } from "@/lib/auth/members";
import { afterParkedSql } from "./actionGroups.server";
import { appendCrmEvent, type CrmEventActor } from "./events";
import { lockCrmRecord, type CrmRecord } from "./records";
import { CrmConflictError, CrmNotFoundError, type CrmTransaction, withCrmTransaction } from "./repository";
import { crmPipelines, crmRecords, crmRecordTasks, crmStageTasks, crmSubcategories } from "./schema";
import type { CrmRecordTask, CrmStageTask, CrmTaskCounts, CrmTaskListItem } from "./pipelineTypes";
import {
  recordTaskJson,
  sortRecordTasks,
  stageTaskJson,
  stageTaskTransition,
  type CreateStageTaskInput,
  type CreateTaskInput,
  type UpdateStageTaskInput,
  type UpdateTaskInput,
} from "./taskRules";
import { escapeLike, TASK_LIST_LIMIT, type TaskListQuery } from "./taskView";

export const TASK_EVENTS = {
  created: "task.created",
  completed: "task.completed",
  reopened: "task.reopened",
  updated: "task.updated",
  deleted: "task.deleted",
} as const;

/**
 * Open tasks due by `until`, on leads that are not closed, for the pages and
 * notices that put them on someone's desk. "Follow up later" puts off what
 * was already due, here as in Action required.
 */
export function openTasksDueBy(until: Date) {
  return db.select({
    id: crmRecordTasks.id, title: crmRecordTasks.title, dueAt: crmRecordTasks.dueAt,
    recordId: crmRecordTasks.crmRecordId, assigneeUserId: crmRecordTasks.assigneeUserId,
  }).from(crmRecordTasks)
    .innerJoin(crmRecords, eq(crmRecords.id, crmRecordTasks.crmRecordId))
    .where(and(
      inOrg(crmRecordTasks), inOrg(crmRecords), eq(crmRecordTasks.status, "open"), lte(crmRecordTasks.dueAt, until),
      ne(crmRecords.workflowState, "closed"),
      afterParkedSql(sql`${crmRecordTasks.dueAt}`, sql`${crmRecordTasks.crmRecordId}`),
    ));
}

export type TaskActor = { actorRef?: string | null; actorType?: CrmEventActor };

// --- stage entry, close, Do Not Contact --------------------------------------------

/**
 * The record entered its current stage (stageHooks.ts): cancel its open tasks
 * from other stages' definitions and create the new stage's
 * (taskRules.ts stageTaskTransition). Runs in the caller's transaction, with
 * the record row already holding the new stage, pipeline and owner.
 */
export async function applyStageTasksInTransaction(tx: CrmTransaction, recordId: string): Promise<void> {
  const current = await lockCrmRecord(tx, recordId);
  const [openTasks, definitions] = await Promise.all([
    tx.select({ id: crmRecordTasks.id, stageTaskId: crmRecordTasks.stageTaskId, subcategoryId: crmRecordTasks.subcategoryId })
      .from(crmRecordTasks)
      .where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.crmRecordId, current.id), eq(crmRecordTasks.status, "open"))),
    current.subcategoryId
      ? tx.select({
        id: crmStageTasks.id,
        title: crmStageTasks.title,
        dueAfterMinutes: crmStageTasks.dueAfterMinutes,
        position: crmStageTasks.position,
        active: crmStageTasks.active,
      })
        .from(crmStageTasks)
        .where(and(inOrg(crmStageTasks), eq(crmStageTasks.subcategoryId, current.subcategoryId)))
      : Promise.resolve([]),
  ]);
  const now = new Date();
  const plan = stageTaskTransition({
    openTasks,
    subcategoryId: current.subcategoryId,
    definitions,
    ownerUserId: current.ownerUserId,
    now,
  });
  if (plan.cancelIds.length) {
    await tx.update(crmRecordTasks).set({ status: "cancelled", updatedAt: now })
      .where(and(inOrg(crmRecordTasks), inArray(crmRecordTasks.id, plan.cancelIds), eq(crmRecordTasks.status, "open")));
  }
  if (plan.create.length) {
    await tx.insert(crmRecordTasks).values(plan.create.map((task) => ({
      organizationId: currentOrganizationId(),
      crmRecordId: current.id,
      stageTaskId: task.stageTaskId,
      subcategoryId: current.subcategoryId,
      title: task.title,
      assigneeUserId: task.assigneeUserId,
      dueAt: task.dueAt,
      status: "open" as const,
    }))).onConflictDoNothing();
  }
}

/** Close and Do Not Contact: every open task of the record is cancelled (hand-made ones too). Returns how many. */
export async function cancelOpenRecordTasksInTransaction(tx: CrmTransaction, recordId: string): Promise<number> {
  const cancelled = await tx.update(crmRecordTasks).set({ status: "cancelled", updatedAt: new Date() })
    .where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.crmRecordId, recordId), eq(crmRecordTasks.status, "open")))
    .returning({ id: crmRecordTasks.id });
  return cancelled.length;
}

/**
 * A record's owner changed: its open tasks that were the old owner's (or
 * nobody's) follow the new owner; tasks someone assigned to another person stay.
 */
export async function reassignOpenTasksInTransaction(
  tx: CrmTransaction,
  input: { recordId: string; fromUserId: string | null; toUserId: string | null },
): Promise<void> {
  const open = await tx.select({ id: crmRecordTasks.id, assigneeUserId: crmRecordTasks.assigneeUserId })
    .from(crmRecordTasks)
    .where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.crmRecordId, input.recordId), eq(crmRecordTasks.status, "open")));
  const ids = open.filter((task) => task.assigneeUserId === null || task.assigneeUserId === input.fromUserId).map((task) => task.id);
  if (!ids.length) return;
  await tx.update(crmRecordTasks).set({ assigneeUserId: input.toUserId, updatedAt: new Date() })
    .where(and(inOrg(crmRecordTasks), inArray(crmRecordTasks.id, ids)));
}

// --- reads --------------------------------------------------------------------------

/** A record's tasks: open first by due time, then done and cancelled, newest first. Open only with `openOnly`. */
export async function listRecordTasks(recordId: string, options: { openOnly?: boolean } = {}): Promise<CrmRecordTask[]> {
  const rows = await db.select().from(crmRecordTasks)
    .where(and(
      inOrg(crmRecordTasks),
      eq(crmRecordTasks.crmRecordId, recordId),
      options.openOnly ? eq(crmRecordTasks.status, "open") : undefined,
    ));
  return sortRecordTasks(rows).map(recordTaskJson);
}

/** The record, in the organization in scope; a 404 otherwise. */
async function recordInOrg(recordId: string) {
  const [record] = await db.select({ id: crmRecords.id }).from(crmRecords)
    .where(and(inOrg(crmRecords), eq(crmRecords.id, recordId))).limit(1);
  if (!record) throw new CrmNotFoundError("CRM record", recordId);
  return record;
}

/** GET /api/crm/records/:id/tasks — every task of the record (404 for another organization's). */
export async function listTasksForRecord(recordId: string): Promise<CrmRecordTask[]> {
  await recordInOrg(recordId);
  return listRecordTasks(recordId);
}

// --- person actions -----------------------------------------------------------------

async function assertAssignable(tx: CrmTransaction, userId: string | null | undefined) {
  if (userId && !(await isOrgMember(userId, tx))) {
    throw new CrmConflictError("The assignee must be a member of this organization");
  }
}

function taskEventData(task: typeof crmRecordTasks.$inferSelect) {
  return {
    taskId: task.id,
    title: task.title,
    status: task.status,
    dueAt: task.dueAt.toISOString(),
    assigneeUserId: task.assigneeUserId,
    stageTaskId: task.stageTaskId,
  };
}

async function appendTaskEvent(
  tx: CrmTransaction,
  record: CrmRecord,
  eventType: (typeof TASK_EVENTS)[keyof typeof TASK_EVENTS],
  actor: TaskActor,
  data: { from?: Record<string, unknown> | null; to?: Record<string, unknown> | null },
) {
  await appendCrmEvent(tx, {
    personId: record.personId,
    crmRecordId: record.id,
    pipelineId: record.pipelineId,
    eventType,
    actorType: actor.actorType ?? "authenticated_operator",
    actorRef: actor.actorRef,
    fromData: data.from ?? null,
    toData: data.to ?? null,
    contextVersion: record.contextVersion,
  });
}

/** A task added by hand ("next step"); assigned to the record's owner unless `assigneeUserId` says otherwise. */
export function createRecordTask(recordId: string, input: CreateTaskInput, actor: TaskActor = {}): Promise<CrmRecordTask> {
  return withCrmTransaction((tx) => createRecordTaskInTransaction(tx, recordId, input, actor));
}

export async function createRecordTaskInTransaction(tx: CrmTransaction, recordId: string, input: CreateTaskInput, actor: TaskActor = {}): Promise<CrmRecordTask> {
  const record = await lockCrmRecord(tx, recordId);
  if (record.workflowState === "closed") throw new CrmConflictError("Reopen the lead before adding a task");
  const assigneeUserId = input.assigneeUserId === undefined ? record.ownerUserId : input.assigneeUserId;
  await assertAssignable(tx, assigneeUserId);
  const [task] = await tx.insert(crmRecordTasks).values({
    organizationId: currentOrganizationId(),
    crmRecordId: record.id,
    stageTaskId: null,
    automationId: input.automationId ?? null,
    subcategoryId: record.subcategoryId,
    title: input.title,
    notes: input.notes,
    assigneeUserId,
    dueAt: input.dueAt,
    status: "open",
  }).returning();
  if (!task) throw new Error("CRM task insert did not return a row");
  await appendTaskEvent(tx, record, TASK_EVENTS.created, actor, { to: taskEventData(task) });
  return recordTaskJson(task);
}

async function lockTask(tx: CrmTransaction, taskId: string) {
  const [task] = await tx.select().from(crmRecordTasks)
    .where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.id, taskId))).limit(1).for("update");
  if (!task) throw new CrmNotFoundError("CRM task", taskId);
  return task;
}

/**
 * Done / reopen / reschedule / edit. A status change writes `task.completed`
 * or `task.reopened`; any other change `task.updated` (both when a request
 * does both). A cancelled task (its stage was left, or the record closed) can
 * be reopened like a done one.
 */
export async function updateRecordTask(taskId: string, input: UpdateTaskInput, actor: TaskActor = {}): Promise<CrmRecordTask> {
  return withCrmTransaction(async (tx) => {
    const before = await lockTask(tx, taskId);
    const record = await lockCrmRecord(tx, before.crmRecordId);
    if (input.assigneeUserId !== undefined) await assertAssignable(tx, input.assigneeUserId);
    const now = new Date();
    const statusChange = input.status !== undefined && input.status !== before.status ? input.status : undefined;
    if (statusChange === "open" && record.workflowState === "closed") {
      throw new CrmConflictError("Reopen the lead before reopening its task");
    }
    const edits: Partial<typeof crmRecordTasks.$inferInsert> = {};
    if (input.title !== undefined && input.title !== before.title) edits.title = input.title;
    if (input.dueAt !== undefined && input.dueAt.getTime() !== before.dueAt.getTime()) edits.dueAt = input.dueAt;
    if (input.notes !== undefined && input.notes !== before.notes) edits.notes = input.notes;
    if (input.assigneeUserId !== undefined && input.assigneeUserId !== before.assigneeUserId) edits.assigneeUserId = input.assigneeUserId;
    if (!statusChange && !Object.keys(edits).length) return recordTaskJson(before);
    const [updated] = await tx.update(crmRecordTasks).set({
      ...edits,
      ...(statusChange === "done" ? { status: "done" as const, completedAt: now, completedBy: actor.actorRef?.trim() || null } : {}),
      ...(statusChange === "open" ? { status: "open" as const, completedAt: null, completedBy: null } : {}),
      updatedAt: now,
    }).where(eq(crmRecordTasks.id, before.id)).returning().catch((error: unknown) => {
      const code = (error as { code?: string; cause?: { code?: string } })?.code ?? (error as { cause?: { code?: string } })?.cause?.code;
      if (code === "23505") throw new CrmConflictError("This stage task is already open on the record");
      throw error;
    });
    if (!updated) throw new Error("CRM task update did not return a row");
    // Marking done with "what happened" is one event: the outcome rides on
    // `task.completed` (the lead's history shows it) instead of a separate edit.
    const outcomeOnly = statusChange === "done" && Object.keys(edits).length === 1 && edits.notes !== undefined;
    if (statusChange) {
      await appendTaskEvent(tx, record, statusChange === "done" ? TASK_EVENTS.completed : TASK_EVENTS.reopened, actor, {
        from: { taskId: before.id, title: before.title, status: before.status },
        to: { taskId: updated.id, title: updated.title, status: updated.status, ...(outcomeOnly && updated.notes ? { note: updated.notes } : {}) },
      });
    }
    if (Object.keys(edits).length && !outcomeOnly) {
      const from: Record<string, unknown> = { taskId: before.id };
      const to: Record<string, unknown> = { taskId: updated.id };
      for (const key of Object.keys(edits) as (keyof typeof edits)[]) {
        const value = (row: typeof before) => {
          const raw = row[key as keyof typeof row];
          return raw instanceof Date ? raw.toISOString() : raw ?? null;
        };
        from[key] = value(before);
        to[key] = value(updated);
      }
      to.title = updated.title;
      await appendTaskEvent(tx, record, TASK_EVENTS.updated, actor, { from, to });
    }
    return recordTaskJson(updated);
  });
}

export async function deleteRecordTask(taskId: string, actor: TaskActor = {}): Promise<{ id: string }> {
  return withCrmTransaction(async (tx) => {
    const task = await lockTask(tx, taskId);
    const record = await lockCrmRecord(tx, task.crmRecordId);
    await tx.delete(crmRecordTasks).where(eq(crmRecordTasks.id, task.id));
    await appendTaskEvent(tx, record, TASK_EVENTS.deleted, actor, { from: taskEventData(task) });
    return { id: task.id };
  });
}

// --- stage task definitions ---------------------------------------------------------

/** The stage, only within the organization in scope (through its scoped pipeline). */
async function stageInOrg(executor: Pick<CrmTransaction, "select">, subcategoryId: string) {
  const [row] = await executor
    .select({ id: crmSubcategories.id, active: crmSubcategories.active, pipelineActive: crmPipelines.active })
    .from(crmSubcategories)
    .innerJoin(crmPipelines, eq(crmPipelines.id, crmSubcategories.pipelineId))
    .where(and(inOrg(crmPipelines), eq(crmSubcategories.id, subcategoryId)))
    .limit(1);
  if (!row) throw new CrmNotFoundError("CRM subcategory", subcategoryId);
  return row;
}

/** A definition, only within the organization in scope (its own organization_id and its stage's pipeline). */
async function stageTaskInOrg(executor: Pick<CrmTransaction, "select">, id: string) {
  const [row] = await executor
    .select({ task: crmStageTasks })
    .from(crmStageTasks)
    .innerJoin(crmSubcategories, eq(crmSubcategories.id, crmStageTasks.subcategoryId))
    .innerJoin(crmPipelines, eq(crmPipelines.id, crmSubcategories.pipelineId))
    .where(and(inOrg(crmStageTasks), inOrg(crmPipelines), eq(crmStageTasks.id, id)))
    .limit(1);
  if (!row) throw new CrmNotFoundError("CRM stage task", id);
  return row.task;
}

export async function listStageTasks(subcategoryId: string): Promise<CrmStageTask[]> {
  await stageInOrg(db, subcategoryId);
  const rows = await db.select().from(crmStageTasks)
    .where(and(inOrg(crmStageTasks), eq(crmStageTasks.subcategoryId, subcategoryId)))
    .orderBy(asc(crmStageTasks.position), asc(crmStageTasks.createdAt), asc(crmStageTasks.id));
  return rows.map(stageTaskJson);
}

/** A new definition goes last. It applies to records entering the stage from now on. */
export async function createStageTask(subcategoryId: string, input: CreateStageTaskInput): Promise<CrmStageTask> {
  return withCrmTransaction(async (tx) => {
    await stageInOrg(tx, subcategoryId);
    const [last] = await tx.select({ position: max(crmStageTasks.position) }).from(crmStageTasks)
      .where(and(inOrg(crmStageTasks), eq(crmStageTasks.subcategoryId, subcategoryId)));
    const position = last?.position === null || last?.position === undefined ? 0 : Number(last.position) + 1;
    const [created] = await tx.insert(crmStageTasks).values({
      organizationId: currentOrganizationId(),
      subcategoryId,
      title: input.title,
      dueAfterMinutes: input.dueAfterMinutes,
      position,
      active: true,
    }).returning();
    if (!created) throw new Error("CRM stage task insert did not return a row");
    return stageTaskJson(created);
  });
}

/** Edits a definition; tasks already created from it keep their own title and due time. */
export async function updateStageTask(id: string, input: UpdateStageTaskInput): Promise<CrmStageTask> {
  const existing = await stageTaskInOrg(db, id);
  const [updated] = await db.update(crmStageTasks).set({ ...input, updatedAt: new Date() })
    .where(and(inOrg(crmStageTasks), eq(crmStageTasks.id, existing.id))).returning();
  if (!updated) throw new CrmNotFoundError("CRM stage task", id);
  return stageTaskJson(updated);
}

/** Deletes a definition; tasks created from it stay on their records as hand-made ones (stage_task_id set null). */
export async function deleteStageTask(id: string): Promise<{ id: string }> {
  const existing = await stageTaskInOrg(db, id);
  await db.delete(crmStageTasks).where(and(inOrg(crmStageTasks), eq(crmStageTasks.id, existing.id)));
  return { id: existing.id };
}

/**
 * Open tasks across the organization, the next due first, with whose record
 * each is on — for an assistant asking "what's due?" (crm_list_tasks).
 */
export async function listOpenTasks(input: {
  owner?: { kind: "unassigned" } | { kind: "user"; userId: string } | null;
  dueBefore?: Date;
  limit?: number;
}) {
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)));
  const rows = await db.select({ task: crmRecordTasks, personId: crmRecords.personId, fullName: people.fullName, firstName: people.firstName, lastName: people.lastName, email: people.email })
    .from(crmRecordTasks)
    .innerJoin(crmRecords, eq(crmRecords.id, crmRecordTasks.crmRecordId))
    .innerJoin(people, eq(people.id, crmRecords.personId))
    .where(and(
      inOrg(crmRecordTasks),
      inOrg(crmRecords),
      eq(crmRecordTasks.status, "open"),
      input.owner?.kind === "unassigned" ? isNull(crmRecordTasks.assigneeUserId)
        : input.owner?.kind === "user" ? eq(crmRecordTasks.assigneeUserId, input.owner.userId) : undefined,
      input.dueBefore ? lte(crmRecordTasks.dueAt, input.dueBefore) : undefined,
    ))
    .orderBy(asc(crmRecordTasks.dueAt), asc(crmRecordTasks.id))
    .limit(limit);
  return rows.map((row) => ({
    ...recordTaskJson(row.task),
    person: { id: row.personId, fullName: row.fullName, firstName: row.firstName, lastName: row.lastName, email: row.email },
  }));
}

// --- the Tasks view -----------------------------------------------------------------

const DONE_WINDOW_MS = 7 * 86_400_000;

function viewPersonName(row: { fullName: string | null; firstName: string | null; lastName: string | null; email: string | null }): string {
  const full = row.fullName?.trim();
  if (full) return full;
  const joined = [row.firstName, row.lastName].map((part) => part?.trim()).filter(Boolean).join(" ");
  return joined || row.email || "Unknown person";
}

/**
 * GET /api/crm/tasks: open tasks by due time (or those done in the last 7 days,
 * latest first) with the lead each is on, plus the counts the page's tabs show
 * for the same assignee / pipeline / search. At most TASK_LIST_LIMIT tasks.
 */
export async function listTasksForView(query: TaskListQuery, now: Date = new Date()): Promise<{ tasks: CrmTaskListItem[]; counts: CrmTaskCounts }> {
  const like = query.q ? `%${escapeLike(query.q)}%` : null;
  const filters = [
    inOrg(crmRecordTasks),
    inOrg(crmRecords),
    query.assignee.kind === "unassigned" ? isNull(crmRecordTasks.assigneeUserId)
      : query.assignee.kind === "user" ? eq(crmRecordTasks.assigneeUserId, query.assignee.userId) : undefined,
    query.pipelineId ? eq(crmRecords.pipelineId, query.pipelineId) : undefined,
    like ? or(
      ilike(crmRecordTasks.title, like),
      ilike(people.fullName, like),
      ilike(people.firstName, like),
      ilike(people.lastName, like),
      ilike(people.email, like),
      ilike(companies.name, like),
      ilike(companies.domain, like),
    ) : undefined,
  ];
  const doneSince = new Date(now.getTime() - DONE_WINDOW_MS);
  const open = eq(crmRecordTasks.status, "open");
  const [rows, [countRow]] = await Promise.all([
    db.select({
      task: crmRecordTasks,
      recordId: crmRecords.id,
      ownerUserId: crmRecords.ownerUserId,
      pipelineId: crmRecords.pipelineId,
      pipelineName: crmPipelines.name,
      stageName: crmSubcategories.name,
      fullName: people.fullName,
      firstName: people.firstName,
      lastName: people.lastName,
      email: people.email,
      companyName: companies.name,
      companyDomain: companies.domain,
    })
      .from(crmRecordTasks)
      .innerJoin(crmRecords, eq(crmRecords.id, crmRecordTasks.crmRecordId))
      .innerJoin(people, eq(people.id, crmRecords.personId))
      .innerJoin(crmPipelines, and(eq(crmPipelines.id, crmRecords.pipelineId), inOrg(crmPipelines)))
      .leftJoin(crmSubcategories, eq(crmSubcategories.id, crmRecords.subcategoryId))
      .leftJoin(companies, eq(companies.id, people.companyId))
      .where(and(
        ...filters,
        query.status === "open"
          ? eq(crmRecordTasks.status, "open")
          : and(eq(crmRecordTasks.status, "done"), gte(crmRecordTasks.completedAt, doneSince)),
      ))
      .orderBy(
        ...(query.status === "open"
          ? [asc(crmRecordTasks.dueAt), asc(crmRecordTasks.id)]
          : [desc(crmRecordTasks.completedAt), asc(crmRecordTasks.id)]),
      )
      .limit(TASK_LIST_LIMIT),
    db.select({
      // Raw sql: dates go in as ISO strings (postgres.js rejects a Date here).
      overdue: sql<number>`count(*) filter (where ${open} and ${crmRecordTasks.dueAt} < ${query.dayStart.toISOString()}::timestamptz)::int`,
      today: sql<number>`count(*) filter (where ${open} and ${crmRecordTasks.dueAt} >= ${query.dayStart.toISOString()}::timestamptz and ${crmRecordTasks.dueAt} < ${query.dayEnd.toISOString()}::timestamptz)::int`,
      upcoming: sql<number>`count(*) filter (where ${open} and ${crmRecordTasks.dueAt} >= ${query.dayEnd.toISOString()}::timestamptz)::int`,
      done7d: sql<number>`count(*) filter (where ${crmRecordTasks.status} = 'done' and ${crmRecordTasks.completedAt} >= ${doneSince.toISOString()}::timestamptz)::int`,
    }).from(crmRecordTasks)
      .innerJoin(crmRecords, eq(crmRecords.id, crmRecordTasks.crmRecordId))
      .innerJoin(people, eq(people.id, crmRecords.personId))
      .leftJoin(companies, eq(companies.id, people.companyId))
      .where(and(...filters)),
  ]);
  return {
    tasks: rows.map((row) => ({
      ...recordTaskJson(row.task),
      record: {
        id: row.recordId,
        name: viewPersonName(row),
        company: row.companyName,
        companyDomain: row.companyDomain,
        stageName: row.stageName,
        pipelineId: row.pipelineId,
        pipelineName: row.pipelineName,
        ownerUserId: row.ownerUserId,
      },
    })),
    counts: {
      overdue: Number(countRow?.overdue ?? 0),
      today: Number(countRow?.today ?? 0),
      upcoming: Number(countRow?.upcoming ?? 0),
      done7d: Number(countRow?.done7d ?? 0),
    },
  };
}

/**
 * One action over many tasks, each through updateRecordTask (its own
 * transaction, events and membership check): a task that fails is reported
 * and the rest still go through.
 */
export async function bulkUpdateTasks(
  ids: readonly string[],
  update: UpdateTaskInput,
  actor: TaskActor = {},
): Promise<{ updated: number; failed: Array<{ id: string; error: string }> }> {
  let updated = 0;
  const failed: Array<{ id: string; error: string }> = [];
  const CONCURRENCY = 4;
  for (let start = 0; start < ids.length; start += CONCURRENCY) {
    await Promise.all(ids.slice(start, start + CONCURRENCY).map(async (id) => {
      try {
        await updateRecordTask(id, update, actor);
        updated += 1;
      } catch (error) {
        failed.push({ id, error: error instanceof Error ? error.message : "Could not update the task" });
      }
    }));
  }
  return { updated, failed };
}
