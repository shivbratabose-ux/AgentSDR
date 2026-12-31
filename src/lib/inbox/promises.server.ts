import "server-only";

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { CrmConfigurationValidationError } from "@/lib/crm/categories";
import { CrmRequestError } from "@/lib/crm/http";
import { personCrmRecordIdSql } from "@/lib/crm/records";
import { withCrmTransaction, type CrmTransaction } from "@/lib/crm/repository";
import { crmRecordTasks } from "@/lib/crm/schema";
import { createRecordTaskInTransaction, type TaskActor } from "@/lib/crm/tasks";
import { channelRules } from "@/lib/channels/rules.server";
import { db } from "@/lib/db";
import { people } from "@/lib/leads/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { localDay, openPromises, parseTaskDay, promiseTask, promiseView, type PromiseTaskState, type PromiseView, type ThreadPromise } from "./promises";
import { inboxContacts, inboxThreadInsights } from "./schema";

/** Promises found in email conversations: showing them, and what a person does with one. */

export async function organizationTimeZone(): Promise<string> {
  return (await channelRules("general")).timeZone || "UTC";
}

/** The open ones, ours first, each with how its task stands. */
export async function promiseViews(promises: readonly ThreadPromise[], now = new Date()): Promise<PromiseView[]> {
  const open = openPromises(promises);
  const taskIds = open.flatMap((promise) => promise.taskId ?? []);
  const tasks = taskIds.length
    ? await db.select({ id: crmRecordTasks.id, status: crmRecordTasks.status }).from(crmRecordTasks).where(and(inOrg(crmRecordTasks), inArray(crmRecordTasks.id, taskIds)))
    : [];
  const states = new Map(tasks.map((task) => [task.id, task.status as PromiseTaskState]));
  const today = localDay(await organizationTimeZone(), now);
  return open.map((promise) => promiseView(promise, today, (promise.taskId && states.get(promise.taskId)) || null))
    .sort((a, b) => Number(b.who === "us") - Number(a.who === "us") || a.date.localeCompare(b.date));
}

/** The conversation's row, locked, so two clicks cannot both act on one promise. */
async function lockPromise(tx: CrmTransaction, contactId: string, promiseId: string) {
  const [row] = await tx.select({ id: inboxThreadInsights.id, promises: inboxThreadInsights.promises }).from(inboxThreadInsights)
    .where(and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.contactId, contactId))).limit(1).for("update");
  const promise = openPromises(row?.promises).find((item) => item.id === promiseId);
  if (!row || !promise) throw new CrmRequestError("This promise is no longer listed. Reload the conversation.", 404, "NOT_FOUND");
  const save = (change: Partial<ThreadPromise>) => tx.update(inboxThreadInsights)
    .set({ promises: row.promises!.map((item) => (item.id === promiseId ? { ...item, ...change } : item)), updatedAt: new Date() })
    .where(and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.id, row.id)));
  return { promise, save };
}

/** Makes the follow-up task of a promise on the person's CRM lead, once. */
export async function addPromiseTask(contactId: string, promiseId: string, day: unknown, actor: TaskActor = {}, now = new Date()): Promise<void> {
  const timeZone = await organizationTimeZone();
  const chosen = parseTaskDay(day, localDay(timeZone, now));
  if ("error" in chosen) throw new CrmConfigurationValidationError(chosen.error);
  await withCrmTransaction(async (tx) => {
    const { promise, save } = await lockPromise(tx, contactId, promiseId);
    const taskById = async (id: string) => (await tx.select({ status: crmRecordTasks.status }).from(crmRecordTasks)
      .where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.id, id))).limit(1))[0];
    const before = promise.taskId ? await taskById(promise.taskId) : undefined;
    if (before && before.status !== "cancelled") return;
    const [lead] = await tx.select({ recordId: sql<string | null>`${personCrmRecordIdSql(people.id)}` }).from(inboxContacts)
      .innerJoin(people, and(inOrg(people), sql`lower(${people.email}) = lower(${inboxContacts.email})`))
      .where(and(inOrg(inboxContacts), eq(inboxContacts.id, contactId), sql`${personCrmRecordIdSql(people.id)} IS NOT NULL`)).limit(1);
    if (!lead?.recordId) throw new CrmRequestError("Tasks belong to a lead, and this person is not in the CRM yet. Add them to the CRM first.", 409, "NO_LEAD");
    const task = promiseTask(promise, chosen.day, timeZone, now);
    // Deleting the summary forgets which task came from it; the same open task is not made twice.
    const [same] = await tx.select({ id: crmRecordTasks.id }).from(crmRecordTasks)
      .where(and(inOrg(crmRecordTasks), eq(crmRecordTasks.crmRecordId, lead.recordId), eq(crmRecordTasks.status, "open"), eq(crmRecordTasks.title, task.title)))
      .orderBy(asc(crmRecordTasks.createdAt)).limit(1);
    const made = same ?? await createRecordTaskInTransaction(tx, lead.recordId, task, actor);
    await save({ taskId: made.id });
  });
}

/** "Not a promise": it goes from the list and is not offered again. A task made from it stays. */
export async function removePromise(contactId: string, promiseId: string): Promise<void> {
  await withCrmTransaction(async (tx) => {
    const { save } = await lockPromise(tx, contactId, promiseId);
    await save({ active: false, removed: true });
  });
}

export async function promisesOfContact(contactId: string): Promise<PromiseView[]> {
  const [row] = await db.select({ promises: inboxThreadInsights.promises }).from(inboxThreadInsights)
    .where(and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.contactId, contactId))).limit(1);
  return promiseViews(row?.promises ?? []);
}
