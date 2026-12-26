/**
 * End-to-end check of saved templates and of learning from sent messages:
 * whose words teach whom, that customer details never travel to another
 * customer's prompt, and that learning can never disturb a send.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/writing-learning.ts
 *
 * Runs the real library code against a disposable database with the live
 * schema. The AI and the mailbox are fakes: this proves the wiring, not how
 * well a model learns. Refuses to run unless DATABASE_URL points at localhost.
 */
import assert from "node:assert/strict";
import { eq, sql } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

const { db } = await import("@/lib/db");
const { members, organizations, users } = await import("@/lib/auth/schema");
const { companies, people } = await import("@/lib/leads/schema");
const { mailboxes } = await import("@/lib/outreach/schema");
const { channelSettings } = await import("@/lib/channels/schema");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { discardDraft, generateFallbackDraft, regenerateDraft, updateDraft } = await import("@/lib/crm/drafts");
const { createManualDraft } = await import("@/lib/crm/operations");
const { reconcileDeliveryUncertain, sendDraft } = await import("@/lib/crm/send");
const { decideApproval, sendOrRequestApproval } = await import("@/lib/crm/approvalDecisions.server");
const { crmDrafts, crmRecords, crmSendAttempts } = await import("@/lib/crm/schema");
const { writingLearnedMessages } = await import("@/lib/writing/schema");
const { loadWritingProfile, saveWritingProfile } = await import("@/lib/writing/profile.server");
const { forgetLearned, getLearned, loadLearnedMessages, setLearning } = await import("@/lib/writing/learning.server");
const { createTemplate, deleteTemplate, listTemplates, templateValues, updateTemplate } = await import("@/lib/writing/templates.server");
const { parseRewriteInput, rewriteText } = await import("@/lib/writing/rewrite.server");
const { EMPTY_WRITING_PROFILE } = await import("@/lib/writing/style");
type CrmSendAdapter = import("@/lib/crm/send").CrmSendAdapter;
type CrmSender = import("@/lib/crm/approvalRules").CrmSender;
type DraftCompletionInput = import("@/lib/crm/ai/draft").DraftCompletionInput;
type CrmDraftMeetingAction = import("@/lib/crm/calendar").CrmDraftMeetingAction;
type OrgContext = import("@/lib/auth/context").OrgContext;

const token = crypto.randomUUID().slice(0, 8);
const MAILBOX = `sales-${token}@e2e.test`;
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const AI_TEXT = "Hi Asha,\n\nI hope this email finds you well. We would be delighted to arrange a call with Delmos Aviation at your convenience. It costs 9,400 rupees.";
const EDITED = "Hi Asha,\n\nShall we talk on Tuesday? Delmos gets the customs example, and it costs 9,400 rupees. Details: https://secret.test/asha";
let told = "";
let aiText = AI_TEXT;
const drafting = async (input: DraftCompletionInput) => {
  told = input.systemPrompt;
  return { text: JSON.stringify({ subject: "Re: Question", bodyText: aiText, bodyHtml: null, addressTo: null }), provider: "fake", model: "fake/writer", request: {}, response: {} };
};
let sends = 0;
let lastBody = "";
const fakeSend: CrmSendAdapter = async (input) => {
  sends += 1;
  lastBody = input.bodyText;
  return { provider: "gmail", providerMessageId: `p-${crypto.randomUUID()}`, providerThreadId: input.providerThreadId, rfcMessageId: `<${crypto.randomUUID()}@e2e.test>`, response: {} };
};

const [asker, colleague, boss] = await db.insert(users).values(["rep", "colleague", "boss"].map((name) => ({ name, email: `${name}-${token}@e2e.test`, emailVerified: true }))).returning();
const [org, other] = await db.insert(organizations).values([{ name: "Learning E2E", slug: `learning-${token}` }, { name: "Other E2E", slug: `learning-other-${token}` }]).returning();
await db.insert(members).values([
  ...[asker, colleague, boss].map((user) => ({ organizationId: org!.id, userId: user!.id })),
  { organizationId: other!.id, userId: asker!.id },
]);
const person = (user: typeof asker, canReview = false): CrmSender => ({ kind: "person", userId: user!.id, name: user!.name, canReview });
const caller = (user: typeof asker, roles: OrgContext["roles"] = ["member"]) => ({ userId: user!.id, roles });

