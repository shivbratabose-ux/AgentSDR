import "server-only";

import { sql, type SQL } from "drizzle-orm";
import { strToU8, zipSync } from "fflate";
import { db } from "@/lib/db";
import type { LeadExecutor } from "@/lib/leads/records";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { writeLog, type Actor } from "./erase.server";
import { EXPORTED, isExportedColumn } from "./exportTables";
import { belongsTo, id, idList, orgTables, type OrgTables } from "./orgTables.server";
import { footprintOf, idType } from "./person.server";
import { toCsv } from "./rules";

/** Copies of what is stored, as a ZIP of spreadsheets plus one JSON file with the same rows. */

type Rows = Record<string, unknown>[];
type Copied = { file: string; columns: string[]; rows: Rows };

async function copy(executor: LeadExecutor, tables: OrgTables, table: string, where: SQL): Promise<Copied> {
  const columns = tables.columns.get(table)!.map((column) => column.name).filter((name) => isExportedColumn(table, name));
  const rows = await executor.execute(sql`select ${sql.join(columns.map((name) => id(name)), sql`, `)} from ${id(table)} where ${where}`);
  return { file: EXPORTED[table], columns, rows: rows as unknown as Rows };
}

function pack(copies: Copied[], readme: string): Uint8Array {
  const files: Record<string, Uint8Array> = { "README.txt": strToU8(readme) };
  const json: Record<string, Rows> = {};
  for (const { file, columns, rows } of copies) {
    if (!rows.length) continue;
    // The mark tells Excel the file is UTF-8; without it accents and scripts come out broken.
    files[`${file}.csv`] = strToU8(`\uFEFF${toCsv(columns, rows)}`);
    json[file] = rows;
  }
  files["everything.json"] = strToU8(JSON.stringify(json, null, 2));
  return zipSync(files);
}

const count = (copies: Copied[]) => copies.reduce((sum, item) => sum + item.rows.length, 0);

const ABOUT_FILES = [
  "Each .csv opens in Excel or Google Sheets. everything.json has the same rows for another program.",
  "Text that a spreadsheet would run as a formula has an apostrophe in front.",
  "Passwords, keys, sign-ins to connected accounts and call sound files are not included.",
].join("\r\n");

/** Everything held about one person. Null when there is no such person. */
export async function exportPerson(personId: string, actor: Actor): Promise<Uint8Array | null> {
  const copies = await db.transaction(async (tx) => {
    const tables = await orgTables(tx);
    const footprint = await footprintOf(tx, personId);
    if (!footprint) return null;
    const ids = (table: string, more: string[] = []) => idList([...(footprint.rows.get(table) ?? []), ...more], idType(tables, table)!);
    const found: Copied[] = [];
    for (const table of new Set([...footprint.rows.keys(), "calendar_events"])) {
      if (!EXPORTED[table]) continue;
      found.push(await copy(tx, tables, table, sql`id in ${ids(table, table === "calendar_events" ? footprint.sharedEvents : [])}`));
    }
    for (const { table, column, parent } of footprint.attached) {
      if (EXPORTED[table]) found.push(await copy(tx, tables, table, sql`${id(column)} in ${ids(parent)}`));
    }
    await writeLog(tx, { action: "person_exported", actor, counts: { people: 1, rows: count(found) } });
    return found;
  }, { isolationLevel: "repeatable read" });
  return copies && pack(copies, `Everything AgentSDR holds about one person, copied on ${new Date().toISOString().slice(0, 10)}.\r\n\r\n${ABOUT_FILES}\r\n\r\nRows about shared meetings can name other people. Check them before you pass this on.\r\n`);
}

/** Everything the organization has put into AgentSDR. */
export async function exportOrganization(actor: Actor): Promise<Uint8Array> {
  const organizationId = currentOrganizationId();
  const copies = await db.transaction(async (tx) => {
    const tables = await orgTables(tx);
    const found: Copied[] = [];
    for (const table of tables.names) {
      if (EXPORTED[table]) found.push(await copy(tx, tables, table, belongsTo(tables, table, organizationId)));
    }
    const members = await tx.execute(sql`
      select u.id, u.name, u.email, m.role, m.created_at from members m join users u on u.id = m.user_id where m.organization_id = ${organizationId}`);
    found.push({ file: "team", columns: ["id", "name", "email", "role", "created_at"], rows: members as unknown as Rows });
    await writeLog(tx, { action: "organization_exported", actor, counts: { rows: count(found) } });
    return found;
  }, { isolationLevel: "repeatable read" });
  return pack(copies, `Everything your organization has in AgentSDR, copied on ${new Date().toISOString().slice(0, 10)}.\r\n\r\n${ABOUT_FILES}\r\n\r\nThis file holds personal details of many people. Keep it somewhere safe and delete it when you are done.\r\n`);
}

/** What the AI knows about how one member writes: their own settings, saved messages and learned messages. */
export async function exportOwnMemory(userId: string): Promise<Uint8Array> {
  const organizationId = currentOrganizationId();
  const tables = await orgTables(db);
  const mine = (column: string) => sql`organization_id = ${organizationId} and ${id(column)} = ${userId}`;
  const copies = [
    await copy(db, tables, "writing_profiles", mine("user_id")),
    await copy(db, tables, "writing_templates", mine("created_by_user_id")),
    await copy(db, tables, "writing_learned_messages", mine("user_id")),
  ];
  return pack(copies, `What AgentSDR's AI knows about how you write, copied on ${new Date().toISOString().slice(0, 10)}.\r\n\r\n${ABOUT_FILES}\r\n`);
}

/** The AI's conversation summaries and meeting notes. */
export async function exportSharedMemory(actor: Actor): Promise<Uint8Array> {
  const organizationId = currentOrganizationId();
  const copies = await db.transaction(async (tx) => {
    const tables = await orgTables(tx);
    const found = [
      await copy(tx, tables, "inbox_thread_insights", sql`organization_id = ${organizationId} and summary is not null`),
      await copy(tx, tables, "call_recordings", sql`organization_id = ${organizationId} and ai_notes is not null`),
    ];
    await writeLog(tx, { action: "organization_exported", actor, counts: { rows: count(found) } });
    return found;
  }, { isolationLevel: "repeatable read" });
  return pack(copies, `The summaries and notes AgentSDR's AI wrote, copied on ${new Date().toISOString().slice(0, 10)}.\r\n\r\n${ABOUT_FILES}\r\n\r\nThis file is about other people. Keep it somewhere safe and delete it when you are done.\r\n`);
}
