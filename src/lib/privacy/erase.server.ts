import "server-only";

import { and, eq, sql, type SQL } from "drizzle-orm";
import { deleteObject } from "@/lib/calls/storage";
import { CrmConflictError } from "@/lib/crm/repository";
import { crmPersonContactPolicies } from "@/lib/crm/schema";
import { db } from "@/lib/db";
import { lockPersonIdentities, withLeadTransaction, type LeadExecutor } from "@/lib/leads/records";
import { people } from "@/lib/leads/schema";
import { suppressionList } from "@/lib/outreach/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { fingerprint } from "./erased.server";
import { belongsTo, id, idList, orgTables, type OrgTables } from "./orgTables.server";
import { footprintOf, idType, type PersonFootprint } from "./person.server";
import { identityPatterns, REMOVED, type ErasedKind, type PrivacyAction } from "./rules";
import { privacyErased, privacyLog } from "./schema";

export type Actor = { userId: string; name: string } | null;

/**
 * Lets the append-only history tables be deleted from, until this
 * transaction ends (scripts/add-data-privacy.ts). Only erasing does this.
 */
export async function allowErasing(tx: LeadExecutor): Promise<void> {
  await tx.execute(sql`select set_config('app.erasing', 'on', true), set_config('lock_timeout', '10s', true)`);
}

/**
 * Deletes from many tables in one statement. The tables point at each other
 * in circles (a draft and its sequence step, a sequence and its versions);
 * the database checks those links once the whole statement is done.
 */
export async function deleteTogether(tx: LeadExecutor, conditions: { table: string; where: SQL }[]): Promise<Record<string, number>> {
  if (!conditions.length) return {};
  const parts = conditions.map(({ table, where }, index) => sql`${id(`d${index}`)} as (delete from ${id(table)} where ${where} returning 1)`);
  const counts = conditions.map((_, index) => sql`(select count(*)::int from ${id(`d${index}`)}) as ${id(`d${index}`)}`);
  const [row] = await tx.execute<Record<string, number>>(sql`with ${sql.join(parts, sql`, `)} select ${sql.join(counts, sql`, `)}`);
  return Object.fromEntries(conditions.map(({ table }, index) => [table, Number(row[`d${index}`])]).filter(([, count]) => count));
}

/** Refuses while something is on its way to them or being recorded: it would be half erased. */
async function assertNothingInFlight(tx: LeadExecutor, footprint: PersonFootprint, tables: OrgTables): Promise<void> {
  const among = (table: string) => sql`id in ${idList(footprint.rows.get(table) ?? [], idType(tables, table)!)}`;
  const [busy] = await tx.execute<{ message: boolean; call: boolean }>(sql`select
    exists (select 1 from crm_send_attempts where ${among("crm_send_attempts")} and status = 'sending' and updated_at > now() - interval '10 minutes')
    or exists (select 1 from outreach_emails where ${among("outreach_emails")} and status = 'scheduled' and created_at > now() - interval '10 minutes')
    or exists (select 1 from whatsapp_campaign_sends where ${among("whatsapp_campaign_sends")} and status = 'sending' and created_at > now() - interval '10 minutes')
    or exists (select 1 from station_message_jobs where ${among("station_message_jobs")} and status = 'claimed' and claimed_at > now() - interval '10 minutes')
    or exists (select 1 from crm_jobs where ${among("crm_jobs")} and status = 'running' and locked_at > now() - interval '10 minutes') as message,
    exists (select 1 from call_sessions where ${among("call_sessions")} and status = 'in_progress' and started_at > now() - interval '2 hours') as call`);
  if (busy.message) throw new CrmConflictError("A message to this person is being written or sent right now. Try again in a few minutes.");
  if (busy.call) throw new CrmConflictError("This person is on a call right now. Try again when it ends.");
}

/** The organization's own accounts and content: never rewritten when a person is erased. */
const NOT_SEARCHED = new Set([
  "outreach_mailboxes", "member_connections", "LinkedInAccount", "whatsapp_accounts", "calling_stations", "calling_proxies",
  "api_keys", "grid_provider_credentials", "crm_sequence_versions", "crm_sequence_steps", "privacy_erased", "privacy_log",
]);

