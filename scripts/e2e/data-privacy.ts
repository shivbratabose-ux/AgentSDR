/**
 * Data and privacy against a real database: a person is written into every
 * place AgentSDR can keep someone, erased, and then looked for in every row
 * of every table; exports; the daily clean-up; deleting an organization.
 *
 *   bun --conditions=react-server scripts/e2e/data-privacy.ts
 *
 * Needs an EMPTY schema'd database (`bun run db:setup`) and refuses anything
 * but localhost. No server is needed.
 */
import { sql } from "drizzle-orm";
import { unzipSync, strFromU8 } from "fflate";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(2);
}
process.env.BETTER_AUTH_SECRET = "privacy-test-secret-privacy-test-secret";
process.env.BETTER_AUTH_URL = "http://localhost:3000";
process.env.AUTH_SIGNUP = "open";
delete process.env.RESEND_API_KEY;

const { db } = await import("@/lib/db");
const { auth } = await import("@/lib/auth/server");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { INHERITED, SCOPED_TABLES } = await import("@/lib/tenancy/registry");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { erasePerson } = await import("@/lib/privacy/erase.server");
const { LOOSE_LINKS } = await import("@/lib/privacy/person.server");
const { orgTables } = await import("@/lib/privacy/orgTables.server");
const { exportOrganization, exportPerson } = await import("@/lib/privacy/export.server");
const { applyRetention, retentionPreview, saveRetention } = await import("@/lib/privacy/retention.server");
const { allowAgain, erasePersonOnRequest, findPeople } = await import("@/lib/privacy/requests.server");
const { DELETE: deleteOrganizationRoute } = await import("@/app/api/settings/privacy/organization/route");
const { NextRequest } = await import("next/server");
const { deleteOrganization } = await import("@/lib/privacy/deletion.server");
const { isErased } = await import("@/lib/privacy/erased.server");
const { upsertPerson, withLeadTransaction } = await import("@/lib/leads/records");
const { isSuppressed } = await import("@/lib/outreach/suppression");
const { applyCalendarEvent } = await import("@/lib/meetings/calendarEvents");
const { beginWebhookDelivery } = await import("@/lib/linkedin/webhooks/inbox");
type OrgContext = import("@/lib/auth/context").OrgContext;

let failures = 0;
const check = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || detail === "" ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};
const refused = async (work: () => Promise<unknown>): Promise<string> => work().then(() => "", (error: Error) => error.message || "refused");

const rows = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>): Promise<T[]> => [...(await db.execute(query))] as T[];
if ((await rows(sql`select 1 as x from users limit 1`)).length) {
  console.error("This database already has users; run against a fresh `bun run db:setup` database.");
  process.exit(2);
}

/** Inserts one row and returns its id. Objects and arrays of objects go in as JSON. */
async function put(table: string, values: Record<string, unknown>): Promise<string> {
  const keys = Object.keys(values);
  const columns = await rows<{ name: string; type: string }>(sql`select column_name as name, data_type as type from information_schema.columns where table_schema = 'public' and table_name = ${table}`);
  const typeOf = new Map(columns.map((column) => [column.name, column.type]));
  const cell = (key: string) => {
    const value = values[key];
    if (value instanceof Date) return sql`${value.toISOString()}::timestamptz`;
    if (typeOf.get(key) === "ARRAY") return sql`array(select jsonb_array_elements_text(${JSON.stringify(value)}::text::jsonb))`;
    return typeOf.get(key) === "jsonb" ? sql`${JSON.stringify(value)}::text::jsonb` : sql`${value}`;
  };
  const hasId = typeOf.has("id");
  const [row] = await rows<{ id: string }>(sql`insert into ${sql.identifier(table)} (${sql.join(keys.map((key) => sql.identifier(key)), sql`, `)})
    values (${sql.join(keys.map((key) => cell(key)), sql`, `)}) returning ${hasId ? sql`id::text` : sql`''`} as id`);
  return row.id;
}

const EMAIL = "zephyrine.quillmarker@marker-test.example";
const SLUG = "zephyrine-quillmarker";
const PHONE = "+919811112222";
const PROVIDER = "ACoAAZQMARKER00000000000000";
const NAME = "Zephyrine Quillmarker";
const MARKER = "quillmarker|9811112222|zqmarker";
const now = new Date();
const daysAgo = (days: number) => new Date(now.getTime() - days * 86_400_000);
let serial = 0;
const key = () => `k${++serial}`;

async function account(name: string, organizations: { id: string; role: string }[]): Promise<{ id: string; email: string }> {
  const email = `${name}@team-${name}.example`;
  await auth.api.signUpEmail({ body: { name, email, password: "privacy-test-password" } });
  const [user] = await rows<{ id: string }>(sql`update users set email_verified = true where email = ${email} returning id`);
  for (const { id, role } of organizations) {
    await rows(sql`insert into members (organization_id, user_id, role, created_at) values (${id}, ${user.id}, ${role}, now())`);
  }
  return { id: user.id, email };
}

