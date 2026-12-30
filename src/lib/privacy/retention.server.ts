import "server-only";

import { and, eq, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import type { LeadExecutor } from "@/lib/leads/records";
import { currentOrganizationId, inOrg, runInOrganization } from "@/lib/tenancy/scope";
import { deleteFiles, erasePerson, filesOf, settleFiles, writeLog, type Actor } from "./erase.server";
import { cutoff, KEEP_EVERYTHING, type RetentionSettings } from "./rules";
import { privacyLog, privacySettings } from "./schema";

/**
 * How long things are kept (Settings → Data and privacy). Off until an owner
 * or admin sets a period; then the daily history-prune job deletes what is
 * older, for each organization by its own settings.
 */

/** People erased per organization per day: a wrong setting can be noticed before it has gone far. */
export const PEOPLE_PER_RUN = 200;

export async function retentionSettings(): Promise<RetentionSettings> {
  const [row] = await db.select({
    quietLeadMonths: privacySettings.quietLeadMonths,
    recordingMonths: privacySettings.recordingMonths,
    technicalDays: privacySettings.technicalDays,
  }).from(privacySettings).where(inOrg(privacySettings)).limit(1);
  return row ?? KEEP_EVERYTHING;
}

export async function saveRetention(value: RetentionSettings, actor: { userId: string; name: string }): Promise<void> {
  await db.transaction(async (tx) => {
    const row = { ...value, updatedBy: actor.userId, updatedAt: new Date() };
    await tx.insert(privacySettings).values({ organizationId: currentOrganizationId(), ...row })
      .onConflictDoUpdate({ target: privacySettings.organizationId, set: row });
    await writeLog(tx, {
      action: "settings_changed", actor,
      counts: Object.fromEntries(Object.entries(value).map(([key, period]) => [key, period ?? 0])),
    });
  });
}

/**
 * People nobody has been in touch with since `before`, in either direction
 * and on any channel. Customers, and anyone with something still to come (a
 * task, a follow-up, a running campaign, a future meeting), are never quiet.
 */
function quietPeople(before: Date): SQL {
  const at = sql`${before.toISOString()}::timestamptz`;
  const none = (from: SQL) => sql`and not exists (select 1 from ${from})`;
  return sql`p.organization_id = ${currentOrganizationId()} and p.created_at < ${at} and p.updated_at < ${at}
    ${none(sql`crm_records r where r.person_id = p.id and (r.category_key = 'customer' or r.created_at >= ${at}
      or greatest(r.last_interaction_at, r.last_inbound_at, r.last_outbound_at, r.next_action_at) >= ${at})`)}
    ${none(sql`crm_record_tasks t join crm_records r on r.id = t.crm_record_id where r.person_id = p.id and (t.completed_at is null or t.completed_at >= ${at})`)}
    ${none(sql`crm_events e where e.person_id = p.id and e.created_at >= ${at}`)}
    ${none(sql`crm_sequence_runs s join crm_records r on r.id = s.crm_record_id where r.person_id = p.id and s.status in ('active', 'paused')`)}
    ${none(sql`crm_meetings m where m.person_id = p.id and m.end_at >= ${at}`)}
    ${none(sql`calendar_events c where c.organization_id = p.organization_id and (c.person_id = p.id or lower(p.email) = any (select lower(x) from unnest(c.external_emails) x)) and c.end_at >= ${at}`)}
    ${none(sql`call_recordings c where c.person_id = p.id and c.created_at >= ${at}`)}
    ${none(sql`call_sessions c where c.person_id = p.id and c.created_at >= ${at}`)}
    ${none(sql`call_messages c where c.person_id = p.id and c.opened_at >= ${at}`)}
    ${none(sql`call_campaign_contacts c where c.person_id = p.id and (c.updated_at >= ${at} or c.follow_up_at >= ${at})`)}
    ${none(sql`outreach_leads o left join outreach_emails e on e.lead_id = o.id where o.person_id = p.id
      and (o.updated_at >= ${at} or o.next_send_at is not null or e.created_at >= ${at} or e.sent_at >= ${at})`)}
    ${none(sql`"Lead" l where l."personId" = p.id and l."updatedAt" >= ${at}`)}
    ${none(sql`whatsapp_campaign_leads w where w.person_id = p.id and (w.updated_at >= ${at} or w.next_send_at is not null)`)}
    ${none(sql`whatsapp_chats w where w.person_id = p.id and w.last_message_at >= ${at}`)}
    ${none(sql`people_contacted x where x.person_id = p.id and x.marked_at >= ${at}`)}
    ${none(sql`crm_leads i join crm_messages m on m.lead_id = i.id where i.organization_id = p.organization_id and lower(i.email) = lower(p.email)
      and coalesce(m.sent_at, m.created_at) >= ${at}`)}`;
}

const isDue = async (executor: Pick<LeadExecutor, "execute">, personId: string, before: Date): Promise<boolean> =>
  (await executor.execute(sql`select 1 from people p where p.id = ${personId} and ${quietPeople(before)}`)).length > 0;

const OLD_CALLS = (before: Date) => sql`organization_id = ${currentOrganizationId()} and created_at < ${before.toISOString()}::timestamptz
  and status not in ('pending', 'in_progress') and (recording_key is not null or transcript is not null)`;
const OLD_MEETINGS = (before: Date) => sql`organization_id = ${currentOrganizationId()}
  and coalesce(recording_start_at, scheduled_start_at, created_at) < ${before.toISOString()}::timestamptz`;

/** What these periods would delete today. */
export async function retentionPreview(value: RetentionSettings, now = new Date()): Promise<{ people: number; recordings: number }> {
  const number = async (query: SQL) => Number((await db.execute<{ n: number }>(query))[0].n);
  return {
    people: value.quietLeadMonths ? await number(sql`select count(*)::int as n from people p where ${quietPeople(cutoff(now, { months: value.quietLeadMonths }))}`) : 0,
    recordings: value.recordingMonths
      ? await number(sql`select ((select count(*) from call_sessions where ${OLD_CALLS(cutoff(now, { months: value.recordingMonths }))})
          + (select count(*) from call_recordings where ${OLD_MEETINGS(cutoff(now, { months: value.recordingMonths }))}))::int as n`)
      : 0,
  };
}

/** The sound, transcript and notes of old calls; that the call took place stays on the record. */
async function deleteOldRecordings(before: Date): Promise<number> {
  const { total, files, logId } = await db.transaction(async (tx) => {
    const calls = await tx.execute<{ key: string | null }>(sql`
      with old as (select id, recording_key from call_sessions where ${OLD_CALLS(before)} for update)
      update call_sessions c set status = case when c.status = 'recorded' then 'no_recording' else c.status end,
        recording_key = null, recording_bytes = null, recording_content_type = null,
        transcript = null, transcript_status = 'none', transcript_error = null, transcribed_at = null, updated_at = now()
      from old where old.id = c.id returning old.recording_key as key`);
    const meetings = await tx.execute(sql`delete from call_recordings where ${OLD_MEETINGS(before)} returning 1`);
    const found = calls.flatMap((row) => (row.key ? filesOf(row.key) : []));
    const n = calls.length + meetings.length;
    return { total: n, files: found, logId: n ? await writeLog(tx, { action: "retention", actor: null, counts: { recordings: n }, pendingFiles: found }) : null };
  });
  if (logId) await settleFiles(logId, files);
  return total;
}

async function deleteOldTechnical(before: Date): Promise<number> {
  const org = currentOrganizationId();
  const at = sql`${before.toISOString()}::timestamptz`;
  const queries = [
    sql`delete from crm_webhook_events where organization_id = ${org} and created_at < ${at} returning 1`,
    sql`delete from "WebhookEvent" where "organizationId" = ${org} and "createdAt" < ${at} and "processingStatus" is distinct from 'processing' returning 1`,
    sql`delete from crm_identity_exceptions where organization_id = ${org} and updated_at < ${at} and status <> 'open' returning 1`,
    sql`delete from grid_cell_runs where created_at < ${at} and table_id in (select id from grid_tables where organization_id = ${org}) returning 1`,
  ];
  let total = 0;
  for (const query of queries) total += (await db.execute(query)).length;
  return total;
}

/** Files storage would not delete when their row went. */
async function retryFiles(): Promise<void> {
  const rows = await db.select({ id: privacyLog.id, files: privacyLog.pendingFiles }).from(privacyLog)
    .where(and(inOrg(privacyLog), sql`jsonb_array_length(${privacyLog.pendingFiles}) > 0`)).limit(50);
  for (const row of rows) {
    const left = await deleteFiles(row.files);
    if (left.length !== row.files.length) await db.update(privacyLog).set({ pendingFiles: left }).where(and(inOrg(privacyLog), eq(privacyLog.id, row.id)));
  }
}

/** One organization's daily clean-up. */
export async function applyRetention(now = new Date(), actor: Actor = null): Promise<{ people: number; recordings: number; technical: number }> {
  await retryFiles();
  const settings = await retentionSettings();
  const done = { people: 0, recordings: 0, technical: 0 };
  if (settings.quietLeadMonths) {
    const before = cutoff(now, { months: settings.quietLeadMonths });
    const due = await db.execute<{ id: string }>(sql`select p.id from people p where ${quietPeople(before)} order by p.updated_at limit ${PEOPLE_PER_RUN}`);
    for (const { id } of due) {
      try {
        if (await erasePerson(id, { keepOut: false, actor, stillDue: (tx) => isDue(tx, id, before) })) done.people += 1;
      } catch (error) {
        // One person who cannot go today (a call in progress) must not hold up the rest.
        console.warn(`[privacy] clean-up skipped person ${id}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (settings.recordingMonths) done.recordings = await deleteOldRecordings(cutoff(now, { months: settings.recordingMonths }));
  if (settings.technicalDays) done.technical = await deleteOldTechnical(cutoff(now, { days: settings.technicalDays }));
  if (done.people || done.technical) {
    await writeLog(db, { action: "retention", actor, counts: { people: done.people, technical: done.technical } });
  }
  return done;
}

/** Every organization that chose a period or still has files to delete (the daily history-prune job). */
export async function runRetention(): Promise<Record<string, unknown>> {
  const settings = await db.select({ organizationId: privacySettings.organizationId }).from(privacySettings)
    .where(or(isNotNull(privacySettings.quietLeadMonths), isNotNull(privacySettings.recordingMonths), isNotNull(privacySettings.technicalDays)));
  const files = await db.selectDistinct({ organizationId: privacyLog.organizationId }).from(privacyLog)
    .where(sql`jsonb_array_length(${privacyLog.pendingFiles}) > 0`);
  const summary: Record<string, unknown> = {};
  for (const organizationId of new Set([...settings, ...files].map((row) => row.organizationId))) {
    try {
      summary[organizationId] = await runInOrganization(organizationId, () => applyRetention());
    } catch (error) {
      summary[organizationId] = { error: error instanceof Error ? error.message : String(error) };
      console.error(`[privacy] clean-up of organization ${organizationId} failed:`, error);
    }
  }
  return summary;
}
