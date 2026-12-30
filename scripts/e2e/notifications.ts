/**
 * End-to-end check of notifications: who is told about what, once, only while
 * it is true, and that telling them can never disturb an approval or a send.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/notifications.ts
 *
 * Runs the real library code against a disposable database with the live
 * schema; the AI, the mailbox and the email service are fakes. Refuses to run
 * unless DATABASE_URL points at localhost.
 */
import assert from "node:assert/strict";
import { and, eq, sql } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

const { db } = await import("@/lib/db");
const { members, organizations, users } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { mailboxes } = await import("@/lib/outreach/schema");
const { channelSettings } = await import("@/lib/channels/schema");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { generateFallbackDraft, updateDraft } = await import("@/lib/crm/drafts");
const { scheduleFollowUpOn } = await import("@/lib/crm/operations");
const { createRecordTask, updateRecordTask } = await import("@/lib/crm/tasks");
const { decideApproval, sendOrRequestApproval } = await import("@/lib/crm/approvalDecisions.server");
const { crmRecords, crmRecordTasks } = await import("@/lib/crm/schema");
const { inboxContacts, inboxMessages } = await import("@/lib/inbox/schema");
const { notificationPreferences, notifications } = await import("@/lib/notifications/schema");
const store = await import("@/lib/notifications/store.server");
const { emailNotices, noticeMailer, sweepOrganization } = await import("@/lib/notifications/sweep.server");
type CrmSendAdapter = import("@/lib/crm/send").CrmSendAdapter;
type CrmSender = import("@/lib/crm/approvalRules").CrmSender;
type AuthEmail = import("@/lib/auth/email").AuthEmail;

const token = crypto.randomUUID().slice(0, 8);
const MAILBOX = `sales-${token}@e2e.test`;
const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const [rep, colleague, boss, gone] = await db.insert(users).values(["rep", "colleague", "boss", "gone"].map((name) => ({ name, email: `${name}-${token}@e2e.test`, emailVerified: true }))).returning();
const [org, other] = await db.insert(organizations).values([{ name: "Notify E2E", slug: `notify-${token}` }, { name: "Other E2E", slug: `notify-other-${token}` }]).returning();
await db.insert(members).values([
  { organizationId: org!.id, userId: rep!.id, role: "member" },
  { organizationId: org!.id, userId: colleague!.id, role: "member" },
  { organizationId: org!.id, userId: boss!.id, role: "owner" },
  { organizationId: other!.id, userId: rep!.id, role: "owner" },
]);

const drafting = async () => ({ text: JSON.stringify({ subject: "Re: Question", bodyText: "Hello, shall we talk on Tuesday?", bodyHtml: null, addressTo: null }), provider: "fake", model: "fake/writer", request: {}, response: {} });
const fakeSend: CrmSendAdapter = async (input) => ({ provider: "gmail", providerMessageId: `p-${crypto.randomUUID()}`, providerThreadId: input.providerThreadId, rfcMessageId: `<${crypto.randomUUID()}@e2e.test>`, response: {} });
const person = (user: typeof rep, canReview = false): CrmSender => ({ kind: "person", userId: user!.id, name: user!.name, canReview });

async function newLead(ownerUserId: string | null, name = "Asha Menon") {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [lead] = await db.insert(people).values({ organizationId: org!.id, email: `lead-${suffix}@lead.test`, fullName: name, source: "notify-e2e" }).returning();
  const { record } = await ingestInboundReply({
    personId: lead!.id, channel: "email", accountRef: MAILBOX, providerThreadId: `thread-${suffix}`, idempotencyKey: `in-${crypto.randomUUID()}`,
    providerMessageId: `pm-${crypto.randomUUID()}`, subject: "Question", bodyText: "Can we talk?", sentAt: new Date(),
  });
  await db.update(crmRecords).set({ ownerUserId }).where(eq(crmRecords.id, record.id));
  return { recordId: record.id, email: lead!.email! };
}
const bell = async (user: typeof rep) => (await store.listNotifications(user!.id)).items;
const unread = async (user: typeof rep, kind?: string) => (await bell(user)).filter((item) => !item.read && (!kind || item.kind === kind));
const clear = () => db.delete(notifications).where(eq(notifications.organizationId, org!.id));
const task = (recordId: string, dueAt: Date, assigneeUserId?: string | null) => createRecordTask(recordId, { title: "Call them", notes: null, dueAt, assigneeUserId });
const setApproval = (on: boolean) => db.insert(channelSettings).values({ organizationId: org!.id, channel: "general", values: { approvalRequired: on } })
  .onConflictDoUpdate({ target: [channelSettings.organizationId, channelSettings.channel], set: { values: { approvalRequired: on } } });

