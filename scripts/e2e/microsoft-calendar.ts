/**
 * End-to-end check of Outlook calendars against a pretend Microsoft: sign-in
 * and Graph are answered in memory, so nothing leaves this machine. Covers
 * the first read, booking, moving and cancelling, a meeting the lead
 * organized, deletions, a move out of view, an edited occurrence, failed
 * reads, a person's own unlink, two teammates on one meeting, a Cal.com
 * booking, a Google calendar beside it (through the shared code, without
 * Google's API), refresh tokens, and disconnecting or switching accounts.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/microsoft-calendar.ts
 *
 * Creates its own organization; refuses any DATABASE_URL that is not
 * localhost. The sign-in routes themselves are not covered here.
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
process.env.PAUSE_MEETING_SYNC = "false";

const { db } = await import("@/lib/db");
const { members, organizations, users } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { crmMeetings, crmRecords, crmSubcategories } = await import("@/lib/crm/schema");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { calendarEvents, memberConnections } = await import("@/lib/meetings/schema");
const { disconnectMemberConnection, getMemberConnection, outlookCredentialsOf, saveOutlookConnection } = await import("@/lib/meetings/connections");
const { runMeetingSync } = await import("@/lib/meetings/calendarSync");
const { exchangeOutlookCode, outlookCalendarOwner } = await import("@/lib/meetings/outlook");
const { applyCalendarEvent } = await import("@/lib/meetings/calendarEvents");
const { parseGoogleEvent } = await import("@/lib/meetings/rules");
const { syncOutlookConnection } = await import("@/lib/meetings/outlookSync");
const { unlinkMeetingEntry } = await import("@/lib/meetings/logLinks");
const { listMeetingLog } = await import("@/lib/meetings/log");
const { parseMeetingLogQuery } = await import("@/lib/meetings/logRules");
const { disconnectPlatformIntegration, savePlatformIntegration } = await import("@/lib/platform/credentials");
const { runInOrganization } = await import("@/lib/tenancy/scope");

const token = crypto.randomUUID().slice(0, 8);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

// ── The pretend Microsoft ────────────────────────────────────────────────
type Item = {
  id: string; iCalUId: string; subject: string; start: number; end: number; organizer: string;
  attendees: { address: string; response?: string }[]; isCancelled?: boolean;
  /** Deleted in Outlook: gone from the calendar, still there by id. */
  inDeletedItems?: boolean;
};
const microsoft = {
  secret: "test-secret",
  calendars: new Map<string, Item[]>(),
  /** The one refresh token each account may use now. */
  refresh: new Map<string, string>(),
  failPage: null as number | null,
  /** An id the paged listing skips, as when the calendar changes between pages. */
  skipInListing: null as string | null,
  /** An id Microsoft refuses to open. */
  refuseLookup: null as string | null,
  onList: null as null | (() => Promise<void>),
  signInDown: false,
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refuse = (status: number, code: string) => json(status, { error: { code, message: `${code} from the test server` } });
const graphTime = (ms: number) => ({ dateTime: `${new Date(ms).toISOString().slice(0, 19)}.0000000`, timeZone: "UTC" });
const address = (value: string) => ({ emailAddress: { address: value, name: value.split("@")[0] } });
const asGraph = (item: Item) => ({
  id: item.id, iCalUId: item.iCalUId, subject: item.subject, start: graphTime(item.start), end: graphTime(item.end),
  isAllDay: false, isCancelled: Boolean(item.isCancelled), isDraft: false, showAs: "busy", organizer: address(item.organizer),
  attendees: item.attendees.map((a) => ({ ...address(a.address), type: "required", status: { response: a.response ?? "none" } })),
  location: { displayName: "" }, onlineMeeting: { joinUrl: `https://teams.microsoft.com/l/${item.iCalUId}` }, webLink: "https://outlook.office365.com/x",
});

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  if (url.host === "login.microsoftonline.com") {
    assert.match(url.pathname, /^\/contoso\.onmicrosoft\.com\//, "always the organization's own directory");
    const form = new URLSearchParams(String(init?.body));
    if (microsoft.signInDown) return json(503, {});
    if (form.get("client_secret") !== microsoft.secret) return json(401, { error: "invalid_client", error_description: "AADSTS7000222: expired" });
    if (form.get("grant_type") === "client_credentials") return json(200, { access_token: "app", expires_in: 3600 });
    const account = form.get("grant_type") === "authorization_code"
      ? form.get("code")!
      : [...microsoft.refresh].find(([, value]) => value === form.get("refresh_token"))?.[0];
    if (!account) return json(400, { error: "invalid_grant", error_description: "AADSTS70000: the refresh token is not valid" });
    microsoft.refresh.set(account, `refresh-${crypto.randomUUID()}`);
    return json(200, { access_token: `as:${account}`, expires_in: 3600, refresh_token: microsoft.refresh.get(account), scope: "openid https://graph.microsoft.com/Calendars.Read" });
  }
  assert.equal(url.host, "graph.microsoft.com", `unexpected call to ${url.host}`);
  assert.equal(init?.method ?? "GET", "GET", "the calendar is only ever read");
  const headers = new Headers(init?.headers);
  assert.match(headers.get("prefer") ?? "", /IdType="ImmutableId".*outlook\.timezone="UTC"/);
  const account = headers.get("authorization")!.replace("Bearer as:", "");
  const calendar = microsoft.calendars.get(account);
  if (!calendar) return refuse(404, "MailboxNotEnabledForRESTAPI");
  const path = url.pathname.replace("/v1.0/me/", "");
  if (path === "calendar") return json(200, { id: "main", owner: { address: account.toUpperCase(), name: "Rep" } });
  if (path === "calendar/calendarView") {
    assert(!url.searchParams.get("$select")!.includes("body"), "the text of a meeting is never asked for");
    const from = Date.parse(url.searchParams.get("startDateTime")!);
    const to = Date.parse(url.searchParams.get("endDateTime")!);
    const wide = to - from > 100 * DAY;
    const skip = Number(url.searchParams.get("$skip") ?? 0);
    if (wide && skip === 0) await microsoft.onList?.();
    if (wide && microsoft.failPage === skip / 2 + 1) return refuse(503, "ServiceUnavailable");
    const rows = calendar.filter((item) => !item.inDeletedItems && item.end > from && item.start < to && !(wide && item.id === microsoft.skipInListing)).sort((a, b) => a.start - b.start);
    // Two to a page, so paging is exercised.
    const next = new URL(url);
    next.searchParams.set("$skip", String(skip + 2));
    return json(200, { value: rows.slice(skip, skip + 2).map(asGraph), ...(rows.length > skip + 2 ? { "@odata.nextLink": next.href } : {}) });
  }
  assert(path.startsWith("events/"), path);
  if (decodeURIComponent(path.slice(7)) === microsoft.refuseLookup) return refuse(400, "ErrorInvalidIdMalformed");
  const item = calendar.find((candidate) => candidate.id === decodeURIComponent(path.slice(7)));
  return item ? json(200, asGraph(item)) : refuse(404, "ErrorItemNotFound");
}) as typeof fetch;

