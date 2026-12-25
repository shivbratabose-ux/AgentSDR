import "server-only";

/**
 * The meetings log (docs/crm/meetings-log-plan.md): every meeting with
 * someone outside the team, past and upcoming, one row per meeting.
 *
 * One SQL statement builds the entries, scoped to the organization in scope
 * on every table:
 * - `ev:` calendar events with an outside attendee (not all-day), deduped
 *   across teammates' calendars by (iCalUID, else Google's event id) + start;
 *   the copy kept is the one that owns the CRM meeting, else one pointing at
 *   it, else a matched one, else a live one, else the oldest. Its CRM meeting
 *   (a Google one, or a Cal.com one it was linked to) is folded in.
 * - `mt:` CRM meetings no calendar event stands for (Cal.com bookings; a
 *   Google meeting whose calendar was disconnected). A Google meeting that
 *   was cancelled and lost its event (an unlinked mismatch) is left out.
 * - `rec:` Fathom recordings with an outside invitee that matched neither.
 * A recording that matched a meeting folds into that meeting's row.
 *
 * The lead is the meeting's record, else the matched person's record (the
 * same choice as personCrmRecordIdSql). Paged by keyset on (start, entry id)
 * — ascending for Upcoming, descending otherwise — 50 a page; counts per tab
 * under the same filters come from one aggregate over the same entries.
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { CrmNotFoundError } from "@/lib/crm/repository";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { encodeMeetingLogCursor, MEETING_LOG_PAGE_SIZE, type MeetingEntryRef, type MeetingLogQuery } from "./logRules";
import { readStoredNotes } from "./notesRules";
import { callRecordings, type CalendarEventAttendee, type CallRecordingActionItem, type CallRecordingInvitee } from "./schema";
import { isCalendarProvider, type MeetingLogAttendee, type MeetingLogEntry, type MeetingLogRecording, type MeetingLogResponse, type MeetingLogSource, type MeetingLogTab, type MeetingNotesStatus } from "./types";

type LogRow = {
  entry_id: string;
  kind: "ev" | "mt" | "rec";
  cursor_at: string;
  start_at: string;
  end_at: string;
  title: string | null;
  source: string;
  status: string;
  historical: boolean;
  external_emails: string[] | null;
  attendees: unknown;
  person_email: string | null;
  person_full_name: string | null;
  person_first_name: string | null;
  person_last_name: string | null;
  conn_user_id: string | null;
  conn_user_name: string | null;
  conn_user_email: string | null;
  lead_record_id: string | null;
  lead_person_id: string | null;
  owner_user_id: string | null;
  company_name: string | null;
  company_domain: string | null;
  stage_name: string | null;
  pipeline_name: string | null;
  meeting_id: string | null;
  outcome: string | null;
  outcome_source: string | null;
  answer: string | null;
  answer_notes: string | null;
  review_state: string | null;
  ev_meeting_url: string | null;
  html_link: string | null;
  rec_id: string | null;
  rec_share_url: string | null;
  rec_url: string | null;
  rec_meeting_url: string | null;
  rec_summary: string | null;
  rec_action_items: unknown;
  rec_invitees: unknown;
  rec_notes: unknown;
  rec_notes_status: string | null;
  rec_notes_error: string | null;
};

function json<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

function iso(value: string | Date): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function containsPattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

/** The entries (CTE `x`) joined to what the filters and the page read. */
function entriesSql(organizationId: string, select: SQL): SQL {
  const org = sql`${organizationId}::uuid`;
  return sql`
with ev_all as (
  select e.id, e.connection_id, e.title, e.start_at, e.end_at, e.status, e.attendees, e.external_emails,
    e.person_id, e.crm_meeting_id, e.review_state, e.historical, e.created_at,
    coalesce(e.ical_uid, e.google_event_id) as group_key,
    c.user_id as conn_user_id, c.provider as conn_provider,
    exists (select 1 from crm_meetings own where own.organization_id = ${org} and own.calendar_event_id = e.id) as owns_meeting
  from calendar_events e
  join member_connections c on c.id = e.connection_id and c.organization_id = ${org}
  where e.organization_id = ${org} and cardinality(e.external_emails) > 0 and not e.all_day
),
ev as (
  select distinct on (group_key, start_at) *,
    array_agg(id) over w as group_ids,
    array_agg(conn_user_id) over w as group_user_ids
  from ev_all
  window w as (partition by group_key, start_at)
  order by group_key, start_at, owns_meeting desc, (crm_meeting_id is not null) desc, (person_id is not null) desc,
    (status <> 'cancelled') desc, created_at asc, id asc
),
entries as (
  select 'ev:' || ev.id::text as entry_id, 'ev'::text as kind, ev.id as event_id, null::uuid as own_recording_id,
    ev.start_at, ev.end_at, ev.title, ev.conn_provider as source,
    case when ev.status = 'cancelled' or m.status = 'cancelled' then 'cancelled' else 'booked' end as status,
    ev.historical, coalesce(m.person_id, ev.person_id) as person_id, m.crm_record_id as record_id, m.id as meeting_id,
    ev.connection_id, ev.review_state, ev.group_ids, ev.group_user_ids,
    concat_ws(' ', ev.title, ev.attendees::text) as search_text
  from ev
  left join crm_meetings m on m.id = ev.crm_meeting_id and m.organization_id = ${org}
  union all
  select 'mt:' || m.id::text, 'mt', null::uuid, null::uuid,
    m.start_at, m.end_at,
    (select mr.title from call_recordings mr where mr.organization_id = ${org} and mr.id = m.recording_id),
    m.provider, m.status,
    false, m.person_id, m.crm_record_id, m.id,
    null::uuid, 'none', array[]::uuid[], array[]::uuid[], ''
  from crm_meetings m
  where m.organization_id = ${org}
    and not exists (select 1 from calendar_events e
      where e.organization_id = ${org} and (e.id = m.calendar_event_id or e.crm_meeting_id = m.id))
    and not (m.provider in ('google_calendar', 'outlook_calendar') and m.status = 'cancelled' and m.calendar_event_id is null)
  union all
  select 'rec:' || r.id::text, 'rec', null::uuid, r.id,
    coalesce(r.recording_start_at, r.scheduled_start_at, r.created_at),
    coalesce(r.recording_end_at, r.scheduled_end_at, r.recording_start_at, r.scheduled_start_at, r.created_at),
    r.title, 'fathom', 'booked',
    r.historical, r.person_id, r.crm_record_id, null::uuid,
    r.connection_id, r.review_state, array[]::uuid[],
    case when rc.user_id is null then array[]::uuid[] else array[rc.user_id] end,
    concat_ws(' ', r.title, r.invitees::text)
  from call_recordings r
  left join member_connections rc on rc.id = r.connection_id and rc.organization_id = ${org}
  -- Every recording no calendar event or meeting stands for, internal-looking ones too:
  -- a lead who joined by link is not on the invite (Not linked asks which lead; Ignore hides a team call).
  where r.organization_id = ${org} and r.calendar_event_id is null and r.crm_meeting_id is null
),
x as (
  select en.*,
    coalesce(en.record_id, (
      select cr.id from crm_records cr
       where cr.organization_id = ${org} and cr.person_id = en.person_id
       order by (cr.workflow_state = 'closed') asc, cr.updated_at desc, cr.id asc
       limit 1
    )) as lead_record_id,
    coalesce(
      en.own_recording_id,
      (select mm.recording_id from crm_meetings mm where mm.organization_id = ${org} and mm.id = en.meeting_id),
      (select r.id from call_recordings r where r.organization_id = ${org} and en.meeting_id is not null and r.crm_meeting_id = en.meeting_id
        order by r.created_at desc limit 1),
      (select r.id from call_recordings r where r.organization_id = ${org} and cardinality(en.group_ids) > 0 and r.calendar_event_id = any(en.group_ids)
        order by r.created_at desc limit 1)
    ) as recording_id
  from entries en
)
select ${select}
from x
left join crm_records lr on lr.id = x.lead_record_id and lr.organization_id = ${org}
left join people p on p.id = coalesce(lr.person_id, x.person_id) and p.organization_id = ${org}
left join companies co on co.id = p.company_id and co.organization_id = ${org}
left join crm_subcategories st on st.id = lr.subcategory_id
left join crm_pipelines pl on pl.id = lr.pipeline_id and pl.organization_id = ${org}
left join crm_meetings m on m.id = x.meeting_id and m.organization_id = ${org}
left join calendar_events ev on x.kind = 'ev' and ev.id = x.event_id and ev.organization_id = ${org}
left join call_recordings rec on rec.id = x.recording_id and rec.organization_id = ${org}
left join member_connections cn on cn.id = x.connection_id and cn.organization_id = ${org}
left join users u on u.id = cn.user_id`;
}

