/**
 * End-to-end check of the Today page's data: whose desk work is on, that each
 * lead is listed once, that the numbers agree with Action required, and what
 * counts as today.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/today.ts
 *
 * Runs the real library code against a disposable database with the live
 * schema; the AI is a fake. Refuses to run unless DATABASE_URL points at
 * localhost.
 */
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

const { db } = await import("@/lib/db");
const { members, organizations, users } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { mailboxes, outreachCampaigns, outreachLeads, suppressionList } = await import("@/lib/outreach/schema");
const { campaigns: linkedinCampaigns, leads: linkedinLeads } = await import("@/lib/linkedin/schema");
const { whatsappCampaignLeads, whatsappCampaigns } = await import("@/lib/whatsapp/schema");
const { callSessions } = await import("@/lib/calls/schema");
const { leadScores } = await import("@/lib/scoring/schema");
const { channelSettings } = await import("@/lib/channels/schema");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { generateFallbackDraft } = await import("@/lib/crm/drafts");
const { scheduleFollowUpOn } = await import("@/lib/crm/operations");
const { countCrmActionGroups } = await import("@/lib/crm/queries");
const { createRecordTask } = await import("@/lib/crm/tasks");
const { resolveDayBounds } = await import("@/lib/crm/taskView");
const { sendOrRequestApproval } = await import("@/lib/crm/approvalDecisions.server");
const { crmEvents, crmMeetings, crmPersonContactPolicies, crmRecords } = await import("@/lib/crm/schema");
const { inboxContacts, inboxMessages } = await import("@/lib/inbox/schema");
const { setPersonContacted } = await import("@/lib/leads/contacted.server");
const { getToday } = await import("@/lib/today/today.server");
type TodayScope = import("@/lib/today/rules").TodayScope;
type OrgRole = import("@/lib/auth/context").OrgContext["roles"][number];

const token = crypto.randomUUID().slice(0, 8);
const MAILBOX = `sales-${token}@e2e.test`;
const HOUR = 3_600_000;
const now = new Date();
const at = (hours: number) => new Date(now.getTime() + hours * HOUR);
/** A day that began six hours ago and is not UTC's, unless the clock happens to say so. */
const day = { dayStart: at(-6), dayEnd: at(18) };
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const [rep, colleague, boss] = await db.insert(users).values(["rep", "colleague", "boss"].map((name) => ({ name, email: `${name}-${token}@e2e.test`, emailVerified: true }))).returning();
const [org, other, fresh] = await db.insert(organizations).values([{ name: "Today E2E", slug: `today-${token}` }, { name: "Other E2E", slug: `today-other-${token}` }, { name: "Fresh E2E", slug: `today-fresh-${token}` }]).returning();
await db.insert(members).values([
  { organizationId: org!.id, userId: rep!.id, role: "member" },
  { organizationId: org!.id, userId: colleague!.id, role: "member" },
  { organizationId: org!.id, userId: boss!.id, role: "owner" },
  { organizationId: other!.id, userId: boss!.id, role: "owner" },
  { organizationId: fresh!.id, userId: boss!.id, role: "owner" },
]);

const roleOf = (user: typeof rep): OrgRole => (user!.id === boss!.id ? "owner" : "member");
const today = (user: typeof rep, scope: TodayScope = "mine") => getToday({ userId: user!.id, roles: [roleOf(user)] }, { scope, ...day, now: new Date() });
const names = async (user: typeof rep, scope?: TodayScope) => (await today(user, scope)).items.map((item) => item.name);
const drafting = async () => ({ text: JSON.stringify({ subject: "Re: Question", bodyText: "Hello, shall we talk on Tuesday?", bodyHtml: null, addressTo: null }), provider: "fake", model: "fake/writer", request: {}, response: {} });