// ── Fixtures ─────────────────────────────────────────────────────────────
const domain = `contoso-${token}.test`;
const rep = `rep@${domain}`;
const colleague = `colleague@${domain}`;
const now = Math.floor(Date.now() / HOUR) * HOUR;
function put(account: string, lead: string, startsIn: number, over: Partial<Item> = {}): Item {
  const id = crypto.randomUUID();
  const item: Item = {
    id: `AAk/${id}==`, iCalUId: `uid-${id}`, subject: `Demo ${lead}`, start: now + startsIn, end: now + startsIn + HOUR / 2,
    organizer: account, attendees: [{ address: lead, response: "accepted" }], ...over,
  };
  microsoft.calendars.get(account)!.push(item);
  return item;
}
microsoft.calendars.set(rep, []);
microsoft.calendars.set(colleague, []);

// The job works every organization; an earlier run's must not take part.
await db.update(memberConnections).set({ status: "revoked" });
const [org] = await db.insert(organizations).values({ name: `Calendar e2e ${token}`, slug: `calendar-e2e-${token}` }).returning();
const orgId = org!.id;
const inScope = <T>(fn: () => Promise<T>) => runInOrganization(orgId, fn);
async function newMember(email: string) {
  const [user] = await db.insert(users).values({ name: email.split("@")[0]!, email, emailVerified: true }).returning();
  await db.insert(members).values({ organizationId: orgId, userId: user!.id, role: "member" });
  return user!.id;
}
const repId = await newMember(rep);
const colleagueId = await newMember(colleague);
await inScope(async () => {
  await ensureCrmDefaults();
  await savePlatformIntegration("microsoft", { tenantId: "Contoso.onmicrosoft.com", clientId: "00000000-0000-0000-0000-000000000001", clientSecret: "test-secret" });
});