const ENTRY_COLUMNS = sql`
  x.entry_id, x.kind,
  to_char(x.start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
  x.start_at::text as start_at, x.end_at::text as end_at, x.title, x.source, x.status, x.historical,
  coalesce(ev.external_emails, rec.external_emails) as external_emails,
  ev.attendees,
  p.email as person_email, p.full_name as person_full_name, p.first_name as person_first_name, p.last_name as person_last_name,
  cn.user_id as conn_user_id, u.name as conn_user_name, u.email as conn_user_email,
  lr.id as lead_record_id, lr.person_id as lead_person_id, lr.owner_user_id,
  co.name as company_name, co.domain as company_domain, st.name as stage_name, pl.name as pipeline_name,
  m.id as meeting_id, m.outcome, m.outcome_source, m.answer, m.answer_notes, x.review_state,
  ev.meeting_url as ev_meeting_url, ev.html_link,
  rec.id as rec_id, rec.share_url as rec_share_url, rec.url as rec_url, rec.meeting_url as rec_meeting_url,
  rec.summary_markdown as rec_summary, rec.action_items as rec_action_items, rec.invitees as rec_invitees,
  rec.ai_notes as rec_notes, rec.ai_notes_status as rec_notes_status, rec.ai_notes_error as rec_notes_error`;

