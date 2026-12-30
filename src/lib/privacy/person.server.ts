import "server-only";

import { sql } from "drizzle-orm";
import type { LeadExecutor } from "@/lib/leads/records";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import { belongsTo, id, idList, orgTables, type OrgTables } from "./orgTables.server";
import { identityPatterns, isOnlyAbout } from "./rules";

/**
 * Everything held about one person, wherever it is. Starts from the person
 * and from rows that name them without a link, then follows the database's
 * own links down. Erasing deletes what this finds; exporting copies it.
 */

/**
 * Links a row can survive without ("set null"). `follow`: the row is about
 * the person, so it counts as theirs. `leave`: it is something of the
 * organization's that only points at them. e2e/data-privacy.ts fails when a
 * new table adds a link that is not listed here.
 */
export const LOOSE_LINKS: Readonly<Record<string, "follow" | "leave">> = {
  "Connection.leadId": "follow",
  "Message.leadId": "follow",
  "Message.connectionId": "follow",
  "WebhookEvent.connectionId": "follow",
  "call_messages.call_session_id": "follow",
  "call_recordings.person_id": "follow",
  "call_recordings.crm_record_id": "follow",
  "call_recordings.crm_meeting_id": "follow",
  // Recordings and events of a shared meeting are found by attendee, below.
  "call_recordings.calendar_event_id": "leave",
  "calendar_events.crm_meeting_id": "leave",
  "calendar_events.person_id": "leave",
  "crm_meetings.recording_id": "leave",
  "crm_meetings.calendar_event_id": "leave",
  "call_sessions.campaign_contact_id": "follow",
  "call_sessions.crm_record_id": "follow",
  "crm_referrals.referred_person_id": "follow",
  "crm_referrals.source_message_id": "follow",
  "crm_whatsapp_group_members.person_id": "follow",
  "whatsapp_campaign_sends.whatsapp_message_id": "follow",
  "whatsapp_chats.person_id": "follow",
  "whatsapp_messages.call_session_id": "follow",
  "whatsapp_messages.crm_conversation_message_id": "follow",
};

export type PersonRow = {
  id: string;
  email: string | null;
  linkedin_url: string | null;
  full_name: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
};

export type PersonFootprint = {
  person: PersonRow;
  /** Normalized; null when the address is one of the organization's own. */
  email: string | null;
  linkedinUrl: string | null;
  linkedinIds: string[];
  /** Set only when nobody else here has the number: a switchboard is not one person. */
  ownPhone: string | null;
  /** Row ids by table. */
  rows: Map<string, Set<string>>;
  /** Tables without an id of their own: rows whose `column` is in the parent's ids. */
  attached: { table: string; column: string; parent: string }[];
  /** Meetings other outsiders were in too: kept without this person. */
  sharedEvents: string[];
};

export function idType(tables: OrgTables, table: string): string | null {
  return tables.columns.get(table)?.find((column) => column.name === "id")?.type ?? null;
}