async function newLead(name: string) {
  const email = `${name.toLowerCase()}@${name.toLowerCase()}-${token}.test`;
  await db.insert(people).values({ organizationId: orgId, email, firstName: name, fullName: name, source: "calendar-e2e" });
  return email;
}
/** What the callback does once Microsoft sent the person back. */
const connect = (userId: string, account: string) => inScope(async () => {
  const signedIn = await exchangeOutlookCode(account, "http://localhost/cb");
  const accountEmail = (await outlookCalendarOwner(signedIn))!;
  return saveOutlookConnection({ userId, accountEmail, credentials: { refreshToken: signedIn.refreshToken!, scope: signedIn.scope } });
});
const sync = (id: string) => inScope(() => syncOutlookConnection(id));
const connectionOf = (userId: string) => inScope(async () => (await getMemberConnection(userId, "outlook_calendar"))!);
const eventRow = async (item: Item) => (await db.select().from(calendarEvents).where(and(eq(calendarEvents.organizationId, orgId), eq(calendarEvents.googleEventId, item.id))))[0];
const meetingsOf = (email: string) => db
  .select({ id: crmMeetings.id, provider: crmMeetings.provider, status: crmMeetings.status, startAt: crmMeetings.startAt, calendarEventId: crmMeetings.calendarEventId })
  .from(crmMeetings).innerJoin(people, eq(people.id, crmMeetings.personId))
  .where(and(eq(crmMeetings.organizationId, orgId), eq(people.email, email)));
const stageOf = async (email: string) => (await db.select({ key: crmSubcategories.key }).from(crmRecords)
  .innerJoin(people, eq(people.id, crmRecords.personId)).leftJoin(crmSubcategories, eq(crmSubcategories.id, crmRecords.subcategoryId))
  .where(and(eq(crmRecords.organizationId, orgId), eq(people.email, email))))[0]?.key;
const remove = (account: string, item: Item) => { const list = microsoft.calendars.get(account)!; list.splice(list.indexOf(item), 1); };

console.log("Reading the calendar");
const asha = await newLead("Asha");
const ravi = await newLead("Ravi");
const old = await newLead("Old");
const demo = put(rep, asha, 2 * DAY);
const invited = put(rep, "unused@x.test", 3 * DAY, { organizer: ravi, attendees: [{ address: rep }] });
const past = put(rep, old, -90 * DAY);
const internal = put(rep, colleague, DAY);
const stranger = put(rep, `new@stranger-${token}.test`, 4 * DAY);
const connection = await connect(repId, rep);

await check("the first read books the lead's meeting at the right time and moves the stage", async () => {
  assert.equal(connection.accountEmail, rep, "the calendar's owner, not what was typed");
  const result = await sync(connection.id);
  assert.deepEqual([result.ok, result.events], [true, 5]);
  const [meeting] = await meetingsOf(asha);
  assert.deepEqual([meeting!.provider, meeting!.status, meeting!.startAt.getTime()], ["outlook_calendar", "booked", demo.start]);
  assert.equal(await stageOf(asha), "meeting_booked");
});
await check("a meeting the lead organized is theirs too", async () => assert.equal((await meetingsOf(ravi)).length, 1));
await check("history books nothing, colleagues are not leads, strangers wait for a decision", async () => {
  assert.equal((await meetingsOf(old)).length, 0);
  assert.equal((await eventRow(past))!.historical, true);
  assert.equal((await eventRow(internal))!.externalEmails.length, 0);
  assert.equal((await eventRow(stranger))!.reviewState, "pending");
});
await check("the meetings log names Outlook as the source", async () => {
  const parsed = parseMeetingLogQuery(new URLSearchParams({ tab: "upcoming" }));
  assert(parsed.ok);
  const query = parsed.value;
  const log = await inScope(() => listMeetingLog(query));
  const rows = log.entries.filter((entry) => entry.title === demo.subject);
  assert.deepEqual(rows.map((entry) => entry.source), ["outlook_calendar"]);
});