function tabCondition(tab: MeetingLogTab, now: string): SQL {
  const at = sql`${now}::timestamptz`;
  switch (tab) {
    case "upcoming":
      return sql`x.end_at > ${at}`;
    case "past":
      return sql`x.end_at <= ${at}`;
    case "unlinked":
      return sql`(x.lead_record_id is null and x.review_state <> 'ignored')`;
    case "needs_answer":
      return sql`(m.status = 'booked' and m.outcome is null and lr.workflow_state <> 'closed' and m.end_at <= ${at})`;
  }
}

function filterConditions(organizationId: string, query: Omit<MeetingLogQuery, "tab" | "cursor">): SQL[] {
  const conditions: SQL[] = [];
  if (query.q) {
    const pattern = containsPattern(query.q);
    conditions.push(sql`concat_ws(' ', x.search_text, p.full_name, p.first_name, p.last_name, p.email, co.name, co.domain) ilike ${pattern}`);
  }
  if (query.pipelineId) conditions.push(sql`lr.pipeline_id = ${query.pipelineId}::uuid`);
  if (query.hasRecording) conditions.push(sql`x.recording_id is not null`);
  if (query.linked === true) conditions.push(sql`x.lead_record_id is not null`);
  if (query.linked === false) conditions.push(sql`x.lead_record_id is null`);
  if (query.userId) conditions.push(sql`(${query.userId}::uuid = any(x.group_user_ids) or rec.connection_id in (select own_conn.id from member_connections own_conn where own_conn.organization_id = ${organizationId}::uuid and own_conn.user_id = ${query.userId}::uuid))`);
  if (query.from) conditions.push(sql`x.start_at >= ${query.from.toISOString()}::timestamptz`);
  if (query.to) conditions.push(sql`x.start_at < ${query.to.toISOString()}::timestamptz`);
  return conditions;
}

function where(conditions: SQL[]): SQL {
  return conditions.length ? sql` where ${sql.join(conditions, sql` and `)}` : sql``;
}

function personName(row: LogRow): string {
  return row.person_full_name?.trim()
    || [row.person_first_name, row.person_last_name].filter(Boolean).join(" ").trim()
    || row.person_email
    || "Unknown person";
}