/** Our person, and a colleague of theirs who must come through untouched, in every table that can hold them. */
async function fill(org: string, userId: string): Promise<{ person: string; colleague: string; recordingKey: string }> {
  const { pipelineId } = await runInOrganization(org, () => ensureCrmDefaults());
  const [stage] = await rows<{ id: string; category_key: string }>(sql`select id, category_key from crm_subcategories where pipeline_id = ${pipelineId} order by created_at limit 1`);
  const [step] = await rows<{ sequence_id: string; version_id: string; step_id: string }>(sql`
    select s.id as sequence_id, v.id as version_id, t.id as step_id from crm_sequences s
    join crm_sequence_versions v on v.id = s.latest_published_version_id join crm_sequence_steps t on t.sequence_version_id = v.id and t.position = 1
    where s.organization_id = ${org} limit 1`);
  const o = { organization_id: org };
  const company = await put("companies", { ...o, domain: "marker-test.example", name: "Marker Test Freight", source: "test", raw: { inbox: EMAIL } });
  const person = await put("people", { ...o, email: EMAIL, linkedin_url: SLUG, first_name: "Zephyrine", last_name: "Quillmarker", full_name: NAME, phone: PHONE, company_id: company, source: "test", raw: { job: `=${NAME}` } });
  const colleague = await put("people", { ...o, email: "raj@marker-test.example", full_name: "Raj Colleague", phone: "+919800000001", company_id: company, source: "test", raw: { met: `with ${EMAIL}` } });
  const station = await put("calling_stations", { ...o, name: "Desk", phone: `+4470000000${++serial}` });
  const mailbox = await put("outreach_mailboxes", { ...o, email_address: `sales${++serial}@us.example` });
  const connection = await put("member_connections", { ...o, user_id: userId, provider: "google_calendar", credentials: "TOPSECRET" });
  let recordingKey = "";

  for (const [who, email, phone, name] of [[person, EMAIL, PHONE, NAME], [colleague, "raj@marker-test.example", "+919800000001", "Raj Colleague"]]) {
    const mine = who === person;
    const about = mine ? `${name} ${email}` : `copied ${EMAIL}, https://www.linkedin.com/in/${SLUG}/ and\nmore`;
    const record = await put("crm_records", { ...o, person_id: who, pipeline_id: pipelineId, category_key: stage.category_key, category_source: "human", subcategory_id: stage.id, custom: { note: about } });
    const conversation = await put("crm_conversations", { ...o, crm_record_id: record, person_id: who, channel: "email", account_ref: "sales@us.example", provider_thread_id: key(), provider_contact_id: email });
    const message = (direction: string) => put("crm_conversation_messages", { conversation_id: conversation, person_id: who, channel: "email", account_ref: "sales@us.example", direction, idempotency_key: key(), subject: about, body_text: about, body_html: `<p>${about}</p>`, raw: { from: email, cc: [{ email: EMAIL, line: `x\n${EMAIL}` }] }, sent_at: now });
    const inbound = await message("inbound");
    const outbound = await message("outbound");
    await rows(sql`update crm_records set latest_inbound_message_id = ${inbound} where id = ${record}`);
    const classification = await put("crm_classifications", { crm_record_id: record, message_id: inbound, expected_context_version: 0, status: "accepted", confidence: 0.9, reasoning: about, request: { about } });
    const run = await put("crm_sequence_runs", { ...o, crm_record_id: record, conversation_id: conversation, sequence_id: step.sequence_id, sequence_version_id: step.version_id, subcategory_id: stage.id, started_by: "human_override", trigger_message_id: inbound, last_inbound_at_start: now });
    const stepRun = await put("crm_sequence_step_runs", { sequence_run_id: run, sequence_step_id: step.step_id, due_at: now, expected_context_version: 0, status: "sent", sent_message_id: outbound });
    const draft = await put("crm_drafts", { crm_record_id: record, conversation_id: conversation, reply_for_message_id: inbound, sequence_step_run_id: stepRun, expected_context_version: 0, channel: "email", status: "sent", ai_body_text: about, to_email: email, cc_emails: mine ? [] : [{ email: EMAIL }], request: { about } });
    await rows(sql`update crm_sequence_step_runs set draft_id = ${draft} where id = ${stepRun}`);
    await put("crm_send_attempts", { draft_id: draft, idempotency_key: key(), request_id: key(), provider: "gmail", account_ref: "sales@us.example", status: "sent", request: { to: email, cc: EMAIL } });
    await put("crm_draft_approvals", { draft_id: draft, revision: 1, content_hash: "h", content: { about }, requested_by_name: "Olive" });
    await put("writing_learned_messages", { ...o, user_id: userId, draft_id: draft, channel: "email", kind: "edited", body: about });
    await put("crm_record_sequence_overrides", { crm_record_id: record, sequence_id: step.sequence_id, source: "human" });
    await put("crm_events", { ...o, person_id: who, crm_record_id: record, pipeline_id: pipelineId, event_type: "note", actor_type: "human", to_data: { about } });
    for (const [kind, entity_type, entity_id] of [["classification", "message", inbound], ["initial_draft", "classification", classification], ["due_followup_draft", "sequence_step_run", stepRun]]) {
      await put("crm_jobs", { ...o, kind, entity_type, entity_id, idempotency_key: key(), payload: { about } });
    }
    const automation = await put("automations", { ...o, user_id: userId, name: "Quiet leads", schedule: { weekdays: [1], time: "09:00" }, scope: { stageId: null, quietDays: 14, owner: "me" }, action: { kind: "notify" }, last_slot: now });
    await put("automation_runs", { ...o, automation_id: automation, status: "ok", found: 1, done: 1 });
    await put("crm_record_tasks", { ...o, crm_record_id: record, automation_id: automation, title: about, due_at: now, status: "done", completed_at: daysAgo(900) });
    await put("crm_referrals", { ...o, crm_record_id: record, referrer_person_id: who, source_message_id: inbound, source: "ai", name: "Someone Else", email: mine ? `third${++serial}@x.example` : EMAIL });
    const [event] = await rows<{ id: string }>(sql`insert into calendar_events (organization_id, connection_id, google_event_id, title, start_at, end_at, organizer_email, attendees, external_emails, person_id)
      values (${org}, ${connection}, ${key()}, ${`Call with ${NAME}`}, now(), now(), ${EMAIL}, ${JSON.stringify([{ email: EMAIL, name: NAME }, ...(mine ? [] : [{ email, name }])])}::text::jsonb,
        array(select jsonb_array_elements_text(${JSON.stringify(mine ? [EMAIL] : [EMAIL, email])}::text::jsonb)), ${who}) returning id`);
    const recording = await put("call_recordings", { ...o, provider: "fathom", provider_recording_id: key(), title: about, invitees: [{ email }], external_emails: [email], person_id: who, crm_record_id: record, transcript_text: about, summary_markdown: about });
    const meeting = await put("crm_meetings", { ...o, crm_record_id: record, person_id: who, provider: "google_calendar", provider_booking_uid: key(), start_at: now, end_at: now, answer_notes: about, calendar_event_id: event.id, recording_id: recording });
    await rows(sql`update calendar_events set crm_meeting_id = ${meeting} where id = ${event.id}`);

    const waAccount = await put("whatsapp_accounts", { ...o, unipile_account_id: key(), provider: "unipile" });
    const group = await put("crm_whatsapp_groups", { ...o, crm_record_id: record, station_id: station, name: about });
    await put("crm_whatsapp_group_members", { ...o, group_id: group, phone, name, person_id: who, side: "theirs" });
    await put("station_group_jobs", { ...o, station_id: station, group_id: group, kind: "create", payload: { phone } });
    const chat = await put("whatsapp_chats", { account_id: waAccount, unipile_chat_id: key(), phone, person_id: mine ? null : who, name, last_message_preview: about });
    const wa = await put("whatsapp_messages", { chat_id: chat, direction: "inbound", origin: "lead", body: about, sent_at: now, raw: { phone } });
    await put("station_message_jobs", { ...o, station_id: station, whatsapp_message_id: wa, phone, body: about, status: "sent" });
    const waCampaign = await put("whatsapp_campaigns", { ...o, name: "WA" });
    const waLead = await put("whatsapp_campaign_leads", { campaign_id: waCampaign, person_id: who, phone, custom_fields: { about } });
    await put("whatsapp_campaign_sends", { lead_id: waLead, step: 1, status: "sent", body: about, whatsapp_message_id: wa });

    const callCampaign = await put("call_campaigns", { ...o, name: "Calls" });
    const contact = await put("call_campaign_contacts", { campaign_id: callCampaign, person_id: who, notes: about });
    const call = await put("call_sessions", { ...o, person_id: who, crm_record_id: record, campaign_contact_id: contact, phone, upload_token_hash: "HASH", token_expires_at: now, status: "recorded", recording_key: `calls/${key()}.webm`, transcript: { text: about }, created_at: daysAgo(40) });
    if (mine) recordingKey = call;
    await put("call_messages", { ...o, person_id: who, call_session_id: call, campaign_contact_id: contact, phone, body: about });

    const campaign = await put("outreach_campaigns", { ...o, name: "Email" });
    const lead = await put("outreach_leads", { campaign_id: campaign, person_id: who, email, custom_fields: { about }, cc_emails: [EMAIL] });
    await put("outreach_emails", { lead_id: lead, mailbox_id: mailbox, step_number: 1, subject: about, body: `${about} https://us.example/u?e=${EMAIL.replace("@", "%40")}`, status: "sent" });
    await put("outreach_mailbox_queue", { mailbox_id: mailbox, lead_id: lead, position: ++serial });

    const at = { updatedAt: now, organizationId: org };
    const li = await put("LinkedInAccount", { id: key() + org, linkedinId: key() + org, username: "us", ...at });
    const liCampaign = await put("Campaign", { id: key() + org, name: "LI", ...at });
    const provider = mine ? PROVIDER : "ACoAARAJ000000000000000000";
    const liLead = await put("Lead", { id: key() + org, personId: who, campaignId: liCampaign, linkedinAccountId: li, providerId: provider, linkedinUrl: mine ? SLUG : "raj", name, leadData: { about }, ...at });
    const liConnection = await put("Connection", { id: key() + org, providerId: provider, name, linkedinUrl: mine ? `https://linkedin.com/in/${SLUG}` : "raj", leadId: mine ? null : liLead, linkedinAccountId: li, ...at });
    await put("Message", { id: key() + org, type: "INVITATION", text: about, connectionId: liConnection, organizationId: org });
    await put("WebhookEvent", { id: key() + org, event: "message_received", senderId: provider, rawBody: { sender: { attendee_provider_id: provider }, message: about }, organizationId: org });
    const batch = await put("SearchBatch", { id: key() + org, name: "Search", ...at });
    const search = await put("SearchQuery", { id: key() + org, url: "https://linkedin.com/search", batchId: batch, updatedAt: now });
    await put("SearchResult", { id: key() + org, searchQueryId: search, linkedinUrl: mine ? SLUG : "raj", name, raw: { about } });

    await put("lead_scores", { ...o, person_id: who, fit: 50, intent: 0, score: 50, tier: "warm", reasons: [{ about }], model_version: "1" }).catch(() => put("lead_scores", { ...o, person_id: who, fit: 50, intent: 0, score: 50, tier: "B", reasons: [], model_version: "1" }));
    await put("people_contacted", { person_id: who, marked_by_user_id: userId });
    await put("crm_person_contact_policies", mine ? { person_id: who, do_not_contact: true, reason: about, source: "human", set_at: now } : { person_id: who });

    const inbox = await put("crm_leads", { ...o, email, first_name: name, notes: about });
    const inboxMessage = await put("crm_messages", { lead_id: inbox, direction: "inbound", subject: about, body_text: about, from_email: email, raw: { cc: EMAIL } });
    await put("crm_email_drafts", { lead_id: inbox, body_html: about, reply_for_message_id: inboxMessage });
    await put("crm_lead_ccs", { lead_id: inbox, email: EMAIL });
    await put("crm_notes", { ...o, lead_id: inbox, title: about, description: about });
    await put("crm_tasks", { ...o, lead_id: inbox, name: about });
    await put("inbox_thread_insights", { ...o, contact_id: inbox, summary: about });

    await put("notifications", { ...o, user_id: userId, kind: "task_due", dedupe_key: `task:${record}:${key()}`, title: `Call ${name}`, body: mine ? NAME : "x", href: `/crm/actions?record=${record}` });
  }
  await put("outreach_suppression_list", { ...o, email: EMAIL, reason: "unsubscribed", note: NAME });
  await put("crm_webhook_events", { ...o, payload: { lead: { email: EMAIL, name: NAME } }, title: NAME });
  await put("crm_identity_exceptions", { ...o, channel: "email", account_ref: "x", source_event_key: key(), identity_value: EMAIL, reason: "unknown", payload: { from: EMAIL, name: NAME } });
  const workbook = await put("grid_workbooks", { ...o, name: "List" });
  const table = await put("grid_tables", { ...o, name: "Sheet", position: 1, workbook_id: workbook });
  const alone = await put("grid_rows", { table_id: table, position: 1, cells: { a: NAME, b: EMAIL, c: PHONE } });
  await put("grid_rows", { table_id: table, position: 2, cells: { a: `raj@marker-test.example; ${EMAIL}` } });
  await put("grid_cell_runs", { table_id: table, row_id: alone, column_key: "a", outcome: "ok", request: { q: NAME }, response: { EMAIL } });
  await put("import_runs", { ...o, source: "csv", destination: "people", mapping: {}, stats: { failed: [EMAIL] } });
  const job = await put("JobRun", { id: `run-${key()}`, job: "outreach" });
  await put("JobLog", { id: `log-${key()}`, jobRunId: job, level: "info", message: `Sent to ${NAME}` });
  return { person, colleague, recordingKey };
}