async function newLead(ownerUserId: string | null, name = "Asha Menon", company: string | null = "Delmos Aviation Pvt. Ltd") {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [firm] = company ? await db.insert(companies).values({ organizationId: org!.id, name: company, domain: `${suffix}.test`, source: "learning-e2e" }).returning() : [];
  const [lead] = await db.insert(people).values({
    organizationId: org!.id, email: `lead-${suffix}@lead.test`, fullName: name, firstName: name.split(" ")[0]!, lastName: name.split(" ")[1] ?? null, companyId: firm?.id ?? null, source: "learning-e2e",
  }).returning();
  const { record, conversation } = await ingestInboundReply({
    personId: lead!.id, channel: "email", accountRef: MAILBOX, providerThreadId: `thread-${suffix}`,
    idempotencyKey: `in-${crypto.randomUUID()}`, providerMessageId: `pm-${crypto.randomUUID()}`,
    subject: "Question", bodyText: "Can we talk about customs software?", sentAt: new Date(),
  });
  await db.update(crmRecords).set({ ownerUserId }).where(eq(crmRecords.id, record.id));
  return { recordId: record.id, conversationId: conversation.id };
}
const aiDraft = async (ownerUserId: string | null) => (await generateFallbackDraft((await newLead(ownerUserId)).recordId, { complete: drafting }))!;
const input = (draft: { id: string; revision: number }, sender: CrmSender) => ({ draftId: draft.id, revision: draft.revision, sender, idempotencyKey: `e2e-${crypto.randomUUID()}`, requestId: crypto.randomUUID() });
const learned = async (draftId: string) => (await db.select().from(writingLearnedMessages).where(eq(writingLearnedMessages.draftId, draftId)))[0] ?? null;
const total = async () => (await db.select().from(writingLearnedMessages).where(eq(writingLearnedMessages.organizationId, org!.id))).length;
const clear = () => db.delete(writingLearnedMessages).where(eq(writingLearnedMessages.organizationId, org!.id));
const setApproval = (on: boolean) => db.insert(channelSettings).values({ organizationId: org!.id, channel: "general", values: { approvalRequired: on } })
  .onConflictDoUpdate({ target: [channelSettings.organizationId, channelSettings.channel], set: { values: { approvalRequired: on } } });
/** Edit as `user`, then send as them. */
async function editAndSend(user: typeof asker, ownerUserId: string | null, bodyText = EDITED) {
  const draft = await aiDraft(ownerUserId);
  const edited = await updateDraft({ draftId: draft.id, revision: draft.revision, bodyText, editedByUserId: user!.id });
  await sendDraft(input(edited, person(user)), { send: fakeSend });
  return draft.id;
}