function attendeesOf(row: LogRow): MeetingLogAttendee[] {
  const external = new Set((row.external_emails ?? []).map((email) => email.toLowerCase()));
  const seen = new Set<string>();
  const out: MeetingLogAttendee[] = [];
  const add = (email: string | null | undefined, name: string | null, isExternal: boolean) => {
    const normalized = email?.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    out.push({ email: normalized, name: name?.trim() || null, external: isExternal });
  };
  for (const attendee of json<CalendarEventAttendee[]>(row.attendees, [])) {
    if (attendee.resource) continue;
    add(attendee.email, attendee.name, external.has(attendee.email?.toLowerCase() ?? ""));
  }
  for (const invitee of json<CallRecordingInvitee[]>(row.rec_invitees, [])) add(invitee.email, invitee.name, invitee.external);
  for (const email of external) add(email, null, true);
  if (!out.length && row.person_email) add(row.person_email, personName(row), true);
  return out;
}

function sourceOf(value: string): MeetingLogSource {
  return isCalendarProvider(value) || value === "fathom" ? value : "calcom";
}

function toEntry(row: LogRow): MeetingLogEntry {
  const actionItems = json<CallRecordingActionItem[]>(row.rec_action_items, []);
  return {
    id: row.entry_id,
    startAt: iso(row.start_at),
    endAt: iso(row.end_at),
    title: row.title,
    source: sourceOf(row.source),
    status: row.status === "cancelled" ? "cancelled" : "booked",
    historical: row.historical,
    attendees: attendeesOf(row),
    connectionUser: row.conn_user_id
      ? { userId: row.conn_user_id, name: row.conn_user_name?.trim() || row.conn_user_email || "Teammate" }
      : null,
    lead: row.lead_record_id && row.lead_person_id
      ? {
        recordId: row.lead_record_id,
        personId: row.lead_person_id,
        name: personName(row),
        company: row.company_name,
        companyDomain: row.company_domain,
        stageName: row.stage_name,
        pipelineName: row.pipeline_name,
        ownerUserId: row.owner_user_id,
      }
      : null,
    meetingId: row.meeting_id,
    outcome: row.outcome === "showed" || row.outcome === "no_show" ? row.outcome : null,
    outcomeSource: row.outcome_source === "person" || row.outcome_source === "fathom" ? row.outcome_source : null,
    answer: row.answer,
    answerNotes: row.answer_notes,
    reviewState: row.review_state ?? "none",
    meetingUrl: row.ev_meeting_url ?? row.rec_meeting_url,
    calendarUrl: row.html_link,
    recording: row.rec_id
      ? {
        id: row.rec_id,
        shareUrl: row.rec_share_url ?? row.rec_url,
        summaryMarkdown: row.rec_summary,
        actionItems: actionItems.map((item) => ({
          description: item.description,
          completed: item.completed,
          assigneeEmail: item.assigneeEmail,
          assigneeName: item.assigneeName,
          playbackUrl: item.playbackUrl,
        })),
        notesStatus: (row.rec_notes_status as MeetingNotesStatus | null) ?? null,
        notes: readStoredNotes(row.rec_notes),
        notesError: row.rec_notes_error,
      }
      : null,
  };
}

/** GET /api/meetings/log. In the organization's scope. */
export async function listMeetingLog(query: MeetingLogQuery, now: Date = new Date()): Promise<MeetingLogResponse> {
  const organizationId = currentOrganizationId();
  const nowIso = now.toISOString();
  const filters = filterConditions(organizationId, query);
  const ascending = query.tab === "upcoming";
  const pageConditions = [...filters, tabCondition(query.tab, nowIso)];
  if (query.cursor) {
    const position = sql`(x.start_at, x.entry_id)`;
    const after = sql`(${query.cursor.startAt}::text::timestamptz, ${query.cursor.id}::text)`;
    pageConditions.push(ascending ? sql`${position} > ${after}` : sql`${position} < ${after}`);
  }
  const order = ascending ? sql` order by x.start_at asc, x.entry_id asc` : sql` order by x.start_at desc, x.entry_id desc`;
  const counts = sql`
    count(*) filter (where ${tabCondition("upcoming", nowIso)})::int as upcoming,
    count(*) filter (where ${tabCondition("needs_answer", nowIso)})::int as needs_answer,
    count(*) filter (where ${tabCondition("past", nowIso)})::int as past,
    count(*) filter (where ${tabCondition("unlinked", nowIso)})::int as unlinked`;

  const [rows, countRows] = await Promise.all([
    db.execute(sql`${entriesSql(organizationId, ENTRY_COLUMNS)}${where(pageConditions)}${order} limit ${MEETING_LOG_PAGE_SIZE + 1}`),
    db.execute(sql`${entriesSql(organizationId, counts)}${where(filters)}`),
  ]);
  const page = (rows as unknown as LogRow[]);
  const more = page.length > MEETING_LOG_PAGE_SIZE;
  const kept = more ? page.slice(0, MEETING_LOG_PAGE_SIZE) : page;
  const last = kept[kept.length - 1];
  const count = (countRows as unknown as { upcoming: number; needs_answer: number; past: number; unlinked: number }[])[0];
  return {
    entries: kept.map(toEntry),
    nextCursor: more && last ? encodeMeetingLogCursor({ startAt: last.cursor_at, id: last.entry_id }) : null,
    counts: {
      upcoming: Number(count?.upcoming ?? 0),
      needsAnswer: Number(count?.needs_answer ?? 0),
      past: Number(count?.past ?? 0),
      unlinked: Number(count?.unlinked ?? 0),
    },
  };
}