console.log("Changes");
await check("reading again changes nothing", async () => {
  const before = await eventRow(demo);
  await sync(connection.id);
  assert.deepEqual(await eventRow(demo), before);
  assert.equal((await meetingsOf(asha)).length, 1);
});
await check("a moved meeting moves", async () => {
  demo.start += HOUR; demo.end += HOUR;
  await sync(connection.id);
  const rows = await meetingsOf(asha);
  assert.deepEqual(rows.map((row) => row.startAt.getTime()), [demo.start]);
});
await check("one moved beyond the 180 days read is moved, not cancelled", async () => {
  invited.start += 300 * DAY; invited.end += 300 * DAY;
  await sync(connection.id);
  const [meeting] = await meetingsOf(ravi);
  assert.deepEqual([meeting!.status, meeting!.startAt.getTime()], ["booked", invited.start]);
});
await check("an occurrence that comes back under a new id stays the same meeting", async () => {
  const [before] = await meetingsOf(asha);
  demo.id = `AAk/new-${crypto.randomUUID()}==`;
  demo.subject = "Demo, edited";
  await sync(connection.id);
  const rows = await meetingsOf(asha);
  assert.deepEqual(rows.map((row) => [row.id, row.status]), [[before!.id, "booked"]]);
  assert.equal((await eventRow(demo))!.title, "Demo, edited");
});
await check("a page that fails, or a listing that skips a meeting, cancels nothing", async () => {
  microsoft.failPage = 2;
  const result = await sync(connection.id);
  assert.equal(result.ok, false);
  assert.equal((await connectionOf(repId)).status, "active");
  assert.match((await connectionOf(repId)).lastError ?? "", /ServiceUnavailable/);
  microsoft.failPage = null;
  microsoft.skipInListing = demo.id;
  assert.equal((await sync(connection.id)).ok, true);
  microsoft.skipInListing = null;
  assert.equal((await meetingsOf(asha))[0]!.status, "booked");
  assert.equal((await connectionOf(repId)).lastError, null);
});
await check("a deleted meeting is cancelled, still openable by id or not", async () => {
  demo.inDeletedItems = true;
  await sync(connection.id);
  assert.equal((await meetingsOf(asha))[0]!.status, "cancelled");
  const gone = await newLead("Gone");
  const item = put(rep, gone, 5 * DAY);
  await sync(connection.id);
  assert.equal((await meetingsOf(gone))[0]!.status, "booked");
  remove(rep, item);
  await sync(connection.id);
  assert.equal((await meetingsOf(gone))[0]!.status, "cancelled");
});
await check("one meeting that can't be looked up holds up neither the rest nor the sync", async () => {
  const [stuckLead, goneLead] = [await newLead("Stuck"), await newLead("After")];
  const [stuck, gone] = [put(rep, stuckLead, 5 * DAY), put(rep, goneLead, 5 * DAY + HOUR)];
  await sync(connection.id);
  const before = (await connectionOf(repId)).lastSyncedAt!;
  remove(rep, stuck);
  remove(rep, gone);
  microsoft.refuseLookup = stuck.id;
  assert.equal((await sync(connection.id)).ok, true);
  assert.deepEqual([(await meetingsOf(stuckLead))[0]!.status, (await meetingsOf(goneLead))[0]!.status], ["booked", "cancelled"]);
  assert((await connectionOf(repId)).lastSyncedAt! > before);
  microsoft.refuseLookup = null;
  await sync(connection.id);
  assert.equal((await meetingsOf(stuckLead))[0]!.status, "cancelled");
});
await check("a meeting the organizer cancelled, or the lead declined, is cancelled", async () => {
  const [one, two] = [await newLead("Called"), await newLead("Declined")];
  const [a, b] = [put(rep, one, 6 * DAY), put(rep, two, 6 * DAY)];
  await sync(connection.id);
  a.isCancelled = true;
  b.attendees[0]!.response = "declined";
  await sync(connection.id);
  assert.deepEqual([(await meetingsOf(one))[0]!.status, (await meetingsOf(two))[0]!.status], ["cancelled", "cancelled"]);
});
await check("what a person unlinked stays unlinked", async () => {
  const wrong = await newLead("Wrong");
  const item = put(rep, wrong, 7 * DAY);
  await sync(connection.id);
  const row = await eventRow(item);
  await inScope(() => unlinkMeetingEntry({ kind: "ev", id: row!.id }));
  await sync(connection.id);
  assert.equal((await eventRow(item))!.crmMeetingId, null);
  assert((await meetingsOf(wrong)).every((meeting) => meeting.status === "cancelled"));
});
await check("an event that could not be applied is tried again", async () => {
  const late = await newLead("Late");
  const item = put(rep, late, 8 * DAY);
  await sync(connection.id);
  const row = await eventRow(item);
  // As a crash between storing and booking leaves it.
  await db.delete(crmMeetings).where(eq(crmMeetings.calendarEventId, row!.id));
  await db.update(calendarEvents).set({ googleUpdatedAt: null, crmMeetingId: null }).where(eq(calendarEvents.id, row!.id));
  await sync(connection.id);
  assert.equal((await meetingsOf(late)).length, 1);
});

