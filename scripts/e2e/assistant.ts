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
const fix = { summary: "Wants LCL rates, not FCL", lists: { openPoints: ["Send LCL rates"] } };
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
const complete = async (input: { userPrompt: string }) => { asked = input.userPrompt; return { text: JSON.stringify({ summary: "Still wants LCL", openPoints: [], urgency: "normal", urgencyReason: "x" }), model: "ai/model" }; };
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

// --- end -------------------------------------------------------------------------------
console.log(failures ? `${failures} FAILED` : "All passed");
process.exit(failures ? 1 : 0);