/**
 * One entry: an event id finds its meeting whichever teammate's copy it is,
 * a CRM meeting id the event row that stands for it when there is one.
 * Null when it is not one of this organization's meetings.
 */
async function findEntry(ref: MeetingEntryRef): Promise<MeetingLogEntry | null> {
  const condition = ref.kind === "ev"
    ? sql`${ref.id}::uuid = any(x.group_ids)`
    : ref.kind === "mt"
      ? sql`x.meeting_id = ${ref.id}::uuid`
      : sql`(x.own_recording_id = ${ref.id}::uuid or x.recording_id = ${ref.id}::uuid)`;
  const rows = (await db.execute(sql`${entriesSql(currentOrganizationId(), ENTRY_COLUMNS)} where ${condition} order by (x.kind = 'ev') desc limit 1`)) as unknown as LogRow[];
  return rows[0] ? toEntry(rows[0]) : null;
}

/** GET /api/meetings/log/:id. 404 (CrmNotFoundError) for anything not this organization's. */
export async function getMeetingLogEntry(ref: MeetingEntryRef): Promise<MeetingLogEntry> {
  const entry = ref.kind === "rec" ? await getRecordingEntry(ref.id) : await findEntry(ref);
  if (!entry) throw new CrmNotFoundError("Meeting", `${ref.kind}:${ref.id}`);
  return entry;
}

/**
 * The entry a recording belongs to (its event's, its meeting's, or its own),
 * showing that recording even when its meeting has another.
 */
export async function getRecordingEntry(recordingId: string): Promise<MeetingLogEntry> {
  const organizationId = currentOrganizationId();
  const [recording] = (await db.execute(sql`
    select id, calendar_event_id, crm_meeting_id from call_recordings
     where organization_id = ${organizationId}::uuid and id = ${recordingId}::uuid`)) as unknown as { id: string; calendar_event_id: string | null; crm_meeting_id: string | null }[];
  if (!recording) throw new CrmNotFoundError("Call recording", recordingId);
  const entry = (recording.calendar_event_id ? await findEntry({ kind: "ev", id: recording.calendar_event_id }) : null)
    ?? (recording.crm_meeting_id ? await findEntry({ kind: "mt", id: recording.crm_meeting_id }) : null)
    ?? await findEntry({ kind: "rec", id: recording.id });
  if (!entry) throw new CrmNotFoundError("Call recording", recordingId);
  if (entry.recording?.id === recording.id) return entry;
  return { ...entry, recording: await recordingView(recording.id) };
}

/** One recording as the log shows it (a meeting's second recording). */
async function recordingView(recordingId: string): Promise<MeetingLogRecording | null> {
  const [row] = await db.select().from(callRecordings)
    .where(and(inOrg(callRecordings), eq(callRecordings.id, recordingId))).limit(1);
  if (!row) return null;
  return {
    id: row.id,
    shareUrl: row.shareUrl ?? row.url,
    summaryMarkdown: row.summaryMarkdown,
    actionItems: row.actionItems.map((item) => ({
      description: item.description,
      completed: item.completed,
      assigneeEmail: item.assigneeEmail,
      assigneeName: item.assigneeName,
      playbackUrl: item.playbackUrl,
    })),
    notesStatus: row.aiNotesStatus ?? null,
    notes: readStoredNotes(row.aiNotes),
    notesError: row.aiNotesError,
  };
}