let sharedId = "";
let recordOfOrg = "";
await runInOrganization(org!.id, async () => {
  await ensureCrmDefaults();
  await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: MAILBOX, displayName: "Sales", status: "connected" });

  let plain = "";
  await check("nothing learned: the prompt has no learning section", async () => {
    await aiDraft(asker!.id);
    plain = told;
    assert(!plain.includes("learned_messages"));
  });

  await check("an edited draft that is sent teaches the person who edited it, without the customer's details", async () => {
    const id = await editAndSend(asker, asker!.id);
    const row = (await learned(id))!;
    assert.equal(row.userId, asker!.id);
    assert.equal(row.kind, "edited");
    assert(row.body.includes("Shall we talk on Tuesday?"));
    assert(row.firstDraft!.includes("finds you well"));
    for (const secret of ["Asha", "Delmos", "9,400", "secret.test"]) assert(!`${row.body}${row.firstDraft}`.includes(secret), secret);
    assert(lastBody.includes("Asha") && lastBody.includes("secret.test"), "the customer still got the real message");
  });

  await check("the next customer's draft is shown it, after the same prompt as before, without the first customer's details", async () => {
    const { recordId } = await newLead(asker!.id, "Ravi Shah", "Other Cargo");
    await generateFallbackDraft(recordId, { complete: drafting });
    assert(told.startsWith(plain));
    assert(told.includes("Shall we talk on Tuesday?") && told.includes("<first_draft>"));
    for (const secret of ["Asha", "Delmos", "9,400", "secret.test"]) assert(!told.includes(secret), secret);
  });

  await check("a draft that copies a removed detail's mark is refused", async () => {
    const { recordId } = await newLead(asker!.id);
    aiText = "Hi ‹name›,\n\nShall we talk on Tuesday about the customs example?";
    await assert.rejects(() => generateFallbackDraft(recordId, { complete: drafting }), /removed detail/);
    aiText = AI_TEXT;
  });

  await check("only that person's drafts learn from it; the settings page's own examples stay untouched", async () => {
    await aiDraft(colleague!.id);
    assert.equal(told, plain);
    assert.equal(await loadWritingProfile(asker!.id), null);
  });

  await check("rewrites use it too, fixing grammar does not", async () => {
    let system = "";
    const complete = async (request: { systemPrompt: string }) => { system = request.systemPrompt; return { text: JSON.stringify({ versions: [{ label: "x", subject: null, text: "A new version of the message." }] }) }; };
    await rewriteText(parseRewriteInput({ tool: "rewrite", text: "A version of the message.", channel: "email" }), asker!.id, { complete });
    assert(system.includes("Shall we talk on Tuesday?"));
    await rewriteText(parseRewriteInput({ tool: "grammar", text: "A version of the message.", channel: "email" }), asker!.id, { complete });
    assert(!system.includes("learned_messages"));
    await rewriteText(parseRewriteInput({ tool: "rewrite", text: "A version of the message.", channel: "whatsapp" }), asker!.id, { complete });
    assert(!system.includes("learned_messages"), "another channel's messages are not used");
  });

  await clear();
  await check("saving, discarding and a failed send teach nothing; a settled uncertain one does", async () => {
    const saved = await aiDraft(asker!.id);
    await updateDraft({ draftId: saved.id, revision: saved.revision, bodyText: EDITED, editedByUserId: asker!.id });
    await discardDraft({ draftId: saved.id });
    const draft = await aiDraft(asker!.id);
    const edited = await updateDraft({ draftId: draft.id, revision: draft.revision, bodyText: EDITED, editedByUserId: asker!.id });
    await assert.rejects(() => sendDraft(input(edited, person(asker)), { send: async () => { throw new Error("no answer"); } }));
    assert.equal(await total(), 0);
    const [attempt] = await db.select().from(crmSendAttempts).where(eq(crmSendAttempts.draftId, draft.id));
    assert.equal(attempt!.status, "delivery_uncertain");
    await reconcileDeliveryUncertain({ attemptId: attempt!.id, delivered: true, note: "Seen in Sent" });
    assert.equal((await learned(draft.id))?.userId, asker!.id);
  });

  await clear();
  await check("a hand-written reply teaches; the customer's quoted message under it is left out", async () => {
    const { recordId, conversationId } = await newLead(asker!.id);
    const text = `${EDITED}\n\nOn Tue, 22 Dec 2026, Asha Menon wrote:\n> Our margin is secret {{first_name}}`;
    const draft = await createManualDraft({ recordId, conversationId, subject: "Re: Question", bodyText: text, editedByUserId: asker!.id });
    await sendDraft(input(draft, person(asker)), { send: fakeSend });
    const row = (await learned(draft.id))!;
    assert.equal(row.kind, "written");
    assert(!row.body.includes("margin"));
    assert(lastBody.includes("margin"), "a field in the customer's own quoted text does not stop the reply");
  });

  await clear();
  await check("an unchanged draft is approved wording for its sender, not on a colleague's lead, never for the automatic sender", async () => {
    const own = await aiDraft(asker!.id);
    // Send saves the text along with it, even when nobody changed it.
    const same = await updateDraft({ draftId: own.id, revision: own.revision, bodyText: AI_TEXT, editedByUserId: asker!.id });
    await sendDraft(input(same, person(asker)), { send: fakeSend });
    assert.equal((await learned(own.id))?.kind, "approved");
    const theirs = await aiDraft(colleague!.id);
    await sendDraft(input(theirs, person(asker)), { send: fakeSend });
    const automatic = await aiDraft(asker!.id);
    await sendDraft(input(automatic, { kind: "system" }), { send: fakeSend });
    assert.equal(await total(), 1);
  });

  await clear();
  await check("text an AI assistant wrote teaches nobody, even when a person sends it", async () => {
    const draft = await aiDraft(asker!.id);
    const typed = await updateDraft({ draftId: draft.id, revision: draft.revision, bodyText: `${EDITED} Mine.`, editedByUserId: asker!.id });
    const edited = await updateDraft({ draftId: draft.id, revision: typed.revision, bodyText: EDITED });
    await sendDraft(input(edited, { kind: "assistant", userId: asker!.id, name: "rep via AI assistant" }), { send: fakeSend });
    const second = await aiDraft(asker!.id);
    const rewritten = await updateDraft({ draftId: second.id, revision: second.revision, bodyText: EDITED });
    await sendDraft(input(rewritten, person(asker)), { send: fakeSend });
    assert.equal(await total(), 0);
  });

  await check("a rewrite by the AI clears who had edited it", async () => {
    const draft = await aiDraft(asker!.id);
    await updateDraft({ draftId: draft.id, revision: draft.revision, bodyText: EDITED, editedByUserId: asker!.id });
    await regenerateDraft(draft.id, { complete: drafting }, "Shorter");
    const [row] = await db.select().from(crmDrafts).where(eq(crmDrafts.id, draft.id));
    assert.equal(row!.editedByUserId, null);
  });

  await setApproval(true);
  await check("with approval on, the member who wrote it learns, not the reviewer who let it through", async () => {
    const draft = await aiDraft(asker!.id);
    const edited = await updateDraft({ draftId: draft.id, revision: draft.revision, bodyText: EDITED, editedByUserId: asker!.id });
    const request = async (item: { id: string; revision: number }) => (await sendOrRequestApproval(input(item, person(asker)))).approval!.id;
    const approve = (approvalId: string) => decideApproval({ approvalId, decision: "approve", note: null, rewrite: false, reviewer: { userId: boss!.id, name: "boss" } }, { send: fakeSend });
    assert((await approve(await request(edited))).sent);
    assert.equal((await learned(draft.id))?.userId, asker!.id);
    const untouched = await aiDraft(null);
    assert((await approve(await request(untouched))).sent);
    assert.equal(await learned(untouched.id), null);
  });
  await setApproval(false);

  await clear();
  await check("if learning breaks, the message is still sent and recorded as sent", async () => {
    await db.execute(sql`ALTER TABLE writing_learned_messages RENAME TO writing_learned_messages_away`);
    const quiet = console.error;
    console.error = () => undefined;
    try {
      const draft = await aiDraft(null);
      const before = sends;
      const attempt = await sendDraft(input(draft, person(asker)), { send: fakeSend });
      assert.equal(attempt.status, "sent");
      assert.equal(sends, before + 1);
      const [row] = await db.select().from(crmDrafts).where(eq(crmDrafts.id, draft.id));
      assert.equal(row!.status, "sent");
    } finally {
      console.error = quiet;
      await db.execute(sql`ALTER TABLE writing_learned_messages_away RENAME TO writing_learned_messages`);
    }
  });

  await check("switched off: nothing new is kept and nothing kept is used, and the style can still be cleared", async () => {
    await editAndSend(asker, asker!.id);
    assert.equal(await total(), 1);
    await setLearning(asker!.id, false);
    await editAndSend(asker, asker!.id);
    assert.equal(await total(), 1);
    assert.deepEqual(await loadLearnedMessages(asker!.id, "email"), []);
    await saveWritingProfile(asker!.id, { ...EMPTY_WRITING_PROFILE, tone: "Warm" });
    await saveWritingProfile(asker!.id, EMPTY_WRITING_PROFILE);
    assert.equal(await loadWritingProfile(asker!.id), null);
    assert.equal((await getLearned(asker!.id)).enabled, false, "clearing the style does not switch learning back on");
    await setLearning(asker!.id, true);
    assert.equal((await loadLearnedMessages(asker!.id, "email")).length, 1);
  });

  await check("only the person can forget their messages, and a forgotten one is no longer used", async () => {
    const [message] = (await getLearned(asker!.id)).messages;
    assert.equal(await forgetLearned(colleague!.id, message!.id), 0);
    assert.equal(await forgetLearned(colleague!.id, null), 0);
    assert.equal(await forgetLearned(asker!.id, message!.id), 1);
    assert.deepEqual(await loadLearnedMessages(asker!.id, "email"), []);
  });

  await check("only the newest 40 are kept, and at most 3 are shown to the writer", async () => {
    for (let index = 0; index < 42; index += 1) {
      const draft = await aiDraft(asker!.id);
      await db.insert(writingLearnedMessages).values({ organizationId: org!.id, userId: asker!.id, draftId: draft.id, channel: "email", kind: "written", body: `old ${index}`, createdAt: new Date(Date.now() - (100 - index) * 60_000) });
    }
    await editAndSend(asker, asker!.id);
    const { messages } = await getLearned(asker!.id);
    assert.equal(messages.length, 40);
    assert.equal(messages[0]!.kind, "edited");
    assert.equal((await loadLearnedMessages(asker!.id, "email")).length, 3);
  });

  await check("someone who left the organization teaches nothing any more", async () => {
    await editAndSend(colleague, colleague!.id);
    assert.equal((await loadLearnedMessages(colleague!.id, "email")).length, 1);
    await db.delete(members).where(eq(members.userId, colleague!.id));
    assert.deepEqual(await loadLearnedMessages(colleague!.id, "email"), []);
    await db.insert(members).values({ organizationId: org!.id, userId: colleague!.id });
  });

  const base = { channel: null, subject: null, body: "Hi {{first_name}}", shared: false };
  await check("a private template is its author's alone; a shared one is everyone's to use, its author's and an admin's to change", async () => {
    const mine = await createTemplate(caller(asker), { ...base, name: "Mine" });
    const shared = await createTemplate(caller(asker), { ...base, name: "Ours", shared: true });
    sharedId = shared.id;
    assert.deepEqual((await listTemplates(caller(colleague))).map((item) => [item.name, item.mine, item.canEdit]), [["Ours", false, false]]);
    assert.deepEqual((await listTemplates(caller(boss, ["owner"]))).map((item) => [item.name, item.canEdit]), [["Ours", true]]);
    await assert.rejects(() => updateTemplate(caller(boss, ["owner"]), mine.id, { ...base, name: "x" }), /not found/i);
    await assert.rejects(() => updateTemplate(caller(colleague), shared.id, { ...base, name: "x", shared: true }), /colleague shared/);
    await assert.rejects(() => deleteTemplate(caller(colleague), shared.id), /colleague shared/);
    assert.equal((await updateTemplate(caller(boss, ["owner"]), shared.id, { ...base, name: "Ours 2", shared: true })).name, "Ours 2");
    await assert.rejects(() => updateTemplate(caller(boss, ["owner"]), shared.id, { ...base, name: "x" }), /stop sharing/);
    await deleteTemplate(caller(asker), mine.id);
  });

  await check("a lead's own name and company fill a template; a field left in a message stops the send", async () => {
    const { recordId, conversationId } = await newLead(asker!.id);
    recordOfOrg = recordId;
    assert.deepEqual(await templateValues(recordId), { first_name: "Asha", last_name: "Menon", full_name: "Asha Menon", company_name: "Delmos Aviation Pvt. Ltd" });
    const draft = await createManualDraft({ recordId, conversationId, subject: "Re: Question", bodyText: "Hi {{ First_Name }}, shall we talk?", editedByUserId: asker!.id });
    const before = sends;
    await assert.rejects(() => sendDraft(input(draft, person(asker)), { send: fakeSend }), /still has \{\{first_name\}\}/);
    assert.equal(sends, before);
  });

  await check("a message with an unfilled field books no meeting and cannot be put up for approval", async () => {
    const { recordId, conversationId } = await newLead(asker!.id);
    const draft = await createManualDraft({ recordId, conversationId, subject: "Re: Question", bodyText: "Hi {{first_name}}, see you then.", editedByUserId: asker!.id });
    const booking: CrmDraftMeetingAction = { action: "book", startAt: new Date(Date.now() + 86_400_000).toISOString(), endAt: null, timeZone: "UTC", attendeeEmail: null, fromBookingUid: null, status: "pending" };
    await db.update(crmDrafts).set({ meetingAction: booking }).where(eq(crmDrafts.id, draft.id));
    await assert.rejects(() => sendDraft(input(draft, person(asker)), { send: fakeSend }), /still has \{\{first_name\}\}/);
    const [row] = await db.select().from(crmDrafts).where(eq(crmDrafts.id, draft.id));
    assert.deepEqual(row!.meetingAction, booking, "the booking was never started");
    await setApproval(true);
    await assert.rejects(() => sendOrRequestApproval(input(draft, person(asker))), /still has \{\{first_name\}\}/);
    await setApproval(false);
  });

  await clear();
  await check("the same message sent to two leads is kept once", async () => {
    await editAndSend(asker, asker!.id);
    const second = await editAndSend(asker, asker!.id);
    assert.equal(await total(), 1);
    assert(await learned(second), "the newer one stays");
  });
});

await runInOrganization(other!.id, async () => {
  await check("another organization sees no templates, no lead's name and nothing learned, even for the same person", async () => {
    assert.deepEqual(await listTemplates(caller(asker, ["owner"])), []);
    await assert.rejects(() => updateTemplate(caller(asker, ["owner"]), sharedId, { name: "x", channel: null, subject: null, body: "x", shared: true }), /not found/i);
    await assert.rejects(() => deleteTemplate(caller(asker, ["owner"]), sharedId), /not found/i);
    await assert.rejects(() => templateValues(recordOfOrg), /not found/i);
    assert.deepEqual((await getLearned(asker!.id)).messages, []);
    assert.equal(await forgetLearned(asker!.id, null), 0);
  });
});

console.log(`\n${passed} checks passed`);
process.exit(0);