/** A lead at rest: it wrote, we answered, nothing is planned and nothing is due. */
async function newLead(name: string, ownerUserId: string | null, over: Partial<typeof crmRecords.$inferInsert> = {}, organizationId = org!.id) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [lead] = await db.insert(people).values({ organizationId, email: `lead-${suffix}@lead.test`, fullName: name, source: "today-e2e" }).returning();
  const { record } = await ingestInboundReply({
    personId: lead!.id, channel: "email", accountRef: MAILBOX, providerThreadId: `thread-${suffix}`, idempotencyKey: `in-${crypto.randomUUID()}`,
    providerMessageId: `pm-${crypto.randomUUID()}`, subject: "Question", bodyText: "Can we talk?", sentAt: at(-2),
  });
  await db.update(crmRecords).set({ ownerUserId, workflowState: "idle", lastOutboundAt: at(-1), ...over }).where(eq(crmRecords.id, record.id));
  return { recordId: record.id, personId: lead!.id, email: lead!.email! };
}
const task = (recordId: string, dueAt: Date, title = "Call them", assigneeUserId?: string | null) => createRecordTask(recordId, { title, notes: null, dueAt, assigneeUserId });
const finish = async () => {
  await db.update(crmRecords).set({ workflowState: "closed", nextActionAt: null }).where(eq(crmRecords.organizationId, org!.id));
  await db.delete(inboxContacts).where(eq(inboxContacts.organizationId, org!.id));
};