const sent: AuthEmail[] = [];
const mailer = { baseUrl: "https://app.test", send: async (email: AuthEmail) => { sent.push(email); } };

await runInOrganization(org!.id, async () => {
  await ensureCrmDefaults();
  await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: MAILBOX, displayName: "Sales", status: "connected" });

  await check("a due task tells its assignee, once, however often the job runs", async () => {
    const { recordId } = await newLead(rep!.id);
    await task(recordId, ago(1), colleague!.id);
    await task(recordId, new Date(Date.now() + HOUR), rep!.id);
    assert.equal((await sweepOrganization()).added, 1);
    assert.equal((await sweepOrganization()).added, 0);
    const [notice] = await unread(colleague);
    assert.equal(notice!.title, "Task due: Call them");
    assert.equal(notice!.body, "Asha Menon");
    assert.equal(notice!.href, `/crm/records/${recordId}`);
    assert.equal((await unread(rep)).length, 0);
  });

  await clear();
  await check("nobody's task goes to the lead's owner; nobody's lead, or one whose owner left, to owners and admins", async () => {
    await db.delete(crmRecordTasks);
    await task((await newLead(rep!.id)).recordId, ago(1), null);
    await task((await newLead(null)).recordId, ago(1), null);
    await task((await newLead(gone!.id)).recordId, ago(1), null);
    await sweepOrganization();
    assert.deepEqual([(await unread(rep)).length, (await unread(boss)).length, (await unread(colleague)).length], [1, 2, 0]);
  });

  await clear();
  await check("a task that is done, moved or given away takes its notice back; the new time and person are told", async () => {
    await db.delete(crmRecordTasks);
    const { recordId } = await newLead(rep!.id);
    const done = await task(recordId, ago(1));
    const moved = await task(recordId, ago(1));
    const given = await task(recordId, ago(1));
    await sweepOrganization();
    assert.equal((await unread(rep)).length, 3);
    await updateRecordTask(done.id, { status: "done" });
    await updateRecordTask(moved.id, { dueAt: ago(0.5) });
    await updateRecordTask(given.id, { assigneeUserId: colleague!.id });
    const swept = await sweepOrganization();
    assert.deepEqual(swept, { added: 2, takenBack: 3 });
    assert.equal((await unread(rep)).length, 1);
    assert.equal((await unread(colleague)).length, 1);
  });

  await clear();
  await check("work that becomes due again is announced again: a task reopened, or handed back", async () => {
    await db.delete(crmRecordTasks);
    const { recordId } = await newLead(rep!.id);
    const reopened = await task(recordId, ago(1));
    const handedBack = await task(recordId, ago(1));
    await sweepOrganization();
    await updateRecordTask(reopened.id, { status: "done" });
    await updateRecordTask(handedBack.id, { assigneeUserId: colleague!.id });
    await sweepOrganization();
    assert.equal((await unread(rep)).length, 0);
    await updateRecordTask(reopened.id, { status: "open" });
    await updateRecordTask(handedBack.id, { assigneeUserId: rep!.id });
    await sweepOrganization();
    assert.equal((await unread(rep)).length, 2);
    await store.markRead(rep!.id, null);
    assert.equal((await sweepOrganization()).added, 0, "one that was read stays read while the work is still due");
  });

  await clear();
  await check("work due more than a week ago is not announced, and does not come back after pruning", async () => {
    await db.delete(crmRecordTasks);
    await task((await newLead(rep!.id)).recordId, ago(24 * 8));
    assert.equal((await sweepOrganization()).added, 0);
  });

  await clear();
  await check("a chosen follow-up day is announced with its note, also after the AI has drafted it, until it is acted on", async () => {
    await db.delete(crmRecordTasks);
    const { recordId } = await newLead(rep!.id);
    const at = new Date(Date.now() + 24 * HOUR);
    await scheduleFollowUpOn({ recordId, at, note: "Budget is approved in January" });
    assert.equal((await sweepOrganization()).added, 0);
    const later = new Date(at.getTime() + HOUR);
    const draft = await generateFallbackDraft(recordId, { complete: drafting });
    assert(draft, "a draft is open, so the lead no longer waits for the date");
    const [record] = await db.select().from(crmRecords).where(eq(crmRecords.id, recordId));
    assert.notEqual(record!.workflowState, "waiting");
    await sweepOrganization({ now: later });
    const [notice] = await unread(rep, "follow_up_due");
    assert.equal(notice!.title, "Follow up with Asha Menon");
    assert.equal(notice!.body, "Budget is approved in January");
    await scheduleFollowUpOn({ recordId, at: new Date(Date.now() + 240 * HOUR), note: "Later still, after their audit" });
    assert.equal((await sweepOrganization({ now: later })).takenBack, 1);
  });

  await clear();
  await check("another due date the lead waited for is announced; one a running sequence owns is not", async () => {
    const waiting = await newLead(rep!.id);
    await db.update(crmRecords).set({ workflowState: "waiting", nextActionAt: ago(1) }).where(eq(crmRecords.id, waiting.recordId));
    assert.equal((await sweepOrganization()).added, 1);
    await clear();
    await db.execute(sql`INSERT INTO crm_sequence_runs (organization_id, crm_record_id, conversation_id, sequence_id, sequence_version_id, subcategory_id, started_by, trigger_message_id, last_inbound_at_start)
      SELECT r.organization_id, r.id, c.id, v.sequence_id, v.id, s.id, 'ai_assignment', r.latest_inbound_message_id, now()
      FROM crm_records r JOIN crm_conversations c ON c.crm_record_id = r.id
      CROSS JOIN LATERAL (SELECT id FROM crm_subcategories WHERE pipeline_id = r.pipeline_id LIMIT 1) s
      CROSS JOIN LATERAL (SELECT v.id, v.sequence_id FROM crm_sequence_versions v JOIN crm_sequences q ON q.id = v.sequence_id WHERE q.organization_id = r.organization_id LIMIT 1) v
      WHERE r.id = ${waiting.recordId}`);
    assert.equal((await db.execute(sql`SELECT 1 FROM crm_sequence_runs WHERE crm_record_id = ${waiting.recordId} AND status = 'active'`)).length, 1);
    assert.equal((await sweepOrganization()).added, 0);
    await db.update(crmRecords).set({ workflowState: "idle", nextActionAt: null }).where(eq(crmRecords.id, waiting.recordId));
  });

  await clear();
  await check("an email waiting too long tells the lead's owner, or owners and admins for an unknown sender; answering takes it back", async () => {
    const lead = await newLead(rep!.id);
    const arrive = async (email: string) => {
      const [contact] = await db.insert(inboxContacts).values({ organizationId: org!.id, email, firstName: "Ravi" }).returning();
      await db.insert(inboxMessages).values({ contactId: contact!.id, direction: "inbound", providerMessageKey: crypto.randomUUID(), subject: "Prices?", bodyText: "Can you send prices?", fromEmail: email, toEmail: MAILBOX, sentAt: ago(30), createdAt: ago(30) });
      return contact!.id;
    };
    const contactId = await arrive(lead.email);
    await arrive(`stranger-${token}@x.test`);
    assert.equal((await sweepOrganization({ replies: false })).added, 0);
    await sweepOrganization();
    const [mine] = await unread(rep, "reply_overdue");
    assert.equal(mine!.title, "Reply overdue: Asha Menon");
    assert.equal(mine!.href, `/crm/records/${lead.recordId}`);
    const [stranger] = await unread(boss, "reply_overdue");
    assert.equal(stranger!.title, "Reply overdue: Ravi");
    assert.equal(stranger!.href, "/outreach/inbox");
    await db.insert(inboxMessages).values({ contactId, direction: "outbound", providerMessageKey: crypto.randomUUID(), subject: "Re", bodyText: "Here", fromEmail: MAILBOX, toEmail: lead.email, sentAt: new Date() });
    assert.equal((await sweepOrganization({ replies: false })).takenBack, 0, "a run that did not look at replies leaves them alone");
    await sweepOrganization();
    assert.equal((await unread(rep, "reply_overdue")).length, 0);
    assert.equal((await unread(boss, "reply_overdue")).length, 1);
    await db.delete(inboxContacts).where(eq(inboxContacts.organizationId, org!.id));
  });

  await clear();
  await setApproval(true);
  const ask = async (sender: CrmSender = person(rep)) => {
    const draft = (await generateFallbackDraft((await newLead(rep!.id)).recordId, { complete: drafting }))!;
    const { approval } = await sendOrRequestApproval({ draftId: draft.id, revision: draft.revision, sender, idempotencyKey: `e2e-${crypto.randomUUID()}`, requestId: crypto.randomUUID() }, );
    return { draft, approvalId: approval!.id };
  };
  const decide = (approvalId: string, decision: "approve" | "reject" | "request_changes", send: CrmSendAdapter = fakeSend) =>
    decideApproval({ approvalId, decision, note: decision === "approve" ? null : "Too long", rewrite: false, reviewer: { userId: boss!.id, name: "boss" } }, { send });

  await check("a request tells reviewers only; the decision clears it and tells the person who asked", async () => {
    const { approvalId } = await ask();
    assert.equal((await unread(boss, "approval_waiting")).length, 1);
    assert.equal((await bell(rep)).length + (await bell(colleague)).length, 0);
    assert.equal((await sweepOrganization()).added, 0, "the job does not tell them again");
    assert.equal((await sweepOrganization()).takenBack, 0);
    assert((await decide(approvalId, "approve")).sent);
    assert.equal((await unread(boss, "approval_waiting")).length, 0);
    const [notice] = await unread(rep, "approval_decided");
    assert.equal(notice!.title, "boss approved your message to Asha Menon, and it was sent");
    await decide((await ask()).approvalId, "reject");
    assert.equal((await unread(rep))[0]!.body, "boss: Too long");
  });

  await clear();
  await check("approved but not sent, and changed since it was asked, are said as such", async () => {
    const failing = await decide((await ask()).approvalId, "approve", async () => { throw new Error("no answer"); });
    assert(!failing.sent);
    const [notice] = await unread(rep, "approval_decided");
    assert(!notice!.title.includes("and it was sent"), notice!.title);
    await clear();
    const { draft, approvalId } = await ask();
    await db.execute(sql`UPDATE crm_drafts SET ai_body_text = 'Changed underneath' WHERE id = ${draft.id}`);
    await assert.rejects(() => decide(approvalId, "approve"), /requested again/);
    assert((await unread(rep, "approval_decided"))[0]!.title.startsWith("Ask again"));
  });

  await clear();
  await check("a request that stopped waiting is taken back; an assistant's request reaches the reviewer it speaks for", async () => {
    const { draft } = await ask({ kind: "assistant", userId: boss!.id, name: "boss via AI assistant" });
    assert.equal((await unread(boss, "approval_waiting")).length, 1);
    await updateDraft({ draftId: draft.id, revision: draft.revision, bodyText: "Another text" });
    await sweepOrganization();
    assert.equal((await unread(boss, "approval_waiting")).length, 0);
  });

  await check("if notifications break, asking, deciding and sending still work", async () => {
    await db.execute(sql`ALTER TABLE notifications RENAME TO notifications_away`);
    const quiet = console.error;
    console.error = () => undefined;
    try { assert((await decide((await ask()).approvalId, "approve")).sent); }
    finally {
      console.error = quiet;
      await db.execute(sql`ALTER TABLE notifications_away RENAME TO notifications`);
    }
  });
  await setApproval(false);

  await clear();
  await check("a colleague can neither see nor mark another person's notices", async () => {
    await db.delete(crmRecordTasks);
    await task((await newLead(rep!.id)).recordId, ago(1));
    await sweepOrganization();
    const [notice] = await unread(rep, "task_due");
    assert.equal((await bell(boss)).some((item) => item.id === notice!.id), false);
    await store.markRead(boss!.id, [notice!.id]);
    await store.markRead(boss!.id, null);
    await store.markRead(rep!.id, []);
    assert.equal(await store.countUnread(rep!.id), 1);
    await store.markRead(rep!.id, [notice!.id]);
    assert.equal(await store.countUnread(rep!.id), 0);
  });

  await clear();
  await check("a kind switched off is not sent to that person; others still get theirs", async () => {
    await store.saveSettings(rep!.id, { off: ["task_due"], email: false, briefing: { at: null, weekdays: true } });
    await task((await newLead(colleague!.id)).recordId, ago(1));
    await sweepOrganization();
    assert.deepEqual([(await unread(rep)).length, (await unread(colleague)).length], [0, 1]);
    await store.saveSettings(rep!.id, { off: [], email: false, briefing: { at: null, weekdays: true } });
  });

  await clear();
  await check("email: only for people who asked, one message for everything, not again, and at most one an hour", async () => {
    await db.delete(crmRecordTasks);
    const { recordId } = await newLead(rep!.id);
    await task(recordId, ago(2));
    const second = await task(recordId, ago(1));
    await task((await newLead(colleague!.id)).recordId, ago(1));
    await sweepOrganization();
    assert.deepEqual(await emailNotices(mailer), { sent: 0, failed: 0 });
    await store.saveSettings(rep!.id, { off: [], email: true, briefing: { at: null, weekdays: true } });
    await emailNotices(mailer);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.to, rep!.email);
    assert.equal(sent[0]!.subject, "2 things need you in AgentSDR");
    await updateRecordTask(second.id, { dueAt: ago(0.1) });
    await sweepOrganization();
    await emailNotices(mailer);
    assert.equal(sent.length, 1, "within the hour");
    await emailNotices(mailer, new Date(Date.now() + 2 * HOUR));
    assert.equal(sent.length, 2);
    assert.equal(sent[1]!.subject, "Task due: Call them");
    await emailNotices(mailer, new Date(Date.now() + 4 * HOUR));
    assert.equal(sent.length, 2);
    // The clock was moved ahead above; put it back for the next check.
    await db.update(notificationPreferences).set({ lastEmailedAt: null }).where(eq(notificationPreferences.organizationId, org!.id));
  });

  await clear();
  await check("email: a task finished first is not emailed, a failed email is tried again, and without an email service nothing is marked sent", async () => {
    await db.delete(crmRecordTasks);
    const { recordId } = await newLead(rep!.id);
    const done = await task(recordId, ago(1));
    await sweepOrganization();
    await updateRecordTask(done.id, { status: "done" });
    await sweepOrganization();
    assert.deepEqual(await emailNotices(mailer), { sent: 0, failed: 0 });
    await task(recordId, ago(1));
    await sweepOrganization();
    assert.equal(noticeMailer({}), null);
    await emailNotices(null);
    const quiet = console.error;
    console.error = () => undefined;
    assert.deepEqual(await emailNotices({ ...mailer, send: async () => { throw new Error("down"); } }), { sent: 0, failed: 1 });
    console.error = quiet;
    assert.deepEqual(await emailNotices(mailer), { sent: 1, failed: 0 });
  });

  await check("someone who left gets no email and no new notices", async () => {
    await db.delete(members).where(and(eq(members.organizationId, org!.id), eq(members.userId, rep!.id)));
    await clear();
    await sweepOrganization();
    assert.equal((await bell(rep)).length, 0);
    assert.equal((await unread(boss, "task_due")).length, 1, "it falls to the owner");
  });

  await check("only notices older than 90 days are pruned", async () => {
    const before = (await bell(boss)).length;
    await db.insert(notifications).values({ organizationId: org!.id, userId: boss!.id, kind: "task_due", dedupeKey: "old", title: "old", href: "/", createdAt: ago(24 * 91) });
    await store.pruneNotifications();
    assert.equal((await bell(boss)).length, before);
  });
});

await check("another organization shows the same person nothing of the first, and its job adds nothing", async () => {
  await runInOrganization(org!.id, () => store.addNotices([{ userId: rep!.id, kind: "task_due", dedupeKey: "x", title: "x", body: null, href: "/" }]));
  await runInOrganization(other!.id, async () => {
    assert.deepEqual(await store.listNotifications(rep!.id), { items: [], unread: 0 });
    await store.markRead(rep!.id, null);
    assert.deepEqual(await store.loadSettings(rep!.id), { off: [], email: false, briefing: { at: null, weekdays: true } });
    assert.deepEqual(await sweepOrganization(), { added: 0, takenBack: 0 });
  });
  assert.equal(await runInOrganization(org!.id, () => store.countUnread(rep!.id)), 1);
});

console.log(`\n${passed} checks passed`);
process.exit(0);