/** Rows of every table, in the whole database, that still show the person. */
async function traces(): Promise<Record<string, number>> {
  const tables = await rows<{ name: string }>(sql`select tablename as name from pg_tables where schemaname = 'public' order by 1`);
  const found: Record<string, number> = {};
  for (const { name } of tables) {
    const [row] = await rows<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)} t where t::text ~* ${MARKER}`);
    if (row.n) found[name] = row.n;
  }
  return found;
}
const minus = (all: Record<string, number>, part: Record<string, number>) =>
  Object.fromEntries(Object.entries(all).map(([name, n]) => [name, n - (part[name] ?? 0)] as const).filter(([, n]) => n !== 0));
async function countsOf(org: string): Promise<Record<string, number>> {
  const { belongsTo } = await import("@/lib/privacy/orgTables.server");
  const tables = await orgTables(db);
  const counts: Record<string, number> = {};
  for (const name of tables.names) {
    const [row] = await rows<{ n: number }>(sql`select count(*)::int as n from ${sql.identifier(name)} where ${belongsTo(tables, name, org)}`);
    if (row.n) counts[name] = row.n;
  }
  return counts;
}

// --- set-up -----------------------------------------------------------------------------
const organization = (name: string) => rows<{ id: string }>(sql`insert into organizations (name, slug, created_at) values (${name}, ${name.toLowerCase()}, now()) returning id`).then(([row]) => row.id);
const orgB = await organization("Bravo");
const orgA = await organization("Alpha");
const owner = await account("olive", [{ id: orgA, role: "owner" }, { id: orgB, role: "member" }]);
const other = await account("bela", [{ id: orgB, role: "owner" }]);
const member = await account("mo", [{ id: orgA, role: "member" }]);
const inA = <T>(work: () => Promise<T>) => runInOrganization(orgA, work);
const context = (organizationId: string, user: { id: string; email: string }, role: string): OrgContext =>
  ({ userId: user.id, userName: "Olive", userEmail: user.email, organizationId, organizationName: "", organizationSlug: "", roles: [role] }) as OrgContext;
const asOwner = context(orgA, owner, "owner");

// --- the lists that keep this honest ---------------------------------------------------
const tables = await orgTables(db);
const known = new Set([...SCOPED_TABLES.map((item) => item.table), ...Object.keys(INHERITED)]);
const reachable = new Set(["people"]);
for (let before = -1; before !== reachable.size;) {
  before = reachable.size;
  for (const link of tables.foreignKeys) {
    if (reachable.has(link.parent) && known.has(link.child) && (link.onDelete !== "n" || LOOSE_LINKS[`${link.child}.${link.childColumns[0]}`] === "follow")) reachable.add(link.child);
  }
}
const unlisted = tables.foreignKeys.filter((link) => link.onDelete === "n" && reachable.has(link.parent) && known.has(link.child) && !LOOSE_LINKS[`${link.child}.${link.childColumns[0]}`]);
check("every loose link to a person's rows is decided on", unlisted.length === 0, unlisted.map((link) => `${link.child}.${link.childColumns[0]}`).join(", "));

const b = await fill(orgB, other.id);
const onlyB = await traces();
const countsB = await countsOf(orgB);
const a = await fill(orgA, owner.id);
const both = await traces();
const seeded = minus(both, onlyB);
const people = [...reachable].filter((name) => !seeded[name] && !["people_contacted", "crm_record_sequence_overrides", "crm_sequence_runs", "crm_sequence_step_runs", "outreach_mailbox_queue", "call_campaign_step_runs", "crm_draft_knowledge_citations", "grid_jobs", "lead_scores"].includes(name));
check("the test wrote the person into every table that hangs off a person", people.length === 0, people);
check("…and into the ones that only mention them", ["crm_leads", "crm_webhook_events", "crm_identity_exceptions", "grid_rows", "grid_cell_runs", "notifications", "import_runs", "JobLog", "companies", "SearchResult", "outreach_suppression_list"].every((name) => seeded[name]), seeded);

// --- who may -----------------------------------------------------------------------------
check("a member cannot look people up", Boolean(await refused(() => inA(() => findPeople(context(orgA, member, "member"), "zeph")))));
check("a member cannot erase", Boolean(await refused(() => inA(() => erasePersonOnRequest(context(orgA, member, "member"), a.person, EMAIL)))));
const found = await inA(() => findPeople(asOwner, "Quillm"));
check("an owner finds the person, in their own organization only", found.length === 1 && found[0].id === a.person && found[0].phrase === EMAIL, found);
check("a wildcard is not a search", (await inA(() => findPeople(asOwner, "%%"))).length === 0);
check("the wrong address is refused", (await refused(() => inA(() => erasePersonOnRequest(asOwner, a.person, "raj@marker-test.example")))).startsWith("Type "));
check("another organization's person is not found", Boolean(await refused(() => inA(() => erasePersonOnRequest(asOwner, b.person, EMAIL)))));

// --- export of one person ------------------------------------------------------------------
const readZip = (file: Uint8Array) => Object.fromEntries(Object.entries(unzipSync(file)).map(([name, bytes]) => [name, strFromU8(bytes)]));
const personZip = readZip((await inA(() => exportPerson(a.person, null)))!);
check("one person's export has their messages, calls and meetings", ["people.csv", "messages.csv", "calls.csv", "calendar-events.csv", "linkedin-messages.csv", "whatsapp-messages.csv", "inbox-messages.csv", "everything.json"].every((name) => personZip[name]), Object.keys(personZip));
check("…and not their colleague's own rows", !personZip["people.csv"].includes("raj@") && !personZip["deals.csv"].includes(a.colleague));
check("…nor any secret", !/HASH|TOPSECRET|recording_key|upload_token/.test(JSON.stringify(personZip)));
check("exporting changed nothing", Object.keys(minus(await traces(), both)).filter((name) => name !== "privacy_log").length === 0);

// --- not while something is under way --------------------------------------------------------
await rows(sql`update crm_jobs set status = 'running', locked_at = now(), locked_by = 'w', started_at = now(), attempts = 1 where organization_id = ${orgA} and entity_type = 'message'
  and entity_id in (select id from crm_conversation_messages where person_id = ${a.person})`);
check("refused while a message is being written", /being written or sent/.test(await refused(() => inA(() => erasePersonOnRequest(asOwner, a.person, EMAIL)))));
await rows(sql`update crm_jobs set status = 'queued', locked_at = null, locked_by = null, started_at = null where organization_id = ${orgA} and status = 'running'`);
await rows(sql`update call_sessions set status = 'in_progress', recording_key = null, started_at = now() where id = ${a.recordingKey}`);
check("refused while they are on a call", /on a call/.test(await refused(() => inA(() => erasePersonOnRequest(asOwner, a.person, EMAIL)))));
await rows(sql`update call_sessions set status = 'recorded', recording_key = 'calls/one.webm' where id = ${a.recordingKey}`);
check("a refusal leaves everything in place", Object.keys(minus(await traces(), both)).length === 0);
check("history is still append-only for everyone else", Boolean(await refused(() => rows(sql`delete from crm_events where person_id = ${a.person}`))));

// --- erase ------------------------------------------------------------------------------------
const before = await countsOf(orgA);
const done = await inA(() => erasePersonOnRequest(asOwner, a.person, ` ${EMAIL.toUpperCase()} `));
const left = minus(await traces(), onlyB);
check("NOTHING in any row of any table shows the person any more", Object.keys(left).length === 0, left);
check("the other organization still has all of theirs", JSON.stringify(await countsOf(orgB)) === JSON.stringify(countsB));
const after = await countsOf(orgA);
const halved = ["crm_records", "crm_conversations", "crm_conversation_messages", "crm_drafts", "crm_meetings", "call_sessions", "Lead", "Connection", "outreach_leads", "whatsapp_chats", "crm_leads", "people"];
check("the colleague keeps exactly their own rows", halved.every((name) => after[name] === before[name] / 2), halved.map((name) => [name, before[name], after[name]]));
const [mail] = await rows<{ body_text: string; raw: { cc: { email: string; line: string }[] } }>(sql`select body_text, raw from crm_conversation_messages where person_id = ${a.colleague} limit 1`);
check("the colleague's mail reads the same with the address taken out", mail.body_text === "copied [removed], [removed]/ and\nmore" && mail.raw.cc[0].line === "x\n[removed]", mail);
const [shared] = await rows<{ title: string; attendees: unknown[]; external_emails: string[]; organizer_email: string | null; person_id: string }>(sql`select * from calendar_events where organization_id = ${orgA}`);
check("the shared meeting stays, without them", shared.title === "Meeting" && shared.attendees.length === 1 && shared.external_emails.join() === "raj@marker-test.example" && shared.organizer_email === null && shared.person_id === a.colleague, shared);
const [log] = await rows<{ action: string; user_name: string; pending_files: string[]; counts: { rows: number } }>(sql`select * from privacy_log where organization_id = ${orgA} and action = 'person_erased'`);
check("the log says who did it and how much, not who it was", log.user_name === "Olive" && log.counts.rows === done.rows && done.rows > 40, log);
check("sound files storage could not delete are kept for another try", log.pending_files.includes("calls/one.webm"), log.pending_files);

// --- staying out ---------------------------------------------------------------------------------
const add = (input: { email?: string; linkedinUrl?: string }) => refused(() => inA(() => withLeadTransaction((tx) => upsertPerson(tx, { ...input, fullName: NAME, source: "test" }))));
check("an import cannot bring them back by email", /erased/.test(await add({ email: EMAIL.toUpperCase() })));
check("…nor by LinkedIn", /erased/.test(await add({ linkedinUrl: `https://www.linkedin.com/in/${SLUG}` })));
check("…nor onto somebody else", /erased/.test(await add({ email: "raj@marker-test.example", linkedinUrl: SLUG })));
check("they can never be emailed", await inA(() => isSuppressed(EMAIL)));
const [link] = await rows<{ id: string; connected_at: Date }>(sql`select id, connected_at from member_connections where organization_id = ${orgA} limit 1`);
const calendar = (externalEmails: string[]) => inA(() => applyCalendarEvent({ id: link.id, connectedAt: new Date(link.connected_at) } as never, {
  googleEventId: key(), icalUid: null, title: `Again with ${NAME}`, startAt: now, endAt: now, allDay: false, status: "confirmed", organizerEmail: EMAIL,
  attendees: externalEmails.map((email) => ({ email })) as never, externalEmails, meetingUrl: null, htmlLink: null, googleUpdatedAt: null,
}));
check("calendar sync does not bring them back", (await calendar([EMAIL])) === null && Boolean(await calendar([EMAIL, "raj@marker-test.example"])));
const delivery = await inA(() => beginWebhookDelivery({ event: "message_received", message_id: "m1" }, { event: "message_received", accountType: "LINKEDIN", accountId: "x", senderId: PROVIDER, chatId: null, messageText: NAME, rawBody: { NAME } }));
check("a LinkedIn message from them is not stored", delivery.claimed === false);
check("a WhatsApp message from them is recognised", await inA(() => isErased({ phones: [PHONE] })));
const { findOrCreateContactPerson } = await import("@/lib/calls/campaigns");
check("a phone list cannot bring them back by number", /erased/.test(await refused(() => inA(() => withLeadTransaction((tx) => findOrCreateContactPerson(tx, { fullName: NAME, phone: PHONE } as never))))));
const { quarantineCrmIdentity } = await import("@/lib/crm/identity");
check("mail from them is not kept for review", (await inA(() => quarantineCrmIdentity({ channel: "linkedin", accountRef: "x", sourceEventKey: key(), identityValue: PROVIDER, reason: "unknown", payload: { NAME } }))) === null);
const { importRowsForCampaign } = await import("@/lib/outreach/leadImport");
const listCampaign = await put("outreach_campaigns", { organization_id: orgA, name: "List" });
const list = await inA(() => importRowsForCampaign(listCampaign, [{ email: EMAIL, customFields: {} }, { email: "new-address@x.example", linkedinUrl: `https://linkedin.com/in/${SLUG}`, customFields: {} }, { email: "fine@x.example", customFields: {} }] as never, { source: "csv", filename: null, mapping: {} } as never));
check("a spreadsheet with them in it still imports everyone else", "imported" in list && list.imported === 1 && list.skippedSuppressed === 2, list);
const { importSpreadsheetLeads } = await import("@/lib/linkedin/importLeads");
const linkedinCampaign = await put("Campaign", { id: key() + orgA, name: "LI list", updatedAt: now, organizationId: orgA });
const linkedinList = await inA(() => importSpreadsheetLeads([
  { "LinkedIn URL": `https://www.linkedin.com/in/${SLUG}`, "First Name": "Zephyrine", "Last Name": "Quillmarker" },
  { "LinkedIn URL": "https://www.linkedin.com/in/someone-else-entirely", "First Name": "Someone" },
], { campaignId: linkedinCampaign }));
check("a LinkedIn list skips them and imports the rest", linkedinList.created === 1 && JSON.stringify(linkedinList).includes("erased"), linkedinList);
const { syncMailboxInbox } = await import("@/lib/outreach/gmailSync");
const syncBox = await put("outreach_mailboxes", { organization_id: orgA, email_address: "sync@us.example", last_history_id: "1", status: "connected" });
const synced = await inA(() => syncMailboxInbox(syncBox, { fetch: (async () => ({ newHistoryId: "2", messages: [{
  gmailMessageId: key(), threadId: key(), fromEmail: EMAIL, fromName: NAME, toEmail: "sync@us.example", to: [], cc: [], replyTo: [], ccEmails: [], subject: NAME, bodyText: NAME, messageId: "<m@x>", inReplyTo: null, internalDate: now,
}] })) as never }));
check("mailbox sync stores nothing of a new mail from them, and moves on", synced.synced === 0 && !("error" in synced) && (await rows<{ last_history_id: string }>(sql`select last_history_id from outreach_mailboxes where id = ${syncBox}`))[0].last_history_id === "2", synced);
const { handledOutlookMessages } = await import("@/lib/outreach/outlookInbox");
const outlookBox = await put("outreach_mailboxes", { organization_id: orgA, email_address: "outlook@us.example", provider: "microsoft", last_history_id: "1", status: "connected" });
const outlookId = key();
await inA(() => syncMailboxInbox(outlookBox, { fetch: (async () => ({ newHistoryId: "2", messages: [{
  gmailMessageId: outlookId, threadId: key(), fromEmail: EMAIL, fromName: NAME, toEmail: "outlook@us.example", to: [], cc: [], replyTo: [], ccEmails: [], subject: NAME, bodyText: NAME, messageId: "<o@x>", inReplyTo: null, internalDate: now,
}] })) as never }));
check("an Outlook mail from them is done with, so it is not fetched again", (await inA(() => handledOutlookMessages([outlookId], new Date(now.getTime() - 86_400_000), 10))).has(outlookId));
check("still nothing after all of that", Object.keys(minus(await traces(), onlyB)).length === 0, minus(await traces(), onlyB));
check("the other organization can still add them", !(await runInOrganization(orgB, () => isErased({ emails: [EMAIL], linkedin: [SLUG] }))));
check("allowing an unknown address again says so", (await inA(() => allowAgain(asOwner, "nobody@x.example"))) === null);
const again = await inA(() => allowAgain(asOwner, EMAIL));
check("allowed again, by either identity", again?.optedOut === true && (await add({ email: EMAIL, linkedinUrl: SLUG })) === "");
check("…and their opt-out still stands", await inA(() => isSuppressed(EMAIL)));