await runInOrganization(org!.id, async () => {
  await ensureCrmDefaults();
  await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: MAILBOX, displayName: "Sales", status: "failed" });

  await check("nothing to do is an empty page, not an error", async () => {
    await newLead("Quiet", rep!.id);
    const empty = await today(rep, "all");
    assert.equal(empty.counts.total, 0);
    assert.deepEqual([empty.items, empty.schedule, empty.approvals.items], [[], [], []]);
  });

  await check("a lead is on its owner's desk; nobody's lead on the owners' and admins'; Everyone sees all", async () => {
    await newLead("Mine", rep!.id, { workflowState: "waiting", nextActionAt: at(-1) });
    await newLead("Nobodys", null, { workflowState: "waiting", nextActionAt: at(-1) });
    assert.deepEqual(await names(rep), ["Mine"]);
    assert.deepEqual(await names(boss), ["Nobodys"]);
    assert.deepEqual(await names(colleague), []);
    assert.equal((await names(colleague, "all")).length, 2);
  });
  await finish();

  await check("a due task is its assignee's, whoever owns the lead, and one lead with two tasks is one row", async () => {
    const { recordId } = await newLead("Asha", rep!.id);
    await task(recordId, at(-1), "Send prices", colleague!.id);
    await task(recordId, at(-2), "Call them", rep!.id);
    await task(recordId, at(-3), "Find the address", rep!.id);
    assert.equal((await today(colleague)).items[0]!.label, "Task: Send prices");
    const mine = await today(rep);
    assert.equal(mine.counts.total, 1);
    assert.equal(mine.items[0]!.label, "Task: Find the address");
    assert.deepEqual(mine.items[0]!.also, ["Task: Call them"]);
  });
  await finish();

  await check("a reply the AI failed on asks for an answer, above a plain follow-up", async () => {
    await newLead("Follow", rep!.id, { workflowState: "waiting", nextActionAt: at(-1) });
    await newLead("Wrote", rep!.id, { workflowState: "error", lastOutboundAt: null });
    const { items, counts } = await today(rep);
    assert.deepEqual(items.map((item) => [item.name, item.label]), [["Wrote", "Answer their reply"], ["Follow", "Follow up"]]);
    assert.deepEqual([counts.reply, counts.due, counts.other], [1, 1, 0]);
  });

  await check("Everyone's total is the Action required queue", async () => {
    const waitingDraft = await newLead("Drafted", colleague!.id);
    await generateFallbackDraft(waitingDraft.recordId, { complete: drafting });
    await task((await newLead("Tasked", null)).recordId, at(-1));
    const groups = await countCrmActionGroups();
    const everyone = await today(rep, "all");
    assert.equal(everyone.counts.total, Object.values(groups).reduce((sum, n) => sum + n, 0));
    assert.equal(everyone.counts.total, 4);
    assert.equal(everyone.counts.draft, 1);
    assert.equal(everyone.items.find((item) => item.name === "Drafted")!.label, "Review the drafted reply");
  });
  await finish();

  await check("an unanswered email joins the lead it is from; an unknown sender is listed for owners and admins", async () => {
    const lead = await newLead("Emailer", rep!.id);
    await task(lead.recordId, at(-1));
    const arrive = async (email: string, firstName: string) => {
      const [contact] = await db.insert(inboxContacts).values({ organizationId: org!.id, email, firstName }).returning();
      await db.insert(inboxMessages).values({ contactId: contact!.id, direction: "inbound", providerMessageKey: crypto.randomUUID(), subject: "Prices?", bodyText: "Can you send prices? It is urgent.", fromEmail: email, toEmail: MAILBOX, sentAt: new Date(), createdAt: new Date() });
    };
    await arrive(lead.email, "Emailer");
    await arrive(`stranger-${token}@x.test`, "Ravi");
    const mine = await today(rep);
    assert.equal(mine.items.length, 1);
    assert.deepEqual(mine.items[0]!.buckets.toSorted(), ["due", "reply"]);
    assert(mine.items[0]!.reasons.includes("Asks a question"));
    const [stranger] = (await today(boss)).items;
    assert.deepEqual([stranger!.name, stranger!.label, stranger!.href], ["Ravi", "Answer their email", "/outreach/inbox"]);
  });
  await finish();

  await check("a message waiting for approval is the reviewer's work, not its author's, who can follow it", async () => {
    await db.insert(channelSettings).values({ organizationId: org!.id, channel: "general", values: { approvalRequired: true } });
    const { recordId } = await newLead("Approve me", rep!.id);
    const draft = (await generateFallbackDraft(recordId, { complete: drafting }))!;
    assert.equal((await today(rep)).counts.draft, 1);
    await sendOrRequestApproval({ draftId: draft.id, revision: draft.revision, sender: { kind: "person", userId: rep!.id, name: "rep", canReview: false }, idempotencyKey: `e2e-${crypto.randomUUID()}`, requestId: crypto.randomUUID() });
    const author = await today(rep);
    assert.deepEqual([author.counts.total, author.approvals.canReview, author.approvals.total], [0, false, 1]);
    const reviewer = await today(boss);
    assert.deepEqual([reviewer.counts.approval, reviewer.items[0]!.label, reviewer.items[0]!.href, reviewer.approvals.total], [1, "Approve rep's message", "/crm/approvals", 1]);
    const bystander = await today(colleague, "all");
    assert.deepEqual([bystander.counts.total, bystander.approvals.total], [0, 0]);
  });
  await finish();

  await check("today's plan: what is still to come before the person's midnight, in order, without cancelled meetings", async () => {
    const lead = await newLead("Planned", rep!.id);
    const meeting = (startAt: Date, status: "booked" | "cancelled" = "booked") => db.insert(crmMeetings)
      .values({ organizationId: org!.id, crmRecordId: lead.recordId, personId: lead.personId, status, startAt, endAt: new Date(startAt.getTime() + HOUR), ...(status === "cancelled" ? { cancelledAt: now } : {}) });
    await meeting(at(3));
    await meeting(at(4), "cancelled");
    await meeting(at(19));
    await task(lead.recordId, at(2), "Later today");
    await task(lead.recordId, at(20), "Tomorrow");
    const { recordId } = await newLead("Parked", rep!.id);
    await scheduleFollowUpOn({ recordId, at: at(5), note: "After lunch" });
    const { schedule, counts } = await today(rep);
    assert.deepEqual(schedule.map((entry) => [entry.kind, entry.name]), [["task", "Planned"], ["meeting", "Planned"], ["follow_up", "Parked"]]);
    assert.equal(counts.total, 0);
    assert.equal((await today(colleague)).schedule.length, 0);
    assert.equal((await today(colleague, "all")).schedule.length, 3);
  });
  await finish();

  await check("the browser's day is used when it is one, UTC's when it is not", async () => {
    const noon = new Date("2026-12-27T19:00:00Z");
    const india = resolveDayBounds("2026-12-27T18:30:00.000Z", "2026-12-28T18:30:00.000Z", noon);
    assert.equal(india.dayStart.toISOString(), "2026-12-27T18:30:00.000Z");
    assert.equal(resolveDayBounds("2020-01-01T00:00:00Z", "2030-01-01T00:00:00Z", noon).dayStart.toISOString(), "2026-12-27T00:00:00.000Z");
  });

  await newLead("Still open", null, { workflowState: "waiting", nextActionAt: at(-1) });
});