console.log("With others");
await check("one meeting on two teammates' calendars is one meeting", async () => {
  const both = await newLead("Both");
  const item = put(rep, both, 9 * DAY, { attendees: [{ address: both }, { address: colleague }] });
  microsoft.calendars.get(colleague)!.push({ ...item, id: `AAk/${crypto.randomUUID()}==` });
  const second = await connect(colleagueId, colleague);
  const summary = await runMeetingSync();
  assert.deepEqual([summary.connections, summary.synced, summary.failed], [2, 2, 0]);
  assert.equal((await meetingsOf(both)).length, 1);
  await inScope(() => disconnectMemberConnection(colleagueId, "outlook_calendar"));
  assert.equal((await connectionOf(colleagueId)).id, second.id);
});
await check("the calendar copy of a Cal.com booking is linked, not doubled", async () => {
  const booked = await newLead("Booked");
  const first = put(rep, booked, 10 * DAY);
  await sync(connection.id);
  const [made] = await meetingsOf(booked);
  // The same lead's meeting as Cal.com would hold it, and a fresh event for it.
  await db.update(crmMeetings).set({ provider: "calcom", providerBookingUid: `cal-${token}`, calendarEventId: null }).where(eq(crmMeetings.id, made!.id));
  await db.delete(calendarEvents).where(eq(calendarEvents.googleEventId, first.id));
  await sync(connection.id);
  const rows = await meetingsOf(booked);
  assert.deepEqual(rows.map((row) => [row.id, row.provider]), [[made!.id, "calcom"]]);
  assert.equal(rows[0]!.calendarEventId, (await eventRow(first))!.id);
});

await check("colleagues are colleagues, whatever address a person signs in to AgentSDR with", async () => {
  const work = `owner@firm-${token}.test`;
  const [mate, lead] = [`mate@firm-${token}.test`, await newLead("Client")];
  microsoft.calendars.set(work, []);
  const [team, client] = [put(work, mate, 2 * DAY), put(work, lead, 3 * DAY, { attendees: [{ address: mate }, { address: lead }] })];
  const ownerId = await newMember(`owner-${token}@gmail.com`);
  await sync((await connect(ownerId, work)).id);
  const row = await eventRow(team);
  assert.deepEqual([row!.externalEmails, row!.reviewState], [[], "none"]);
  assert.deepEqual((await eventRow(client))!.externalEmails, [lead]);
  await inScope(() => disconnectMemberConnection(ownerId, "outlook_calendar"));
});
await check("a Google calendar still books, moves and cancels, and shares a meeting with an Outlook one", async () => {
  const [google] = await db.insert(memberConnections).values({ organizationId: orgId, userId: colleagueId, provider: "google_calendar", accountEmail: colleague, credentials: "unused" }).returning();
  const read = (id: string, lead: string, startsIn: number, over: object = {}) => inScope(() => applyCalendarEvent(google!, parseGoogleEvent({
    id, iCalUID: id, status: "confirmed", summary: `Google ${lead}`, updated: new Date().toISOString(), organizer: { email: colleague },
    start: { dateTime: new Date(now + startsIn).toISOString() }, end: { dateTime: new Date(now + startsIn + HOUR / 2).toISOString() },
    attendees: [{ email: colleague, self: true, responseStatus: "accepted" }, { email: lead, responseStatus: "accepted" }], ...over,
  }, { internalDomains: new Set([domain]), ownEmail: colleague })!));
  const lead = await newLead("Googled");
  await read(`g-${token}`, lead, 4 * DAY);
  const [booked] = await meetingsOf(lead);
  assert.deepEqual([booked!.provider, booked!.status, booked!.startAt.getTime()], ["google_calendar", "booked", now + 4 * DAY]);
  const parsed = parseMeetingLogQuery(new URLSearchParams({ tab: "upcoming" }));
  assert(parsed.ok);
  const query = parsed.value;
  assert.deepEqual((await inScope(() => listMeetingLog(query))).entries.filter((entry) => entry.title === `Google ${lead}`).map((entry) => entry.source), ["google_calendar"]);
  await read(`g-${token}`, lead, 5 * DAY);
  assert.deepEqual((await meetingsOf(lead)).map((m) => [m.id, m.startAt.getTime()]), [[booked!.id, now + 5 * DAY]]);
  await read(`g-${token}`, lead, 5 * DAY, { status: "cancelled" });
  assert.equal((await meetingsOf(lead))[0]!.status, "cancelled");
  const shared = await newLead("Shared");
  const item = put(rep, shared, 13 * DAY, { attendees: [{ address: shared }, { address: colleague }] });
  await sync(connection.id);
  await read(item.iCalUId, shared, 13 * DAY);
  assert.equal((await meetingsOf(shared)).length, 1);
  await db.update(memberConnections).set({ status: "revoked" }).where(eq(memberConnections.id, google!.id));
});