// --- everything -----------------------------------------------------------------------------------
const zip = readZip(await inA(() => exportOrganization(null)));
check("…and the automations with their runs", Boolean(zip["automations.csv"]?.includes("Quiet leads") && zip["automation-runs.csv"]), Object.keys(zip));
check("the full export has the colleague, the team and the pipelines", zip["people.csv"].includes("raj@") && zip["team.csv"].includes("olive@") && Boolean(zip["stages.csv"] && zip["sequence-steps.csv"]));
check("…no secret and nothing of another organization", !/TOPSECRET|HASH/.test(JSON.stringify(zip)) && !JSON.stringify(zip).includes(b.colleague));

// --- the daily clean-up -----------------------------------------------------------------------------
await rows(sql`delete from people where organization_id = ${orgA} and email = ${EMAIL}`);
const old = daysAgo(800);
const quiet = async (email: string) => put("people", { organization_id: orgA, email, full_name: "Quiet", source: "test", created_at: old, updated_at: old });
const [gone, dnc, waiting, customer, met] = [await quiet("gone@q.example"), await quiet("dnc@q.example"), await quiet("waiting@q.example"), await quiet("customer@q.example"), await quiet("met@q.example")];
await put("crm_person_contact_policies", { person_id: dnc, do_not_contact: true, source: "human", set_at: old });
const [{ pipeline_id: pipelineA }] = await rows<{ pipeline_id: string }>(sql`select id as pipeline_id from crm_pipelines where organization_id = ${orgA} limit 1`);
const quietRecord = (person_id: string, more: object = {}) => put("crm_records", { organization_id: orgA, person_id, pipeline_id: pipelineA, created_at: old, updated_at: old, ...more });
await put("crm_record_tasks", { organization_id: orgA, crm_record_id: await quietRecord(waiting), title: "Call", due_at: old });
await quietRecord(customer, { category_key: "customer", category_source: "human" });
await put("calendar_events", { organization_id: orgA, connection_id: link.id, google_event_id: key(), start_at: now, end_at: now, external_emails: ["met@q.example"] });
check("nothing is deleted until a period is chosen", JSON.stringify(await inA(() => applyRetention())) === JSON.stringify({ people: 0, recordings: 0, technical: 0 }));
const periods = { quietLeadMonths: 12, recordingMonths: 1, technicalDays: 30 };
const preview = await inA(() => retentionPreview(periods));
check("the preview counts only the two quiet people", preview.people === 2 && preview.recordings === 1, preview);
await inA(() => saveRetention(periods, { userId: owner.id, name: "Olive" }));
await put("WebhookEvent", { id: key() + orgA, event: "message_received", rawBody: { old: true }, organizationId: orgA, createdAt: old, processingStatus: "success" });
await put("WebhookEvent", { id: key() + orgA, event: "message_received", rawBody: { recent: true }, organizationId: orgA, processingStatus: "success" });
const cleaned = await inA(() => applyRetention());
const remaining = (await rows<{ id: string }>(sql`select id from people where organization_id = ${orgA}`)).map((row) => row.id);
check("the clean-up erased them and kept everyone with something going on", cleaned.people === 2 && !remaining.includes(gone) && !remaining.includes(dnc) && [waiting, customer, met, a.colleague].every((id) => remaining.includes(id)), cleaned);
check("…old sound, transcripts and raw deliveries too", cleaned.recordings === 1 && cleaned.technical === 1
  && (await rows(sql`select 1 from call_sessions where organization_id = ${orgA} and (recording_key is not null or transcript is not null)`)).length === 0, cleaned);
