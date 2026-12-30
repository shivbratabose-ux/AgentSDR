/**
 * Pure rules for CRM tasks (docs/crm/multi-pipeline-plan.md, "Tasks"): what
 * entering a stage does to a record's tasks, and the validation of every
 * task request. No database access — tasks.ts reads the rows and asks these.
 */
import type { CrmStageTask, CrmRecordTask } from "./pipelineTypes";

export const TASK_TITLE_MAX = 200;
export const TASK_NOTES_MAX = 4_000;
/** A stage task is due at most a year after the stage is entered. */
export const STAGE_TASK_MAX_DUE_AFTER_MINUTES = 365 * 24 * 60;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

// --- entering a stage ---------------------------------------------------------------

export type OpenTaskForTransition = {
  id: string;
  /** null = added by hand: never cancelled by a stage change. */
  stageTaskId: string | null;
  /** The stage the record was in when the task was created. */
  subcategoryId: string | null;
};

export type StageTaskDefinition = {
  id: string;
  title: string;
  dueAfterMinutes: number;
  position: number;
  active: boolean;
};

export type StageTaskTransition = {
  /** Open tasks to cancel. */
  cancelIds: string[];
  /** Tasks to create, one per active definition of the new stage not already open. */
  create: Array<{ stageTaskId: string; title: string; dueAt: Date; assigneeUserId: string | null }>;
};

/**
 * What entering `subcategoryId` does to a record's open tasks: every open task
 * that came from a stage definition and was not created in the new stage is
 * cancelled — the previous stage's, and on a move between pipelines the old
 * pipeline's — while hand-made tasks stay. Then one task per active definition
 * of the new stage, due `dueAfterMinutes` after `now`, assigned to the record's
 * owner. A definition that already has an open instance (re-entering a stage
 * whose task was never cancelled) is not created twice — the partial unique
 * index crm_record_tasks_open_stage_task_uq would refuse it anyway.
 */
export function stageTaskTransition(input: {
  openTasks: readonly OpenTaskForTransition[];
  subcategoryId: string | null;
  definitions: readonly StageTaskDefinition[];
  ownerUserId: string | null;
  now: Date;
}): StageTaskTransition {
  const cancelIds: string[] = [];
  const stillOpen = new Set<string>();
  for (const task of input.openTasks) {
    if (!task.stageTaskId) continue;
    if (input.subcategoryId && task.subcategoryId === input.subcategoryId) stillOpen.add(task.stageTaskId);
    else cancelIds.push(task.id);
  }
  const create = input.subcategoryId
    ? [...input.definitions]
      .filter((definition) => definition.active && !stillOpen.has(definition.id))
      .sort((a, b) => a.position - b.position || a.title.localeCompare(b.title))
      .map((definition) => ({
        stageTaskId: definition.id,
        title: definition.title,
        dueAt: taskDueAt(input.now, definition.dueAfterMinutes),
        assigneeUserId: input.ownerUserId,
      }))
    : [];
  return { cancelIds, create };
}

export function taskDueAt(now: Date, dueAfterMinutes: number): Date {
  return new Date(now.getTime() + Math.max(0, dueAfterMinutes) * 60_000);
}

// --- request parsing ----------------------------------------------------------------

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function unknownKeys(value: Record<string, unknown>, allowed: readonly string[]): string | null {
  const extras = Object.keys(value).filter((key) => !allowed.includes(key));
  return extras.length ? `Unknown field${extras.length === 1 ? "" : "s"}: ${extras.join(", ")}` : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function title(value: unknown): ParseResult<string> {
  if (typeof value !== "string") return { ok: false, error: "title must be a string" };
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return { ok: false, error: "title is required" };
  if (clean.length > TASK_TITLE_MAX) return { ok: false, error: `title must be at most ${TASK_TITLE_MAX} characters` };
  return { ok: true, value: clean };
}

function dueAt(value: unknown): ParseResult<Date> {
  const parsed = typeof value === "string" ? new Date(value) : null;
  if (!parsed || Number.isNaN(parsed.getTime())) return { ok: false, error: "dueAt must be an ISO 8601 timestamp" };
  return { ok: true, value: parsed };
}

function notes(value: unknown): ParseResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false, error: "notes must be a string or null" };
  const clean = value.trim();
  if (clean.length > TASK_NOTES_MAX) return { ok: false, error: `notes must be at most ${TASK_NOTES_MAX} characters` };
  return { ok: true, value: clean || null };
}

function assignee(value: unknown): ParseResult<string | null> {
  if (value === null) return { ok: true, value: null };
  if (!isUuid(value)) return { ok: false, error: "assigneeUserId must be a user id or null" };
  return { ok: true, value };
}

function dueAfterMinutes(value: unknown): ParseResult<number> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    return { ok: false, error: "dueAfterMinutes must be a non-negative integer" };
  }
  if (value > STAGE_TASK_MAX_DUE_AFTER_MINUTES) {
    return { ok: false, error: `dueAfterMinutes must be at most ${STAGE_TASK_MAX_DUE_AFTER_MINUTES} (a year)` };
  }
  return { ok: true, value };
}