/** Takes the address and profile link out of rows that are about someone else (a colleague's thread, a company's notes). */
async function removeMentions(tx: LeadExecutor, tables: OrgTables, patterns: string[]): Promise<number> {
  if (!patterns.length) return 0;
  let changed = 0;
  for (const table of tables.names) {
    if (NOT_SEARCHED.has(table)) continue;
    const columns = tables.columns.get(table)!.filter((column) => ["text", "jsonb", "text[]"].includes(column.type) && column.name !== "id");
    if (!columns.length) continue;
    const clean = (value: SQL) => patterns.reduce((text, pattern) => sql`regexp_replace(${text}, ${pattern}, ${REMOVED}, 'gi')`, value);
    const set = columns.map(({ name, type }) => {
      const column = sql`${id(table)}.${id(name)}`;
      if (type === "text") return sql`${id(name)} = ${clean(column)}`;
      if (type === "jsonb") return sql`${id(name)} = ${clean(sql`${column}::text`)}::jsonb`;
      return sql`${id(name)} = case when ${column} is null then null else array(select ${clean(sql`x`)} from unnest(${column}) with ordinality u(x, n) order by n) end`;
    });
    const found = columns.flatMap(({ name }) => patterns.map((pattern) => sql`${id(table)}.${id(name)}::text ~* ${pattern}`));
    const result = await tx.execute<{ n: number }>(sql`with changed as (
      update ${id(table)} set ${sql.join(set, sql`, `)}
      where ${belongsTo(tables, table, currentOrganizationId())} and (${sql.join(found, sql` or `)}) returning 1
    ) select count(*)::int as n from changed`);
    changed += Number(result[0].n);
  }
  return changed;
}

/** Deletes recording files; returns the ones storage would not delete. */
export async function deleteFiles(keys: string[]): Promise<string[]> {
  const left: string[] = [];
  for (const key of keys) {
    try {
      await deleteObject(key);
    } catch (error) {
      console.warn(`[privacy] could not delete a recording file: ${error instanceof Error ? error.message : String(error)}`);
      left.push(key);
    }
  }
  return left;
}

/** Everything stored beside a recording: the "what the agent heard" copy has the same name with an ending. */
export const filesOf = (recordingKey: string): string[] => [recordingKey, recordingKey.replace(/\.[a-z]+$/, "-heard.wav")];

export async function settleFiles(logId: string, keys: string[]): Promise<void> {
  if (!keys.length) return;
  const left = await deleteFiles(keys);
  await db.update(privacyLog).set({ pendingFiles: left }).where(and(inOrg(privacyLog), eq(privacyLog.id, logId)));
}

export async function writeLog(
  tx: Pick<typeof db, "insert">,
  entry: { action: PrivacyAction; actor: Actor; counts?: Record<string, number>; pendingFiles?: string[] },
): Promise<string> {
  const [row] = await tx.insert(privacyLog).values({
    organizationId: currentOrganizationId(),
    action: entry.action,
    userId: entry.actor?.userId ?? null,
    userName: entry.actor?.name ?? null,
    counts: entry.counts ?? {},
    pendingFiles: entry.pendingFiles ?? [],
  }).returning({ id: privacyLog.id });
  return row.id;
}

/**
 * Erases one person for good. `keepOut`: at their request, so nothing may
 * bring them back; otherwise (the daily clean-up) only an opt-out is kept.
 * Returns null when there is no such person.
 */