// Events are append-only, so this check has an organization of its own.
await check("activity tells what ran by itself, never what a person did, and a broken mailbox is reported", async () => {
  await runInOrganization(fresh!.id, async () => {
    await ensureCrmDefaults();
    await db.insert(mailboxes).values({ organizationId: fresh!.id, emailAddress: `other-${MAILBOX}`, displayName: "Sales", status: "failed" });
    const { recordId, personId } = await newLead("Active", null, {}, fresh!.id);
    const [record] = await db.select().from(crmRecords).where(eq(crmRecords.id, recordId));
    const event = (eventType: string, actorType: "ai" | "system" | "authenticated_operator", hours: number) => db.insert(crmEvents)
      .values({ organizationId: fresh!.id, personId, crmRecordId: recordId, pipelineId: record!.pipelineId, eventType, actorType, createdAt: at(hours) });
    await event("message.sent", "authenticated_operator", -0.5);
    await event("message.sent", "system", -1);
    await event("workflow.state_changed", "system", -1);
    await event("classification.failed", "ai", -30);
    await event("draft.generated", "ai", -24 * 9);
    const { activity, accounts } = await today(boss);
    assert.deepEqual(activity.counts, [{ text: "replies received", count: 1, failed: false }, { text: "messages sent", count: 1, failed: false }]);
    assert.deepEqual(activity.recent.map((line) => line.text), ["Received a reply", "Sent a message", "Could not sort a reply"]);
    assert.deepEqual(accounts, { mailboxes: 1, linkedin: 0, whatsapp: 0 });
  });
});

await check("new leads: only people nobody contacted, best score first, unscored last", async () => {
  const [newOrg] = await db.insert(organizations).values([{ name: "New leads E2E", slug: `today-new-${token}` }]).returning();
  await runInOrganization(newOrg!.id, async () => {
    await ensureCrmDefaults();
    const organizationId = newOrg!.id;
    const person = async (fullName: string, score: number | null, over: Partial<typeof people.$inferInsert> = {}, excluded = false) => {
      const [row] = await db.insert(people).values({ organizationId, email: `${crypto.randomUUID()}@lead.test`, fullName, source: "today-e2e", ...over }).returning();
      if (score !== null) await db.insert(leadScores).values({
        organizationId, personId: row!.id, fit: score, intent: 0, score, tier: excluded ? "X" : "B", excluded, modelVersion: "e2e",
        reasons: [{ kind: "fit_unknown", label: "No data", points: 13 }, { kind: "fit", label: "Right role", points: 25 }, { kind: "fit", label: "Right industry", points: 50 }],
      });
      return row!;
    };
    await person("Second", 40);
    await person("Unscored", null, { email: null, phone: "+919800000001" });
    await person("Best", 80);
    const wanted = ["Best", "Second", "Unscored"];

    // Each of these has the top score and is left out for one reason of its own.
    await person("Unreachable", 99, { email: null });
    await person("Excluded", 99, {}, true);
    await newLead("Replied", null, {}, organizationId);
    const [stop, unsubscribed, emailed, whatsapp, linkedin, called, met] = await Promise.all(["Stop", "Unsubscribed", "Emailed", "WhatsApp", "LinkedIn", "Called", "Met"].map((name) => person(name, 99)));
    await db.insert(crmPersonContactPolicies).values({ personId: stop!.id, doNotContact: true, source: "human", setAt: now });
    await db.insert(suppressionList).values({ organizationId, email: unsubscribed!.email!.toUpperCase(), reason: "unsubscribed" });
    const [campaign] = await db.insert(outreachCampaigns).values({ organizationId, name: "Draft" }).returning();
    await db.insert(outreachLeads).values({ campaignId: campaign!.id, personId: emailed!.id });
    const [waCampaign] = await db.insert(whatsappCampaigns).values({ organizationId, name: "WA" }).returning();
    await db.insert(whatsappCampaignLeads).values({ campaignId: waCampaign!.id, personId: whatsapp!.id, phone: "+919800000002" });
    const [liCampaign] = await db.insert(linkedinCampaigns).values({ organizationId, name: "LI", updatedAt: now }).returning();
    await db.insert(linkedinLeads).values({ organizationId, campaignId: liCampaign!.id, personId: linkedin!.id, sourceLinkedinIdentifier: "li", updatedAt: now });
    const call = (personId: string, status: "failed" | "no_recording") => db.insert(callSessions).values({ organizationId, personId, phone: "+919800000003", status, uploadTokenHash: crypto.randomUUID(), tokenExpiresAt: now });
    await call(called!.id, "no_recording");
    await db.insert(inboxContacts).values({ organizationId, email: met!.email! });

    const fresh = (await today(boss)).newLeads;
    assert.deepEqual(fresh.items.map((lead) => lead.name), wanted);
    assert.equal(fresh.total, wanted.length);
    assert.deepEqual(fresh.items[0]!.why, ["Right industry", "Right role"]);
    assert.deepEqual(fresh.items[0]!.score, { tier: "B", score: 80 });

    // A call that never went out is not contact.
    await call(fresh.items[0]!.id, "failed");
    assert.equal((await today(rep, "all")).newLeads.total, wanted.length);
  });
});