export type CreateTaskInput = {
  title: string;
  dueAt: Date;
  notes: string | null;
  /** undefined = the record's owner. */
  assigneeUserId?: string | null;
  /** The automation adding it; never taken from a request. */
  automationId?: string;
};

/** POST /api/crm/records/:id/tasks */
export function parseCreateTask(value: unknown): ParseResult<CreateTaskInput> {
  const body = asObject(value);
  if (!body) return { ok: false, error: "Request body must be a JSON object" };
  const extra = unknownKeys(body, ["title", "dueAt", "notes", "assigneeUserId"]);
  if (extra) return { ok: false, error: extra };
  const parsedTitle = title(body.title);
  if (!parsedTitle.ok) return parsedTitle;
  const parsedDue = dueAt(body.dueAt);
  if (!parsedDue.ok) return parsedDue;
  const parsedNotes = body.notes === undefined ? { ok: true as const, value: null } : notes(body.notes);
  if (!parsedNotes.ok) return parsedNotes;
  const result: CreateTaskInput = { title: parsedTitle.value, dueAt: parsedDue.value, notes: parsedNotes.value };
  if (body.assigneeUserId !== undefined) {
    const parsedAssignee = assignee(body.assigneeUserId);
    if (!parsedAssignee.ok) return parsedAssignee;
    result.assigneeUserId = parsedAssignee.value;
  }
  return { ok: true, value: result };
}

export type UpdateTaskInput = {
  status?: "open" | "done";
  title?: string;
  dueAt?: Date;
  notes?: string | null;
  assigneeUserId?: string | null;
};

/** PATCH /api/crm/tasks/:id */
export function parseUpdateTask(value: unknown): ParseResult<UpdateTaskInput> {
  const body = asObject(value);
  if (!body) return { ok: false, error: "Request body must be a JSON object" };
  const extra = unknownKeys(body, ["status", "title", "dueAt", "notes", "assigneeUserId"]);
  if (extra) return { ok: false, error: extra };
  const result: UpdateTaskInput = {};
  if (body.status !== undefined) {
    if (body.status !== "open" && body.status !== "done") return { ok: false, error: "status must be open or done" };
    result.status = body.status;
  }
  if (body.title !== undefined) {
    const parsed = title(body.title);
    if (!parsed.ok) return parsed;
    result.title = parsed.value;
  }
  if (body.dueAt !== undefined) {
    const parsed = dueAt(body.dueAt);
    if (!parsed.ok) return parsed;
    result.dueAt = parsed.value;
  }
  if (body.notes !== undefined) {
    const parsed = notes(body.notes);
    if (!parsed.ok) return parsed;
    result.notes = parsed.value;
  }
  if (body.assigneeUserId !== undefined) {
    const parsed = assignee(body.assigneeUserId);
    if (!parsed.ok) return parsed;
    result.assigneeUserId = parsed.value;
  }
  if (!Object.keys(result).length) return { ok: false, error: "At least one field is required" };
  return { ok: true, value: result };
}

export const BULK_TASKS_MAX = 500;

export type BulkTasksInput = { ids: string[]; update: UpdateTaskInput };

/**
 * POST /api/crm/tasks/bulk { ids, action, assigneeUserId?, dueAt? }: one
 * action for up to 500 tasks, expressed as the update each task gets.
 * Duplicate ids are applied once.
 */
export function parseBulkTasks(value: unknown): ParseResult<BulkTasksInput> {
  const body = asObject(value);
  if (!body) return { ok: false, error: "Request body must be a JSON object" };
  const extra = unknownKeys(body, ["ids", "action", "assigneeUserId", "dueAt"]);
  if (extra) return { ok: false, error: extra };
  if (!Array.isArray(body.ids) || !body.ids.length) return { ok: false, error: "ids must be a non-empty array of task ids" };
  if (body.ids.length > BULK_TASKS_MAX) return { ok: false, error: `ids must have at most ${BULK_TASKS_MAX} tasks` };
  if (!body.ids.every(isUuid)) return { ok: false, error: "ids must all be task ids" };
  const ids = [...new Set(body.ids as string[])];
  switch (body.action) {
    case "assign": {
      if (body.dueAt !== undefined) return { ok: false, error: "dueAt does not apply to assign" };
      if (body.assigneeUserId === undefined) return { ok: false, error: "assigneeUserId is required to assign (null unassigns)" };
      const parsed = assignee(body.assigneeUserId);
      if (!parsed.ok) return parsed;
      return { ok: true, value: { ids, update: { assigneeUserId: parsed.value } } };
    }
    case "reschedule": {
      if (body.assigneeUserId !== undefined) return { ok: false, error: "assigneeUserId does not apply to reschedule" };
      if (body.dueAt === undefined) return { ok: false, error: "dueAt is required to reschedule" };
      const parsed = dueAt(body.dueAt);
      if (!parsed.ok) return parsed;
      return { ok: true, value: { ids, update: { dueAt: parsed.value } } };
    }
    case "done":
    case "reopen": {
      if (body.assigneeUserId !== undefined || body.dueAt !== undefined) return { ok: false, error: `${body.action} takes only ids` };
      return { ok: true, value: { ids, update: { status: body.action === "done" ? "done" : "open" } } };
    }
    default:
      return { ok: false, error: "action must be assign, reschedule, done or reopen" };
  }
}

