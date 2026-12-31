import "server-only";

import { and, desc, eq, ilike, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { db } from "@/lib/db";
import { inboxContacts, inboxThreadInsights } from "@/lib/inbox/schema";
import { correctPromises, localDay, openPromises } from "@/lib/inbox/promises";
import { organizationTimeZone } from "@/lib/inbox/promises.server";
import { personCrmRecordIdSql } from "@/lib/crm/records";
import { people } from "@/lib/leads/schema";
import { readStoredNotes } from "@/lib/meetings/notesRules";
import { callRecordings } from "@/lib/meetings/schema";
import { inOrg } from "@/lib/tenancy/scope";
import { correctedModel, MEMORY_PAGE, wasCorrected, type MemoryCorrection, type MemoryItem, type MemoryKind, type MemoryPage } from "./rules";

/**
 * Reading, correcting and deleting what the AI keeps about conversations and
 * recorded meetings. Everyone in the organization can already read both where
 * they belong (the inbox, Meetings); this is the one place to go through them.
 */

const contains = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;
const summarized = and(isNotNull(inboxThreadInsights.summary), isNotNull(inboxThreadInsights.summarizedAt));

async function conversations(where: SQL | undefined, limit: number, offset: number): Promise<MemoryItem[]> {
  const rows = await db.select({
    id: inboxThreadInsights.id, summary: inboxThreadInsights.summary,
    openPoints: inboxThreadInsights.openPoints, promises: inboxThreadInsights.promises, model: inboxThreadInsights.model, at: inboxThreadInsights.summarizedAt,
    firstName: inboxContacts.firstName, lastName: inboxContacts.lastName, email: inboxContacts.email,
    recordId: sql<string | null>`${personCrmRecordIdSql(people.id)}`,
  }).from(inboxThreadInsights)
    .innerJoin(inboxContacts, eq(inboxContacts.id, inboxThreadInsights.contactId))
    .leftJoin(people, and(inOrg(people), sql`lower(${people.email}) = lower(${inboxContacts.email})`))
    .where(and(inOrg(inboxThreadInsights), summarized, where))
    .orderBy(desc(inboxThreadInsights.summarizedAt), desc(inboxThreadInsights.id)).limit(limit).offset(offset);
  return rows.map((row) => ({
    id: row.id, kind: "conversation", href: row.recordId ? `/crm/records/${row.recordId}` : "/outreach/inbox",
    title: [row.firstName, row.lastName].filter(Boolean).join(" ").trim() || row.email || "Unknown sender",
    summary: row.summary!, lists: {
      openPoints: row.openPoints,
      wePromised: openPromises(row.promises, "us").map((promise) => promise.what), theyPromised: openPromises(row.promises, "them").map((promise) => promise.what),
    }, corrected: wasCorrected(row.model), at: row.at!.toISOString(),
  }));
}

async function meetings(where: SQL | undefined, limit: number, offset: number): Promise<MemoryItem[]> {
  const rows = await db.select({
    id: callRecordings.id, title: callRecordings.title, notes: callRecordings.aiNotes, model: callRecordings.aiNotesModel,
    at: callRecordings.aiNotesAt, createdAt: callRecordings.createdAt, recordId: callRecordings.crmRecordId,
    loose: sql<boolean>`${callRecordings.calendarEventId} is null and ${callRecordings.crmMeetingId} is null`,
  }).from(callRecordings)
    .where(and(inOrg(callRecordings), eq(callRecordings.aiNotesStatus, "ready"), isNotNull(callRecordings.aiNotes), where))
    .orderBy(desc(callRecordings.aiNotesAt), desc(callRecordings.id)).limit(limit).offset(offset);
  return rows.flatMap((row): MemoryItem[] => {
    const notes = readStoredNotes(row.notes);
    return notes ? [{
      id: row.id, kind: "meeting", title: row.title?.trim() || "Recorded meeting",
      href: row.recordId ? `/crm/records/${row.recordId}` : row.loose ? `/crm/meetings?m=rec:${row.id}` : "/crm/meetings",
      summary: notes.summary, lists: { needs: notes.needs, objections: notes.objections, promises: notes.promises },
      corrected: wasCorrected(row.model), at: (row.at ?? row.createdAt).toISOString(),
    }] : [];
  });
}

export async function listMemory(kind: MemoryKind, options: { search?: string; offset?: number } = {}): Promise<MemoryPage> {
  const like = options.search?.trim() ? contains(options.search.trim().slice(0, 200)) : null;
  const offset = Math.max(0, options.offset ?? 0);
  const items = kind === "conversation"
    ? await conversations(like ? or(
      ilike(inboxThreadInsights.summary, like), ilike(inboxContacts.email, like),
      ilike(sql`concat_ws(' ', ${inboxContacts.firstName}, ${inboxContacts.lastName})`, like),
    ) : undefined, MEMORY_PAGE + 1, offset)
    : await meetings(like ? or(ilike(callRecordings.title, like), ilike(sql`${callRecordings.aiNotes}::text`, like)) : undefined, MEMORY_PAGE + 1, offset);
  return { items: items.slice(0, MEMORY_PAGE), more: items.length > MEMORY_PAGE };
}

async function one(kind: MemoryKind, id: string): Promise<MemoryItem> {
  const [item] = kind === "conversation"
    ? await conversations(eq(inboxThreadInsights.id, id), 1, 0)
    : await meetings(eq(callRecordings.id, id), 1, 0);
  if (!item) throw new CrmNotFoundError("Memory", id);
  return item;
}

export async function correctMemory(kind: MemoryKind, id: string, correction: MemoryCorrection): Promise<MemoryItem> {
  const now = new Date();
  if (kind === "conversation") {
    const { openPoints = [], wePromised = [], theyPromised = [] } = correction.lists;
    const today = localDay(await organizationTimeZone(), now);
    const newId = () => crypto.randomUUID();
    await db.transaction(async (tx) => {
      const own = and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.id, id), summarized);
      const [row] = await tx.select({ promises: inboxThreadInsights.promises }).from(inboxThreadInsights).where(own).limit(1).for("update");
      if (!row) return;
      const corrected = correctPromises(correctPromises(row.promises, "us", wePromised, today, newId), "them", theyPromised, today, newId);
      await tx.update(inboxThreadInsights)
        // Still null when nobody looked for promises and none was written here.
        .set({ summary: correction.summary, openPoints, promises: row.promises || corrected.length ? corrected : null, model: correctedModel(), updatedAt: now })
        .where(own);
    });
  } else {
    await db.transaction(async (tx) => {
      const own = and(inOrg(callRecordings), eq(callRecordings.id, id), eq(callRecordings.aiNotesStatus, "ready"));
      const [row] = await tx.select({ notes: callRecordings.aiNotes }).from(callRecordings).where(own).limit(1).for("update");
      const notes = readStoredNotes(row?.notes);
      if (!notes) return;
      const { needs = [], objections = [], promises = [] } = correction.lists;
      await tx.update(callRecordings)
        .set({ aiNotes: { ...notes, summary: correction.summary, needs, objections, promises }, aiNotesModel: correctedModel(), updatedAt: now })
        .where(own);
    });
  }
  return one(kind, id);
}

/** Only what the AI wrote goes: the messages, the recording and "no reply needed" stay. */
export async function forgetMemory(kind: MemoryKind, id: string): Promise<void> {
  const now = new Date();
  const gone = kind === "conversation"
    ? await db.update(inboxThreadInsights)
      .set({ summary: null, openPoints: [], promises: null, urgency: null, urgencyReason: null, coveredMessageId: null, coveredMessageAt: null, model: null, summarizedAt: null, updatedAt: now })
      .where(and(inOrg(inboxThreadInsights), eq(inboxThreadInsights.id, id), summarized)).returning({ id: inboxThreadInsights.id })
    // "skipped", not empty: empty notes are written again by themselves.
    : await db.update(callRecordings)
      .set({ aiNotes: null, aiNotesStatus: "skipped", aiNotesError: "someone deleted them.", aiNotesModel: null, aiNotesAt: now, updatedAt: now })
      .where(and(inOrg(callRecordings), eq(callRecordings.id, id), eq(callRecordings.aiNotesStatus, "ready"))).returning({ id: callRecordings.id });
  if (!gone.length) throw new CrmNotFoundError("Memory", id);
}