await check("a new lead marked as contacted leaves the list for everyone, and comes back when undone", async () => {
  const [newOrg] = await db.insert(organizations).values([{ name: "Contacted E2E", slug: `today-contacted-${token}` }]).returning();
  const [person] = await db.insert(people).values({ organizationId: newOrg!.id, email: `${crypto.randomUUID()}@lead.test`, fullName: "Called by phone", source: "today-e2e" }).returning();
  const lists = async (user: typeof rep) => {
    const { items, contacted } = (await today(user)).newLeads;
    return { fresh: items.map((lead) => lead.name), contacted: contacted.map((lead) => [lead.name, lead.by]) };
  };
  await runInOrganization(newOrg!.id, async () => {
    await ensureCrmDefaults();
    assert.equal(await setPersonContacted(person!.id, true, rep!.id), true);
    // A colleague marking the same person again does not take the mark over.
    assert.equal(await setPersonContacted(person!.id, true, boss!.id), true);
    assert.deepEqual(await lists(boss), { fresh: [], contacted: [["Called by phone", "rep"]] });
  });
  await runInOrganization(other!.id, async () => {
    assert.equal(await setPersonContacted(person!.id, false, boss!.id), false);
    assert.equal(await setPersonContacted(crypto.randomUUID(), true, boss!.id), false);
    assert.deepEqual((await today(boss)).newLeads.contacted, []);
  });
  await runInOrganization(newOrg!.id, async () => {
    assert.deepEqual((await lists(boss)).contacted, [["Called by phone", "rep"]]);
    assert.equal(await setPersonContacted(person!.id, false, boss!.id), true);
    assert.deepEqual(await lists(rep), { fresh: ["Called by phone"], contacted: [] });
  });
});

await check("another organization sees none of it", async () => {
  await runInOrganization(other!.id, async () => {
    await ensureCrmDefaults();
    const theirs = await today(boss, "all");
    assert.equal(theirs.counts.total + theirs.schedule.length + theirs.approvals.total + theirs.activity.recent.length + theirs.accounts.mailboxes + theirs.newLeads.total, 0);
  });
});

assert.equal((await db.select().from(crmRecords).where(and(eq(crmRecords.organizationId, org!.id), eq(crmRecords.workflowState, "waiting")))).length, 1);
console.log(`\n${passed} checks passed`);
process.exit(0);