check("someone cleaned up can come back, unless they had opted out", !(await inA(() => isErased({ emails: ["gone@q.example"] }))) && (await inA(() => isErased({ emails: ["dnc@q.example"] }))));

// --- accounts and organizations ----------------------------------------------------------------------
const { accountDeletionBlockers } = await import("@/lib/privacy/account.server");
check("the only owner cannot delete their account", (await accountDeletionBlockers(owner.id)).map((item) => item.reason).join() === "sole_owner");
check("a member can", (await accountDeletionBlockers(member.id)).length === 0);
// Everything a colleague can have left their mark on.
const usersLinks = await rows<{ t: string; c: string; d: string }>(sql`select k.conrelid::regclass::text as t, a.attname as c, k.confdeltype as d from pg_constraint k
  join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1] where k.contype = 'f' and k.confrelid = 'users'::regclass`);
check("no link to a user can block deleting them", usersLinks.length > 20 && usersLinks.every((item) => item.d === "c" || item.d === "n"), usersLinks);
await rows(sql`update crm_draft_approvals set status = 'approved', decided_at = now(), decided_by_user_id = ${member.id}, decided_by_name = 'Mo' where draft_id in (select d.id from crm_drafts d join crm_records r on r.id = d.crm_record_id where r.organization_id = ${orgA})`);
await rows(sql`update crm_records set owner_user_id = ${member.id} where organization_id = ${orgA}`);
await rows(sql`update crm_record_tasks set assignee_user_id = ${member.id} where organization_id = ${orgA}`);
await rows(sql`update crm_pipelines set default_owner_user_id = ${member.id} where organization_id = ${orgA}`);
await rows(sql`update people_contacted set marked_by_user_id = ${member.id} where person_id = ${a.colleague}`);
await rows(sql`update privacy_log set user_id = ${member.id} where organization_id = ${orgA}`);
await rows(sql`update privacy_settings set updated_by = ${member.id} where organization_id = ${orgA}`);
await rows(sql`update writing_learned_messages set user_id = ${member.id} where organization_id = ${orgA}`);
await rows(sql`update notifications set user_id = ${member.id} where organization_id = ${orgA}`);
await rows(sql`update member_connections set user_id = ${member.id} where organization_id = ${orgA}`);
const beforeLeaving = await countsOf(orgA);
const signIn = await auth.api.signInEmail({ body: { email: member.email, password: "privacy-test-password" }, returnHeaders: true });
const cookie = signIn.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
const remove = (password: string) => auth.handler(new Request("http://localhost:3000/api/auth/delete-user", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000", cookie }, body: JSON.stringify({ password }) }));
check("not with the wrong password", !(await remove("wrong-password")).ok && (await rows(sql`select 1 from users where id = ${member.id}`)).length === 1);
check("their account and sign-ins go", (await remove("privacy-test-password")).ok && (await rows(sql`select 1 from users where id = ${member.id} union all select 1 from sessions where user_id = ${member.id} union all select 1 from members where user_id = ${member.id}`)).length === 0);
const afterLeaving = await countsOf(orgA);
const theirsAlone = ["writing_learned_messages", "notifications", "member_connections", "calendar_events"];
check("the organization's rows stay, approvals included; only their own settings and calendar go",
  Object.entries(beforeLeaving).every(([name, n]) => theirsAlone.includes(name) || afterLeaving[name] === n)
  && (await rows(sql`select 1 from crm_draft_approvals where decided_by_name = 'Mo' and status = 'approved'`)).length === 1,
  [beforeLeaving, afterLeaving]);
const ownerSignIn = await auth.api.signInEmail({ body: { email: owner.email, password: "privacy-test-password" }, returnHeaders: true });
const ownerCookie = ownerSignIn.headers.getSetCookie().filter((value) => !value.includes("session_data")).map((value) => value.split(";")[0]).join("; ");
const direct = await auth.handler(new Request("http://localhost:3000/api/auth/organization/delete", { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000", cookie: ownerCookie }, body: JSON.stringify({ organizationId: orgA }) }));
check("the built-in organization deletion is off", !direct.ok, String(direct.status));

check("an admin cannot delete the organization", Boolean(await refused(() => inA(() => deleteOrganization(context(orgA, owner, "admin"), "Alpha")))));
check("nor with the wrong name", Boolean(await refused(() => inA(() => deleteOrganization(asOwner, "Bravo")))));
check("the one that runs the installation goes last", /Delete the other/.test(await refused(() => runInOrganization(orgB, () => deleteOrganization(context(orgB, other, "owner"), "Bravo")))));
const orgC = await organization("Charlie");
await rows(sql`insert into members (organization_id, user_id, role, created_at) values (${orgC}, ${owner.id}, 'owner', now())`);
await fill(orgC, owner.id);
const inA2 = await countsOf(orgA);
const inB = await countsOf(orgB);
const holding = async (org: string) => {
  const names: string[] = [];
  for (const { name } of await rows<{ name: string }>(sql`select tablename as name from pg_tables where schemaname = 'public'`)) {
    if ((await rows(sql`select 1 from ${sql.identifier(name)} t where position(${org} in t::text) > 0 limit 1`)).length) names.push(name);
  }
  return names;
};
check("an organization with something in every table…", Object.keys(await countsOf(orgC)).length > 55, Object.keys(await countsOf(orgC)).length);
await rows(sql`update sessions set active_organization_id = ${orgC} where user_id = ${owner.id}`);
const removeC = async (body: object) => {
  const response = await deleteOrganizationRoute(new NextRequest("http://localhost:3000/api/settings/privacy/organization", {
    method: "DELETE", headers: { "content-type": "application/json", origin: "http://localhost:3000", host: "localhost:3000", "sec-fetch-site": "same-origin", cookie: ownerCookie }, body: JSON.stringify(body),
  }));
  return { status: response.status, body: (await response.json()) as { error?: string; deleted?: boolean } };
};
const wrong = await removeC({ name: "Charlie", password: "wrong-password" });
check("over the web: the wrong password is refused", wrong.status === 403 && /password/.test(wrong.body.error ?? ""), wrong);
const unconnected = await removeC({ name: "Charlie", password: "privacy-test-password" });
check("…the right one gets through, and recordings in unconnected storage stop it", unconnected.status === 409 && /Reconnect/.test(unconnected.body.error ?? "") && (await rows(sql`select 1 from people where organization_id = ${orgC}`)).length > 0, unconnected);
await rows(sql`update call_sessions set status = 'no_recording', recording_key = null where organization_id = ${orgC}`);
const removed = await removeC({ name: " charlie ", password: "privacy-test-password" });
check("…and without them it is deleted", removed.status === 200 && removed.body.deleted === true, removed);
check("…is deleted without a row left", (await holding(orgC)).length === 0, await holding(orgC));
check("the others are whole, and people keep their accounts", JSON.stringify([await countsOf(orgA), await countsOf(orgB)]) === JSON.stringify([inA2, inB]) && (await rows(sql`select 1 from users where id = ${owner.id}`)).length === 1);
await rows(sql`update call_sessions set status = 'no_recording', recording_key = null where status = 'recorded'`);
await rows(sql`update privacy_log set pending_files = '[]'::jsonb`);
await runInOrganization(orgB, () => deleteOrganization(context(orgB, other, "owner"), "Bravo")).catch(() => {});
await inA(() => deleteOrganization(asOwner, "Alpha")).catch(() => {});
await runInOrganization(orgB, () => deleteOrganization(context(orgB, other, "owner"), "Bravo")).catch(() => {});
check("the last one can go too", (await rows(sql`select 1 from organizations`)).length === 0);

console.log(failures ? `\n${failures} FAILED` : "\nAll passed");
process.exit(failures ? 1 : 0);