export type CreateStageTaskInput = { title: string; dueAfterMinutes: number };

/** POST /api/crm/subcategories/:id/tasks */
export function parseCreateStageTask(value: unknown): ParseResult<CreateStageTaskInput> {
  const body = asObject(value);
  if (!body) return { ok: false, error: "Request body must be a JSON object" };
  const extra = unknownKeys(body, ["title", "dueAfterMinutes"]);
  if (extra) return { ok: false, error: extra };
  const parsedTitle = title(body.title);
  if (!parsedTitle.ok) return parsedTitle;
  const parsedDue = dueAfterMinutes(body.dueAfterMinutes ?? 0);
  if (!parsedDue.ok) return parsedDue;
  return { ok: true, value: { title: parsedTitle.value, dueAfterMinutes: parsedDue.value } };
}

export type UpdateStageTaskInput = { title?: string; dueAfterMinutes?: number; position?: number; active?: boolean };

/** PATCH /api/crm/stage-tasks/:id */
export function parseUpdateStageTask(value: unknown): ParseResult<UpdateStageTaskInput> {
  const body = asObject(value);
  if (!body) return { ok: false, error: "Request body must be a JSON object" };
  const extra = unknownKeys(body, ["title", "dueAfterMinutes", "position", "active"]);
  if (extra) return { ok: false, error: extra };
  const result: UpdateStageTaskInput = {};
  if (body.title !== undefined) {
    const parsed = title(body.title);
    if (!parsed.ok) return parsed;
    result.title = parsed.value;
  }
  if (body.dueAfterMinutes !== undefined) {
    const parsed = dueAfterMinutes(body.dueAfterMinutes);
    if (!parsed.ok) return parsed;
    result.dueAfterMinutes = parsed.value;
  }
  if (body.position !== undefined) {
    if (typeof body.position !== "number" || !Number.isSafeInteger(body.position) || body.position < 0) {
      return { ok: false, error: "position must be a non-negative integer" };
    }
    result.position = body.position;
  }
  if (body.active !== undefined) {
    if (typeof body.active !== "boolean") return { ok: false, error: "active must be a boolean" };
    result.active = body.active;
  }
  if (!Object.keys(result).length) return { ok: false, error: "At least one field is required" };
  return { ok: true, value: result };
}

// --- JSON shapes --------------------------------------------------------------------

type RecordTaskRow = {
  id: string;
  crmRecordId: string;
  stageTaskId: string | null;
  subcategoryId: string | null;
  title: string;
  notes: string | null;
  assigneeUserId: string | null;
  dueAt: Date;
  status: CrmRecordTask["status"];
  completedAt: Date | null;
  completedBy: string | null;
  createdAt: Date;
};

export function recordTaskJson(row: RecordTaskRow): CrmRecordTask {
  return {
    id: row.id,
    crmRecordId: row.crmRecordId,
    stageTaskId: row.stageTaskId,
    subcategoryId: row.subcategoryId,
    title: row.title,
    notes: row.notes,
    assigneeUserId: row.assigneeUserId,
    dueAt: new Date(row.dueAt).toISOString(),
    status: row.status,
    completedAt: row.completedAt ? new Date(row.completedAt).toISOString() : null,
    completedBy: row.completedBy,
    createdAt: new Date(row.createdAt).toISOString(),
  };
}

export function stageTaskJson(row: StageTaskDefinition & { subcategoryId: string }): CrmStageTask {
  return {
    id: row.id,
    subcategoryId: row.subcategoryId,
    title: row.title,
    dueAfterMinutes: row.dueAfterMinutes,
    position: row.position,
    active: row.active,
  };
}

/** Open tasks first by due time, then the rest newest first: how a record lists them. */
export function sortRecordTasks<T extends { status: string; dueAt: Date | string; createdAt: Date | string; id: string }>(tasks: readonly T[]): T[] {
  const time = (value: Date | string) => new Date(value).getTime();
  return [...tasks].sort((a, b) => {
    const aOpen = a.status === "open" ? 0 : 1;
    const bOpen = b.status === "open" ? 0 : 1;
    if (aOpen !== bOpen) return aOpen - bOpen;
    if (aOpen === 0) return time(a.dueAt) - time(b.dueAt) || (a.id < b.id ? -1 : 1);
    return time(b.createdAt) - time(a.createdAt) || (a.id < b.id ? -1 : 1);
  });
}