export async function footprintOf(executor: LeadExecutor, personId: string, options: { lock?: boolean } = {}): Promise<PersonFootprint | null> {
  const organizationId = currentOrganizationId();
  const tables = await orgTables(executor);
  const [person] = await executor.execute<PersonRow>(sql`
    select id, email, linkedin_url, full_name, first_name, last_name, phone from people
    where organization_id = ${organizationId} and id = ${personId} ${options.lock ? sql`for update` : sql``}`);
  if (!person) return null;

  const ids = async (table: string, where: ReturnType<typeof sql>): Promise<string[]> => {
    const rows = await executor.execute<{ id: string }>(sql`
      select ${id(table)}.id::text as id from ${id(table)} where ${belongsTo(tables, table, organizationId)} and (${where})`);
    return rows.map((row) => row.id);
  };

  // A colleague's or our own mailbox address on a lead: erase the lead, but
  // do not go through the whole CRM removing our own address.
  let email = person.email?.trim().toLowerCase() || null;
  if (email) {
    const [own] = await executor.execute<{ own: boolean }>(sql`select
      exists (select 1 from members m join users u on u.id = m.user_id where m.organization_id = ${organizationId} and lower(u.email) = ${email})
      or exists (select 1 from outreach_mailboxes where organization_id = ${organizationId} and lower(email_address) = ${email})
      or exists (select 1 from member_connections where organization_id = ${organizationId} and lower(account_email) = ${email}) as own`);
    if (own.own) email = null;
  }
  const linkedinUrl = person.linkedin_url?.trim().toLowerCase() || null;
  let ownPhone = person.phone?.trim() || null;
  if (ownPhone) {
    const shared = await ids("people", sql`phone = ${ownPhone} and id <> ${personId}`);
    if (shared.length) ownPhone = null;
  }
  const leadIds = await executor.execute<{ id: string }>(sql`
    select distinct "providerId" as id from "Lead" where "organizationId" = ${organizationId} and "personId" = ${personId} and "providerId" is not null
    union select distinct c."providerId" from "Connection" c join "Lead" l on l.id = c."leadId"
      where c."organizationId" = ${organizationId} and l."personId" = ${personId} and c."providerId" is not null`);
  const linkedinIds = leadIds.map((row) => row.id);

  const rows = new Map<string, Set<string>>();
  const attached: PersonFootprint["attached"] = [];
  const queue: { table: string; ids: string[] }[] = [];
  const add = (table: string, found: string[]) => {
    const known = rows.get(table) ?? new Set<string>();
    const fresh = found.filter((rowId) => !known.has(rowId));
    if (!fresh.length) return;
    for (const rowId of fresh) known.add(rowId);
    rows.set(table, known);
    queue.push({ table, ids: fresh });
  };

  const follow = async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      for (const key of tables.foreignKeys) {
        if (key.parent !== item.table) continue;
        const position = key.parentColumns.indexOf("id");
        if (position < 0) continue;
        const column = key.childColumns[position];
        if (key.onDelete === "n" && LOOSE_LINKS[`${key.child}.${column}`] !== "follow") continue;
        if (!idType(tables, key.child)) {
          if (!attached.some((a) => a.table === key.child && a.column === column)) attached.push({ table: key.child, column, parent: item.table });
          continue;
        }
        const found = await executor.execute<{ id: string }>(sql`
          select id::text as id from ${id(key.child)} where ${id(column)} in ${idList(item.ids, idType(tables, item.table)!)}`);
        add(key.child, found.map((row) => row.id));
      }
    }
  };

  add("people", [personId]);
  await follow();

  // Rows that name the person without a link.
  const patterns = identityPatterns({ email, linkedinUrl });
  const mentions = (column: ReturnType<typeof sql>) =>
    patterns.length ? sql.join(patterns.map((pattern) => sql`${column} ~* ${pattern}`), sql` or `) : sql`false`;
  if (email) {
    add("crm_leads", await ids("crm_leads", sql`lower(email) = ${email}`));
    add("crm_lead_ccs", await ids("crm_lead_ccs", sql`lower(email) = ${email}`));
    add("outreach_suppression_list", await ids("outreach_suppression_list", sql`lower(email) = ${email}`));
  }
  if (email || linkedinUrl) {
    add("crm_referrals", await ids("crm_referrals", sql`lower(email) = ${email} or lower(linkedin_url) = ${linkedinUrl}`));
    add("crm_webhook_events", await ids("crm_webhook_events", sql`${mentions(sql`payload::text`)} or ${mentions(sql`title`)} or ${mentions(sql`steps::text`)}`));
    add("crm_identity_exceptions", await ids("crm_identity_exceptions",
      sql`lower(identity_value) in (${email}, ${linkedinUrl}) or ${mentions(sql`payload::text`)} or ${mentions(sql`reason`)}`));
    const gridRows = await executor.execute<{ id: string; text: string }>(sql`
      select id::text as id, cells::text as text from grid_rows where ${belongsTo(tables, "grid_rows", organizationId)} and (${mentions(sql`cells::text`)})`);
    add("grid_rows", gridRows.filter((row) => isOnlyAbout(row.text, email)).map((row) => row.id));
  }
  if (linkedinUrl || linkedinIds.length) {
    const provider = idList(linkedinIds, "text");
    const profile = (column: string) => linkedinUrl ? sql`lower(${id(column)}) = ${linkedinUrl} or ${mentions(id(column) as never)}` : sql`false`;
    add("Connection", await ids("Connection", sql`"providerId" in ${provider} or ${profile("linkedinUrl")}`));
    add("SearchResult", await ids("SearchResult", profile("linkedinUrl")));
    add("WebhookEvent", await ids("WebhookEvent", sql`"senderId" in ${provider} or ${mentions(sql`"rawBody"::text`)}
      or exists (select 1 from jsonb_array_elements_text(${JSON.stringify(linkedinIds)}::text::jsonb) x where position(x in "rawBody"::text) > 0)`));
  }
  if (ownPhone) {
    const digits = ownPhone.replace(/\D/g, "");
    if (digits.length >= 8) add("WebhookEvent", await ids("WebhookEvent", sql`"accountType" = 'WHATSAPP' and position(${digits} in "rawBody"::text) > 0`));
    add("whatsapp_chats", await ids("whatsapp_chats", sql`phone = ${ownPhone}`));
    add("station_message_jobs", await ids("station_message_jobs", sql`phone = ${ownPhone}`));
    add("crm_whatsapp_group_members", await ids("crm_whatsapp_group_members", sql`phone = ${ownPhone}`));
  }

  // Meetings: theirs alone, or shared with other people from outside.
  const events = await executor.execute<{ id: string; others: number }>(sql`
    select id::text as id, (select count(*)::int from unnest(external_emails) e where lower(e) is distinct from ${email}) as others
    from calendar_events where organization_id = ${organizationId}
      and (person_id = ${personId} or lower(organizer_email) = ${email} or ${email} = any (select lower(e) from unnest(external_emails) e))`);
  const sharedEvents = email ? events.filter((event) => event.others > 0).map((event) => event.id) : [];
  add("calendar_events", events.filter((event) => !sharedEvents.includes(event.id)).map((event) => event.id));
  // A recording holds their voice and words, whoever else was on the call.
  if (email) add("call_recordings", await ids("call_recordings", sql`${email} = any (select lower(e) from unnest(external_emails) e)`));
  await follow();

  // Queued work and WhatsApp sends point at rows by id alone.
  const everyId = [...rows.values()].flatMap((set) => [...set]);
  const uuids = everyId.filter((value) => /^[0-9a-f-]{36}$/i.test(value));
  add("crm_jobs", await ids("crm_jobs", sql`entity_id in ${idList(uuids, "uuid")}`));
  add("station_message_jobs", await ids("station_message_jobs", sql`whatsapp_message_id in ${idList(rows.get("whatsapp_messages") ?? [], "uuid")}`));
  // The bell: about one of their rows.
  add("notifications", await ids("notifications", sql`exists (
    select 1 from jsonb_array_elements_text(${JSON.stringify(uuids)}::text::jsonb) x where position(x in dedupe_key || ' ' || href) > 0)`));
  await follow();

  return { person, email, linkedinUrl, linkedinIds, ownPhone, rows, attached, sharedEvents };
}