export async function erasePerson(
  personId: string,
  options: { keepOut: boolean; actor: Actor; stillDue?: (tx: LeadExecutor) => Promise<boolean> },
): Promise<{ rows: number; mentions: number } | null> {
  const done = await withLeadTransaction(async (tx) => {
    await allowErasing(tx);
    const tables = await orgTables(tx);
    // Before the person's row, in the order an import takes them (upsertPerson).
    const [identity] = await tx.select({ email: people.email, linkedinUrl: people.linkedinUrl }).from(people)
      .where(and(inOrg(people), eq(people.id, personId))).limit(1);
    if (!identity) return null;
    await lockPersonIdentities(tx, identity);
    const footprint = await footprintOf(tx, personId, { lock: true });
    if (!footprint) return null;
    if (options.stillDue && !(await options.stillDue(tx))) return null;
    const { email, linkedinUrl } = footprint;
    await assertNothingInFlight(tx, footprint, tables);

    const [policy] = await tx.select({ dnc: crmPersonContactPolicies.doNotContact }).from(crmPersonContactPolicies)
      .where(eq(crmPersonContactPolicies.personId, personId)).limit(1);
    const suppressed = email
      ? await tx.select({ id: suppressionList.id }).from(suppressionList).where(and(inOrg(suppressionList), sql`lower(${suppressionList.email}) = ${email}`)).limit(1)
      : [];
    const optedOut = Boolean(policy?.dnc) || suppressed.length > 0;

    const recordings = await tx.execute<{ key: string }>(sql`
      select recording_key as key from call_sessions where recording_key is not null and id in ${idList(footprint.rows.get("call_sessions") ?? [], "uuid")}`);
    const files = recordings.flatMap((row) => filesOf(row.key));

    if (footprint.sharedEvents.length) {
      await tx.execute(sql`update calendar_events set title = 'Meeting', person_id = nullif(person_id, ${personId}),
        organizer_email = nullif(lower(organizer_email), ${email}),
        attendees = coalesce((select jsonb_agg(a) from jsonb_array_elements(attendees) a where lower(a->>'email') is distinct from ${email}), '[]'::jsonb),
        external_emails = array(select e from unnest(external_emails) e where lower(e) <> ${email}), updated_at = now()
        where id in ${idList(footprint.sharedEvents, "uuid")}`);
    }
    const rowsOf = (table: string) => idList(footprint.rows.get(table) ?? [], idType(tables, table)!);
    const counts = await deleteTogether(tx, [
      ...[...footprint.rows.keys()].map((table) => ({ table, where: sql`id in ${rowsOf(table)}` })),
      ...[...new Set(footprint.attached.map((item) => item.table))].map((table) => ({
        table,
        where: sql.join(footprint.attached.filter((item) => item.table === table).map((item) => sql`${id(item.column)} in ${rowsOf(item.parent)}`), sql` or `),
      })),
    ]);

    const patterns = identityPatterns({ email, linkedinUrl });
    const mentions = await removeMentions(tx, tables, patterns);
    // The LinkedIn job log belongs to no organization and is only for finding faults.
    const name = footprint.person.full_name?.trim();
    const logged = [...patterns.map((pattern) => sql`message ~* ${pattern}`), ...(name?.includes(" ") ? [sql`position(lower(${name}) in lower(message)) > 0`] : [])];
    if (logged.length) await tx.execute(sql`delete from "JobLog" where ${sql.join(logged, sql` or `)}`);

    if (options.keepOut || optedOut) {
      const organizationId = currentOrganizationId();
      const erasureId = crypto.randomUUID();
      const prints: [ErasedKind, string | null][] = [
        ["email", email], ["linkedin", linkedinUrl], ["phone", footprint.ownPhone],
        ...footprint.linkedinIds.map((value): [ErasedKind, string] => ["linkedin_id", value]),
      ];
      const values = prints.flatMap(([kind, value]) => value ? [{ organizationId, erasureId, kind, fingerprint: fingerprint(organizationId, kind, value), optedOut }] : []);
      if (values.length) await tx.insert(privacyErased).values(values).onConflictDoNothing();
    }
    const rows = Object.values(counts).reduce((sum, count) => sum + count, 0);
    // The clean-up writes one line a day for everybody; its files are kept here either way.
    const logId = options.keepOut || files.length
      ? await writeLog(tx, { action: options.keepOut ? "person_erased" : "retention", actor: options.actor, counts: { people: 1, rows, mentions }, pendingFiles: files })
      : null;
    return { rows, mentions, files, logId };
  });
  if (!done) return null;
  if (done.logId) await settleFiles(done.logId, done.files);
  return { rows: done.rows, mentions: done.mentions };
}