console.log("Sign-in");
await check("each new refresh token replaces the last", async () => {
  const stored = async () => outlookCredentialsOf(await connectionOf(repId))!.refreshToken;
  const before = await stored();
  await sync(connection.id);
  assert.notEqual(await stored(), before);
  assert.equal(await stored(), microsoft.refresh.get(rep));
});
await check("an outage or the app's own trouble does not ask the person to sign in again", async () => {
  microsoft.signInDown = true;
  await sync(connection.id);
  microsoft.signInDown = false;
  assert.equal((await connectionOf(repId)).status, "active");
  microsoft.secret = "renewed";
  await sync(connection.id);
  microsoft.secret = "test-secret";
  const row = await connectionOf(repId);
  assert.equal(row.status, "active");
  assert.match(row.lastError ?? "", /secret has expired.*admin/);
});
await check("a revoked sign-in asks for a reconnect, and reconnecting keeps the meetings", async () => {
  const kept = microsoft.refresh.get(rep)!;
  microsoft.refresh.set(rep, "someone-revoked-it");
  assert.equal((await sync(connection.id)).ok, false);
  assert.equal((await connectionOf(repId)).status, "error");
  assert.notEqual(kept, microsoft.refresh.get(rep));
  const again = await connect(repId, rep);
  assert.deepEqual([again.id, again.status, again.connectedAt.getTime()], [connection.id, "active", connection.connectedAt.getTime()]);
  const live = (await db.select().from(crmMeetings).where(and(eq(crmMeetings.organizationId, orgId), eq(crmMeetings.status, "booked")))).length;
  assert.equal((await sync(connection.id)).ok, true);
  assert.equal((await db.select().from(crmMeetings).where(and(eq(crmMeetings.organizationId, orgId), eq(crmMeetings.status, "booked")))).length, live);
});
await check("disconnecting during a sync stays disconnected, and nothing more is stored", async () => {
  const item = put(rep, await newLead("During"), 11 * DAY);
  microsoft.onList = async () => { microsoft.onList = null; await inScope(() => disconnectMemberConnection(repId, "outlook_calendar")); };
  await sync(connection.id);
  const row = await connectionOf(repId);
  assert.deepEqual([row.status, outlookCredentialsOf(row)], ["revoked", null]);
  assert.equal(await eventRow(item), undefined);
});
await check("switching to another account cancels nothing of the first one", async () => {
  const other = `second@${domain}`;
  microsoft.calendars.set(other, []);
  const live = (await meetingsOf(ravi))[0]!.status;
  const switched = await connect(repId, other);
  assert.equal(switched.id, connection.id);
  const item = put(other, await newLead("Second"), 12 * DAY);
  await sync(connection.id);
  await sync(connection.id);
  assert.equal((await meetingsOf(ravi))[0]!.status, live);
  assert.equal((await eventRow(stranger))!.status, "confirmed");
  remove(other, item);
  await sync(connection.id);
  assert.equal((await eventRow(item))!.status, "cancelled", "the new account's own deletions still count");
});
await check("without the organization's Microsoft 365 app the calendar waits and says so", async () => {
  await inScope(() => disconnectPlatformIntegration("microsoft"));
  assert.equal((await sync(connection.id)).ok, false);
  const row = await connectionOf(repId);
  assert.equal(row.status, "active");
  assert.match(row.lastError ?? "", /admin connects it/);
});

console.log(`\n${passed} checks passed.`);
process.exit(0);
