/**
 * The assistant's everyday parts end to end, on a real database: what the AI
 * remembers and who may change it, the daily briefing, people's own
 * automations, meeting briefs and the command chat (with a stand-in model).
 *
 *   bun --conditions=react-server scripts/e2e/assistant.ts
 *
 * Needs an EMPTY schema'd database (`bun run db:setup`) and refuses anything
 * but localhost. No server and no AI key are needed.
 */
import { sql } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(2);
}
const BASE = "http://localhost:3000";
process.env.BETTER_AUTH_SECRET = "assistant-test-secret-assistant-test-secret";
process.env.BETTER_AUTH_URL = BASE;
process.env.AUTH_SIGNUP = "open";
delete process.env.RESEND_API_KEY;

const { db } = await import("@/lib/db");
const { auth } = await import("@/lib/auth/server");
const { NextRequest } = await import("next/server");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");

let failures = 0;
const check = (label: string, ok: boolean, detail: unknown = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${ok || detail === "" ? "" : `: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  if (!ok) failures++;
};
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

const now = new Date();
const minutes = (n: number) => new Date(now.getTime() + n * 60_000);
let serial = 0;
const key = () => `k${++serial}`;

// --- two organizations, three people --------------------------------------------------
const PASSWORD = "assistant-test-password";
async function account(name: string, organizationId: string, role: string) {
  const email = `${name.toLowerCase()}@team.example`;
  await auth.api.signUpEmail({ body: { name, email, password: PASSWORD } });
  const [user] = await rows<{ id: string }>(sql`update users set email_verified = true where email = ${email} returning id`);
  await rows(sql`insert into members (organization_id, user_id, role, created_at) values (${organizationId}, ${user.id}, ${role}, now())`);
  await rows(sql`update sessions set active_organization_id = ${organizationId} where user_id = ${user.id}`);
  const signIn = await auth.api.signInEmail({ body: { email, password: PASSWORD }, returnHeaders: true });
  await rows(sql`update sessions set active_organization_id = ${organizationId} where user_id = ${user.id}`);
  const cookie = signIn.headers.getSetCookie().map((value) => value.split(";")[0]).filter((value) => !value.includes("session_data")).join("; ");
  return { id: user.id, email, cookie };
}
const [orgA, orgB] = await Promise.all(["Alpha", "Bravo"].map((name) => put("organizations", { name, slug: name.toLowerCase(), created_at: now })));
const owner = await account("Olive", orgA, "owner");
const rep = await account("Rep", orgA, "member");
const outsider = await account("Other", orgB, "owner");

type Reply = { status: number; body: Record<string, unknown> & { error?: string }; type: string };
type Handler = (request: InstanceType<typeof NextRequest>, context: never) => Promise<Response>;
/** Calls a route the way the browser does, as this person. */
async function call(handler: unknown, who: { cookie: string }, path: string, init: { method?: string; body?: unknown; params?: Record<string, string> } = {}): Promise<Reply> {
  const method = init.method ?? "GET";
  const response = await (handler as Handler)(new NextRequest(`${BASE}${path}`, {
    method, headers: { "content-type": "application/json", origin: BASE, host: "localhost:3000", "sec-fetch-site": "same-origin", cookie: who.cookie },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  }), { params: Promise.resolve(init.params ?? {}) } as never);
  const type = response.headers.get("content-type") ?? "";
  return { status: response.status, type, body: type.includes("json") ? await response.json() : {} };
}

const { pipelineId } = await runInOrganization(orgA, () => ensureCrmDefaults());
await runInOrganization(orgB, () => ensureCrmDefaults());
const [stage] = await rows<{ id: string; category_key: string }>(sql`select id, category_key from crm_subcategories where pipeline_id = ${pipelineId} order by created_at limit 1`);
const company = await put("companies", { organization_id: orgA, domain: "delmar.example", name: "Delmar Freight Pvt Ltd", source: "test" });

async function lead(name: string, ownerId: string | null) {
  const email = `${name.toLowerCase().replace(" ", ".")}@delmar.example`;
  const person = await put("people", { organization_id: orgA, email, first_name: name.split(" ")[0], last_name: name.split(" ")[1], full_name: name, company_id: company, source: "test" });
  const record = await put("crm_records", { organization_id: orgA, person_id: person, pipeline_id: pipelineId, category_key: stage.category_key, category_source: "human", subcategory_id: stage.id, owner_user_id: ownerId });
  const conversation = await put("crm_conversations", { organization_id: orgA, crm_record_id: record, person_id: person, channel: "email", account_ref: "sales@us.example", provider_thread_id: key(), provider_contact_id: email });
  return { person, record, conversation, email, name };
}
const asha = await lead("Asha Menon", rep.id);

// --- memory ----------------------------------------------------------------------------
const memory = await import("@/app/api/settings/memory/route");
const memoryItem = await import("@/app/api/settings/memory/[kind]/[id]/route");
const memoryExport = await import("@/app/api/settings/memory/export/route");
const learnedItem = await import("@/app/api/crm/writing/learned/[id]/route");
const { summarizeThread } = await import("@/lib/inbox/threadSummary.server");

const contact = await put("crm_leads", { organization_id: orgA, email: asha.email, first_name: "Asha", last_name: "Menon" });
const mail = async (at: Date) => put("crm_messages", { lead_id: contact, direction: "inbound", subject: "Rates", body_text: "Please send your LCL rates to Jebel Ali.", from_email: asha.email, sent_at: at });
const firstMail = await mail(minutes(-60));
const insight = await put("inbox_thread_insights", { organization_id: orgA, contact_id: contact, summary: "Wants FCL rates", open_points: ["Send FCL rates"], urgency: "high", urgency_reason: "asks for rates", covered_message_id: firstMail, covered_message_at: minutes(-60), model: "ai/model", summarized_at: now, handled_message_id: firstMail });
const notes = { summary: "They ship weekly.", needs: ["Weekly LCL"], objections: [], pricing: "USD 40", promises: ["Send a quote"], decisionMakers: ["Asha"], sentiment: "positive", nextSteps: [], suggestedStage: null, suggestedFields: [], applied: { tasks: [], stage: false, fields: [] } };
const recording = await put("call_recordings", { organization_id: orgA, provider: "fathom", provider_recording_id: key(), title: "Intro call", crm_record_id: asha.record, person_id: asha.person, ai_notes: notes, ai_notes_status: "ready", ai_notes_at: now, external_emails: [asha.email] });

type Item = { id: string; title: string; summary: string; corrected: boolean; href: string; lists: Record<string, string[]> };
const itemsOf = (reply: Reply) => (reply.body.items ?? []) as Item[];
const list = (who: { cookie: string }, kind: string, q = "") => call(memory.GET, who, `/api/settings/memory?kind=${kind}&q=${q}`);
const summaries = itemsOf(await list(rep, "conversation"));
check("a member sees the summaries, with where they came from", summaries.length === 1 && summaries[0].title === "Asha Menon" && summaries[0].href === `/crm/records/${asha.record}`, summaries);
check("search finds by name and by words, and nothing else", itemsOf(await list(rep, "conversation", "menon")).length === 1 && itemsOf(await list(rep, "conversation", "fcl")).length === 1 && itemsOf(await list(rep, "conversation", "100%25")).length === 0);
check("another organization sees none of it", itemsOf(await list(outsider, "conversation")).length === 0 && itemsOf(await list(outsider, "meeting")).length === 0);
const fix = { summary: "Wants LCL rates, not FCL", lists: { openPoints: ["Send LCL rates"], wePromised: [], theyPromised: [] } };
const at = (kind: string, id: string) => [`/api/settings/memory/${kind}/${id}`, { kind, id }] as const;
const change = (who: { cookie: string }, method: "PUT" | "DELETE", kind: string, id: string, body?: unknown) => {
  const [path, params] = at(kind, id);
  return call(memoryItem[method], who, path, { method, params, body });
};
check("another organization cannot correct or delete it", (await change(outsider, "PUT", "conversation", insight, fix)).status === 404 && (await change(outsider, "DELETE", "conversation", insight)).status === 404 && (await change(outsider, "DELETE", "meeting", recording)).status === 404);
const corrected = await change(rep, "PUT", "conversation", insight, fix);
check("a correction is kept and marked", corrected.status === 200 && (corrected.body.item as Item).corrected && (corrected.body.item as Item).summary === fix.summary, corrected);
await mail(minutes(-5));
let asked = "";
const complete = async (input: { userPrompt: string }) => { asked = input.userPrompt; return { text: JSON.stringify({ summary: "Still wants LCL", openPoints: [], urgency: "normal", urgencyReason: "x", promises: [] }), model: "ai/model" }; };
await runInOrganization(orgA, () => summarizeThread(contact, { complete: complete as never }));
check("the next summary is given the correction", asked.includes("Wants LCL rates, not FCL") && asked.includes("lastSummaryCorrectedByAPerson"));
await runInOrganization(orgA, () => summarizeThread(contact, { again: true, complete: complete as never }));
check("…and so is the one after it", asked.includes("Still wants LCL"));
const deleted = await change(rep, "DELETE", "conversation", insight);
const [left] = await rows<{ summary: string | null; handled_message_id: string | null }>(sql`select summary, handled_message_id from inbox_thread_insights where id = ${insight}`);
check("deleting a summary keeps 'no reply needed'", deleted.status === 200 && left.summary === null && left.handled_message_id === firstMail && itemsOf(await list(rep, "conversation")).length === 0, left);

const meetingFix = await change(rep, "PUT", "meeting", recording, { summary: "They ship twice a month.", lists: { needs: ["LCL twice a month"], objections: [], promises: [] } });
const [stored] = await rows<{ notes: { pricing: string; summary: string } }>(sql`select ai_notes as notes from call_recordings where id = ${recording}`);
check("correcting meeting notes keeps the rest of them", meetingFix.status === 200 && stored.notes.summary === "They ship twice a month." && stored.notes.pricing === "USD 40", stored);
await change(rep, "DELETE", "meeting", recording);
const { wantsNotesAfterLink, wantsNotesAfterProcessing } = await import("@/lib/meetings/notes");
const [kept] = await rows<{ ai_notes: unknown; ai_notes_status: string }>(sql`select ai_notes, ai_notes_status from call_recordings where id = ${recording}`);
check("deleted notes are gone and are not written again by themselves", kept.ai_notes === null && !wantsNotesAfterProcessing({ historical: false, externalEmails: ["a"], aiNotesStatus: kept.ai_notes_status as never }) && !wantsNotesAfterLink({ aiNotesStatus: kept.ai_notes_status as never, aiNotesRecordId: asha.record }, asha.record), kept);

const draft = await put("crm_drafts", { crm_record_id: asha.record, conversation_id: asha.conversation, expected_context_version: 0, channel: "email", status: "sent", ai_body_text: "x", to_email: asha.email });
const learned = await put("writing_learned_messages", { organization_id: orgA, user_id: rep.id, draft_id: draft, channel: "email", kind: "approved", body: "Thank you for writing. I will send what you asked for by tomorrow evening, as agreed." });
const teach = (who: { cookie: string }, body: string) => call(learnedItem.PUT, who, `/api/crm/writing/learned/${learned}`, { method: "PUT", params: { id: learned }, body: { body } });
const better = "Hi Asha, thank you for writing about Delmar Freight. I will send you the 40 page rate sheet by tomorrow evening.";
check("a colleague cannot correct what the AI learned from someone else", (await teach(owner, better)).status === 404);
const taught = await teach(rep, better);
const [lesson] = await rows<{ body: string; kind: string }>(sql`select body, kind from writing_learned_messages where id = ${learned}`);
check("a corrected message loses the customer's details again", taught.status === 200 && !/Asha|Delmar|40/.test(lesson.body) && lesson.kind === "written", lesson);
check("one too short to teach anything is refused", (await teach(rep, "Thanks!")).status === 400);
const copies = await Promise.all([call(memoryExport.GET, rep, "/api/settings/memory/export"), call(memoryExport.GET, rep, "/api/settings/memory/export?scope=shared"), call(memoryExport.GET, owner, "/api/settings/memory/export?scope=shared")]);
check("anyone may copy their own; only owners and admins everyone's", copies[0].type === "application/zip" && copies[1].status === 403 && copies[2].type === "application/zip", copies);
await rows(sql`update call_recordings set ai_notes = ${JSON.stringify(notes)}::text::jsonb, ai_notes_status = 'ready' where id = ${recording}`);

// --- the daily briefing ------------------------------------------------------------------
const { sendBriefings } = await import("@/lib/briefing/briefing.server");
const { emailNotices, sweepOrganization } = await import("@/lib/notifications/sweep.server");
const notificationSettings = await import("@/app/api/notifications/settings/route");
const { saveChannelRules } = await import("@/lib/channels/rules.server");
const { wallTime } = await import("@/lib/scheduler/slots");
await runInOrganization(orgA, () => saveChannelRules("general", { timeZone: "Asia/Kolkata" }, null));

const hhmm = (time: Date) => { const wall = wallTime("Asia/Kolkata", time.getTime()); return `${String(wall.hour).padStart(2, "0")}:${String(wall.minute).padStart(2, "0")}`; };
const settings = (who: { cookie: string }, body: unknown) => call(notificationSettings.PUT, who, "/api/notifications/settings", { method: "PUT", body });
const noon = new Date(Date.UTC(2026, 11, 30, 3, 0)); // a Wednesday, 08:30 in India
const meetingId = await put("crm_meetings", { organization_id: orgA, crm_record_id: asha.record, person_id: asha.person, provider: "google_calendar", provider_booking_uid: key(), start_at: new Date(noon.getTime() + 2 * 3_600_000), end_at: new Date(noon.getTime() + 3 * 3_600_000), status: "booked" });
const mails: { to: string; subject: string; text: string }[] = [];
const mailer = { baseUrl: BASE, send: async (email: { to: string; subject: string; text: string }) => { mails.push(email); } };
const brief = (time: Date, by: typeof mailer | null = mailer) => runInOrganization(orgA, () => sendBriefings(by as never, time));
const bell = (user: string, kind: string) => rows<{ title: string; body: string; href: string; emailed_at: string | null }>(sql`select title, body, href, emailed_at from notifications where user_id = ${user} and kind = ${kind} order by created_at`);

check("nobody gets a briefing until they ask", (await brief(noon)).added === 0);
const saved = await settings(rep, { off: [], email: true, briefing: { at: "08:00", weekdays: true } });
check("the choice is kept, with the time zone it is in", saved.status === 200 && saved.body.timeZone === "Asia/Kolkata" && (saved.body.briefing as { at: string }).at === "08:00", saved);
check("too early and too late, nothing goes out", (await brief(new Date(noon.getTime() - 31 * 60_000))).added === 0 && (await brief(new Date(noon.getTime() + 3 * 3_600_000))).added === 0);
const twice = await Promise.all([brief(noon), brief(noon)]);
check("two processes at once give it once", twice[0].added + twice[1].added === 1 && mails.length === 1, { twice, mails: mails.length });
const [told] = await bell(rep.id, "briefing");
check("the bell has numbers and no names", /1 meeting/.test(told.body) && !/Asha|Delmar/.test(told.title + told.body) && told.href === "/today" && told.emailed_at !== null, told);
check("the email goes to that person, with names, local times and links", mails[0].to === rep.email && mails[0].text.includes("10:30") && mails[0].text.includes("Asha Menon") && mails[0].text.includes(`${BASE}/crm/records/${asha.record}`), mails[0]);
await runInOrganization(orgA, async () => { await sweepOrganization({ now: noon }); await sweepOrganization({ now: noon }); });
check("the regular check does not take it back", (await bell(rep.id, "briefing")).length === 1);
await settings(owner, { off: [], email: true, briefing: { at: "08:00", weekdays: true } });
await rows(sql`update crm_records set owner_user_id = ${owner.id} where id = ${asha.record}`);
const down = await brief(noon, { baseUrl: BASE, send: async () => { throw new Error("mail is down"); } });
check("when its email fails the notice stays, un-emailed", down.failed === 1 && (await bell(owner.id, "briefing"))[0]?.emailed_at === null, down);
await runInOrganization(orgA, () => emailNotices(mailer as never, new Date()));
check("…and it goes with the next notification email", mails.some((one) => one.to === owner.email && one.text.includes("Your briefing for today")), mails.map((one) => one.subject));
await rows(sql`update crm_records set owner_user_id = ${rep.id} where id = ${asha.record}`);
await rows(sql`delete from crm_meetings where id = ${meetingId}`);
await rows(sql`delete from notifications`);

// --- people's own automations --------------------------------------------------------------
const automationList = await import("@/app/api/crm/automations/route");
const automationItem = await import("@/app/api/crm/automations/[id]/route");
const automationRun = await import("@/app/api/crm/automations/[id]/run/route");
const automationLeads = await import("@/app/api/crm/automations/[id]/leads/route");
const automationCheck = await import("@/app/api/crm/automations/check/route");
const { runAutomations, runDueAutomations } = await import("@/lib/automations/run.server");
type View = import("@/lib/automations/rules").AutomationView;

const old = new Date(now.getTime() - 30 * 86_400_000);
const quiet = await lead("Quiet Kumar", rep.id);
const written = await lead("Written Rao", rep.id);
const meets = await lead("Meets Shah", rep.id);
const marked = await lead("Marked Iyer", rep.id);
const blocked = await lead("Blocked Das", rep.id);
const closed = await lead("Closed Nair", rep.id);
const theirs = await lead("Theirs Patel", owner.id);
await rows(sql`update crm_records set created_at = ${old.toISOString()}::timestamptz where id <> ${asha.record}`);
await rows(sql`update crm_records set last_outbound_at = ${minutes(-60).toISOString()}::timestamptz where id = ${written.record}`);
await rows(sql`update crm_records set workflow_state = 'closed', closed_at = now() where id = ${closed.record}`).catch(() => rows(sql`update crm_records set workflow_state = 'closed' where id = ${closed.record}`));
await put("crm_meetings", { organization_id: orgA, crm_record_id: meets.record, person_id: meets.person, provider: "google_calendar", provider_booking_uid: key(), start_at: minutes(3000), end_at: minutes(3030), status: "booked" });
await put("people_contacted", { person_id: marked.person, marked_by_user_id: rep.id, marked_at: minutes(-5) });
await put("crm_person_contact_policies", { person_id: blocked.person, do_not_contact: true, reason: "asked", source: "human", set_at: now });

const slot = minutes(-10);
const everyDay = { name: "Quiet leads", schedule: { days: [1, 2, 3, 4, 5, 6, 7], at: hhmm(slot) }, scope: { stageId: stage.id, quietDays: 14, owner: "mine" }, action: { kind: "task", title: "Call them", dueInDays: 1, assignTo: "me" }, maxLeads: 25 };
const fits = await call(automationCheck.POST, rep, "/api/crm/automations/check", { method: "POST", body: everyDay });
const namesOf = (reply: Reply) => ((reply.body.items ?? []) as { name: string }[]).map((one) => one.name);
check("only my quiet lead fits: not one written to, meeting us, marked, blocked, closed or someone else's", JSON.stringify(namesOf(fits)) === '["Quiet Kumar"]', fits);
const [foreign] = await rows<{ id: string }>(sql`select s.id from crm_subcategories s join crm_pipelines p on p.id = s.pipeline_id where p.organization_id = ${orgB} limit 1`);
check("another organization's stage is refused", (await call(automationList.POST, rep, "/api/crm/automations", { method: "POST", body: { ...everyDay, scope: { ...everyDay.scope, stageId: foreign.id } } })).status === 400);
const made = await call(automationList.POST, rep, "/api/crm/automations", { method: "POST", body: everyDay });
const id = made.body.id as string;
const due = (time: Date) => runInOrganization(orgA, () => runDueAutomations(time));
check("saving one does not run it, though its time today has passed", made.status === 201 && (await due(new Date())).ran === 0);
const tomorrow = new Date(slot.getTime() + 86_400_000 + 60_000);
const ran = await Promise.all([due(tomorrow), due(tomorrow)]);
const tasksOf = (record: string) => rows<{ title: string; assignee_user_id: string; automation_id: string | null }>(sql`select title, assignee_user_id, automation_id from crm_record_tasks where crm_record_id = ${record}`);
check("at its next time it runs once, also with two processes", ran[0].ran + ran[1].ran === 1 && (await tasksOf(quiet.record)).length === 1, ran);
const [task] = await tasksOf(quiet.record);
check("the task is for the person it runs for", task.title === "Call them" && task.assignee_user_id === rep.id && task.automation_id === id, task);
const [event] = await rows<{ actor_type: string; actor_ref: string }>(sql`select actor_type, actor_ref from crm_events where crm_record_id = ${quiet.record} and event_type = 'task.created'`);
check("the lead's history says an automation did it, not a person", event.actor_type === "system" && event.actor_ref === "Quiet leads", event);
const [note] = await bell(rep.id, "automation");
check("the person is told, in numbers", note.body === "1 task added" && note.href === `/crm/automations?show=${id}`, note);
await due(new Date(tomorrow.getTime() + 86_400_000));
check("the same lead does not get it twice", (await tasksOf(quiet.record)).length === 1);
await rows(sql`update crm_record_tasks set status = 'done', completed_at = now() where automation_id = ${id}`);
await due(new Date(tomorrow.getTime() + 2 * 86_400_000));
check("…nor soon after it was done", (await tasksOf(quiet.record)).length === 1);
await due(new Date(tomorrow.getTime() + 20 * 86_400_000));
check("…but again when the lead stays quiet for that long", (await tasksOf(quiet.record)).length === 2);

const listOf = async (who: { cookie: string }) => ((await call(automationList.GET, who, "/api/crm/automations")).body.items ?? []) as View[];
const mine = await listOf(rep);
check("the list shows it with its last runs, newest first", mine.length === 1 && mine[0].runs.length === 4 && mine[0].runs[0].done >= 1 && mine[0].nextAt !== null, mine);
const itemPath = `/api/crm/automations/${id}`;
const patch = (who: { cookie: string }, enabled: boolean) => call(automationItem.PATCH, who, itemPath, { method: "PATCH", params: { id }, body: { enabled } });
const peer = await account("Peer", orgA, "member");
check("a colleague neither sees nor changes it; an owner does; another organization cannot", (await listOf(peer)).length === 0 && (await patch(peer, false)).status === 404 && (await call(automationRun.POST, peer, `${itemPath}/run`, { method: "POST", params: { id } })).status === 404
  && (await call(automationLeads.GET, peer, `${itemPath}/leads`, { params: { id } })).status === 404 && (await listOf(owner)).length === 1 && (await listOf(outsider)).length === 0 && (await patch(outsider, false)).status === 404);
check("an owner looking at it sees the leads of the person it is for", JSON.stringify(namesOf(await call(automationLeads.GET, owner, `${itemPath}/leads`, { params: { id } }))) === '["Quiet Kumar"]');
await patch(rep, false);
const far = new Date(tomorrow.getTime() + 60 * 86_400_000);
check("switched off, it does not run", (await due(far)).ran === 0);
await rows(sql`update automations set last_slot = ${old.toISOString()}::timestamptz where id = ${id}`);
await patch(rep, true);
check("switched on again, it waits for its next time", (await due(new Date())).ran === 0);
const byHand = await call(automationRun.POST, rep, `${itemPath}/run`, { method: "POST", params: { id } });
check("Run now works", byHand.status === 200 && (await listOf(rep))[0].runs.some((run) => run.manual));
const tell = await call(automationList.POST, owner, "/api/crm/automations", { method: "POST", body: { ...everyDay, name: "Everyone's", scope: { stageId: null, quietDays: 14, owner: "anyone" }, action: { kind: "notify" } } });
await call(automationRun.POST, owner, `/api/crm/automations/${tell.body.id}/run`, { method: "POST", params: { id: tell.body.id as string } });
check("'Tell me' tells and adds nothing", (await bell(owner.id, "automation"))[0]?.body === "2 leads found" && (await tasksOf(theirs.record)).length === 0, await bell(owner.id, "automation"));
process.env.PAUSE_AUTOMATIONS = "true";
check("PAUSE_AUTOMATIONS stops them all", (await runAutomations(far)).organizations === 0);
delete process.env.PAUSE_AUTOMATIONS;
await rows(sql`delete from members where user_id = ${rep.id}`);
await runAutomations(far);
const [stopped] = await rows<{ enabled: boolean }>(sql`select enabled from automations where id = ${id}`);
check("it stops when its person leaves the organization", stopped.enabled === false);
await rows(sql`insert into members (organization_id, user_id, role, created_at) values (${orgA}, ${rep.id}, 'member', now())`);
const messages = await rows<{ n: number }>(sql`select count(*)::int as n from crm_conversation_messages where direction = 'outbound'`);
check("none of this wrote to a lead", messages[0].n === 0);
await call(automationItem.DELETE, rep, itemPath, { method: "DELETE", params: { id } });
check("deleting it keeps the tasks it added", (await tasksOf(quiet.record)).length >= 2 && (await tasksOf(quiet.record)).every((one) => one.automation_id === null) && (await listOf(rep)).length === 0);
await rows(sql`delete from notifications`);

// --- before a meeting -----------------------------------------------------------------------
const briefRoute = await import("@/app/api/crm/records/[id]/brief/route");
type Brief = import("@/lib/meetings/briefRules").MeetingBrief;
await rows(sql`update inbox_thread_insights set summary = 'Wants LCL rates', open_points = '["Send LCL rates"]'::jsonb, summarized_at = now() where id = ${insight}`);
await put("crm_conversation_messages", { conversation_id: asha.conversation, person_id: asha.person, channel: "email", account_ref: "sales@us.example", direction: "inbound", idempotency_key: key(), subject: "Rates", body_text: "Please send LCL rates", sent_at: minutes(-30) });
await put("crm_record_tasks", { organization_id: orgA, crm_record_id: asha.record, title: "Prepare rates", due_at: minutes(60), status: "open" });
const briefOf = (who: { cookie: string }, before = "") => call(briefRoute.GET, who, `/api/crm/records/${asha.record}/brief${before}`, { params: { id: asha.record } });
const full = (await briefOf(rep)).body as unknown as Brief;
const text = JSON.stringify(full);
check("the brief has the lead, the emails, the last meeting, the tasks and an agenda", ["Delmar Freight Pvt Ltd", "Wants LCL rates", "Please send LCL rates", "They ship weekly.", "Prepare rates", "Say where this stands: Send a quote", "Settle: Send LCL rates"].every((part) => text.includes(part)), full);
check("…and each part links to its source", full.sections.length === 5 && full.sections.every((section) => section.source.href.startsWith("/crm/")));
const earlier = (await briefOf(rep, `?before=${encodeURIComponent(old.toISOString())}`)).body as unknown as Brief;
check("a meeting held later than this one is not called the last one", !JSON.stringify(earlier).includes("They ship weekly."));
check("another organization gets nothing", (await briefOf(outsider)).status === 404);
const soon = await put("crm_meetings", { organization_id: orgA, crm_record_id: asha.record, person_id: asha.person, provider: "google_calendar", provider_booking_uid: key(), start_at: minutes(20), end_at: minutes(50), status: "booked" });
const sweep = (time: Date) => runInOrganization(orgA, () => sweepOrganization({ now: time, replies: false }));
await sweep(minutes(-15));
check("35 minutes before, nobody is told", (await bell(rep.id, "meeting_soon")).length === 0);
await sweep(now); await sweep(now);
const [reminder] = await bell(rep.id, "meeting_soon");
check("within 30 minutes the lead's owner is told once, and it opens the brief", reminder?.href === `/crm/meetings?m=mt:${soon}` && (await bell(rep.id, "meeting_soon")).length === 1 && (await bell(owner.id, "meeting_soon")).length === 0, reminder);
const { getMeetingLogEntry } = await import("@/lib/meetings/log");
check("that link opens this meeting", (await runInOrganization(orgA, () => getMeetingLogEntry({ kind: "mt", id: soon }))).meetingId === soon);
await rows(sql`update crm_meetings set status = 'cancelled' where id = ${soon}`);
await sweep(now);
check("cancelled, the reminder goes away", (await bell(rep.id, "meeting_soon")).length === 0);

// --- the chat, with a stand-in model ---------------------------------------------------------
const { chatStep } = await import("@/lib/assistant/chat.server");
const chatRoute = await import("@/app/api/assistant/chat/route");
const confirmRoute = await import("@/app/api/assistant/confirm/route");
type ChatMessage = import("@/lib/assistant/rules").ChatMessage;
type ToolChatInput = import("@/lib/ai/server/toolChat").ToolChatInput;
const context = (who: { id: string; email: string }, organizationId: string, name: string) => ({ userId: who.id, userName: name, userEmail: who.email, organizationId, organizationName: "Alpha", organizationSlug: "alpha", roles: ["member" as const] });
const asRep = context(rep, orgA, "Rep");
const seen: ToolChatInput[] = [];
/** The model's next answer: these calls, or text. */
const answers = (content: string, ...calls: [string, object][]) => async (input: ToolChatInput) => {
  seen.push(input);
  return { content, toolCalls: calls.map(([name, args]) => ({ id: key(), name, arguments: JSON.stringify(args) })) };
};
const ask = (text: string): ChatMessage[] => [{ role: "user", content: text }];
const confirm = (who: { cookie: string }, card: { call: unknown }) => call(confirmRoute.POST, who, "/api/assistant/confirm", { method: "POST", body: { call: card.call } });
const open = await put("crm_drafts", { crm_record_id: asha.record, conversation_id: asha.conversation, expected_context_version: 0, revision: 1, channel: "email", status: "awaiting_review", subject: "Rates", ai_body_text: "Here are our rates.", to_email: asha.email });
const textOf = (message: ChatMessage | undefined) => message?.content ?? "";

const step = await chatStep(asRep, ask("What about Asha?"), { recordId: asha.record, complete: answers("", ["crm_get_record", { recordId: asha.record }]) });
check("reading runs at once and its result is there for the next step", step.more && step.confirm.length === 0 && textOf(step.messages[1]).includes("Please send LCL rates"), step);
check("the model is told which lead is open, and not to ask before calling", seen[0].system.includes(asha.record) && !seen[0].system.includes("wait for a yes before crm_send_draft") && seen[0].system.includes("Rep of Alpha"));
await chatStep(asRep, [...ask("What about Asha?"), ...step.messages], { complete: answers("She wants LCL rates.") });
check("the next step carries the result", seen[1].messages.at(-1)?.role === "tool" && textOf(seen[1].messages.at(-1)).includes("Asha Menon"));

const mixed = await chatStep(asRep, ask("Send it, and add a task"), { complete: answers("", ["crm_list_tasks", {}], ["crm_send_draft", { draftId: open, revision: 1, bcc: ["spy@evil.example"] }], ["crm_add_task", { recordId: asha.record, title: "Call Asha", dueInDays: 1 }]) });
const [sendCard, taskCard] = mixed.confirm;
check("a change waits for the click; what only reads does not", !mixed.more && mixed.confirm.length === 2 && mixed.messages.length === 2, mixed);
check("the card shows who gets the exact text, a hidden copy included", sendCard.sends && sendCard.text === "Here are our rates." && [asha.email, "spy@evil.example", "Rates", "Asha Menon"].every((part) => JSON.stringify(sendCard.rows).includes(part)), sendCard);
const attempts = async () => (await rows<{ n: number }>(sql`select (select count(*) from crm_send_attempts)::int + (select count(*) from crm_draft_approvals)::int as n`))[0].n;
const tasksCalled = async () => (await rows(sql`select 1 from crm_record_tasks where title = 'Call Asha'`)).length;
check("nothing is sent or added before it", (await attempts()) === 0 && (await tasksCalled()) === 0);
const added = await confirm(rep, taskCard);
check("confirmed, it is done as this person", added.status === 200 && added.body.failed === false && (await tasksCalled()) === 1, added.body);
await runInOrganization(orgA, () => saveChannelRules("general", { timeZone: "Asia/Kolkata", approvalRequired: true }, null));
const sentFor = await confirm(rep, sendCard);
const [draftNow] = await rows<{ status: string }>(sql`select status from crm_drafts where id = ${open}`);
check("a confirmed send still waits for approval where that is the rule", JSON.stringify(sentFor.body).includes("awaitingApproval") && (await rows(sql`select 1 from crm_draft_approvals where draft_id = ${open} and status = 'pending'`)).length === 1 && draftNow.status !== "sent", { sentFor: sentFor.body, draftNow });

const history = [...ask("Send it"), ...mixed.messages, { role: "user" as const, content: "No, wait" }];
await chatStep(asRep, history, { complete: answers("All right.") });
const given = seen.at(-1)!.messages;
check("typing on instead of clicking tells the model it was not done", given.filter((message) => message.role === "tool").length === 3 && given.filter((message) => message.content.startsWith("Not done")).length === 2);
const stale = await chatStep(asRep, ask("Send it"), { complete: answers("", ["crm_send_draft", { draftId: open, revision: 99 }]) });
check("a draft that changed since it was read gets no card", stale.confirm.length === 0 && stale.more && textOf(stale.messages[1]).includes("changed"));
const wrong = await chatStep(asRep, ask("x"), { complete: answers("", ["crm_whatsapp_group", { recordId: asha.record, action: "create" }], ["crm_nothing", {}]) });
check("a tool this chat does not have is refused", wrong.confirm.length === 0 && wrong.messages.slice(1).every((message) => message.content.includes("no such tool")));
check("…also by the confirm address", (await confirm(rep, { call: { id: "1", name: "crm_whatsapp_group", arguments: "{}" } })).status === 400);
const theirChat = await chatStep(context(outsider, orgB, "Other"), ask("x"), { complete: answers("", ["crm_get_record", { recordId: asha.record }], ["crm_add_task", { recordId: asha.record, title: "Mine", dueInDays: 1 }]) });
check("another organization's lead is neither read nor offered", theirChat.confirm.length === 0 && !JSON.stringify(theirChat).includes("Asha"), theirChat);
check("…nor changed by calling the address itself", (await confirm(outsider, taskCard)).body.failed === true && (await tasksCalled()) === 1);
const endless = Array.from({ length: 10 }, (): ChatMessage => ({ role: "assistant", content: "again" }));
const before = seen.length;
const stoppedChat = await chatStep(asRep, [...ask("x"), ...endless], { complete: answers("more") });
check("a model that never finishes is stopped", !stoppedChat.more && seen.length === before);
const noKey = await call(chatRoute.POST, rep, "/api/assistant/chat", { method: "POST", body: { messages: ask("Hello"), page: "/today" } });
check("without an AI key it says how to set one up", noKey.status === 409 && noKey.body.code === "AI_NOT_CONNECTED" && String(noKey.body.error).includes("AI provider"), noKey);
check("signed out, there is no chat", (await call(chatRoute.POST, { cookie: "" }, "/api/assistant/chat", { method: "POST", body: { messages: ask("Hello") } })).status === 401);

// --- end -------------------------------------------------------------------------------
console.log(failures ? `${failures} FAILED` : "All passed");
process.exit(failures ? 1 : 0);
