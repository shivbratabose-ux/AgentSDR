/**
 * End-to-end check of "Draft follow-up email" on a meeting that took place.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/meeting-follow-up.ts
 *
 * Runs the real code against a disposable database with the live schema; only
 * the AI's answer and the mail provider are fake. Refuses to run unless
 * DATABASE_URL points at localhost.
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

const { db } = await import("@/lib/db");
const { organizations, users } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { discardDraft, generateFallbackDraft, regenerateDraft } = await import("@/lib/crm/drafts");
const { draftMeetingFollowUp } = await import("@/lib/crm/meetingFollowUp.server");
const { createSequence, publishSequence, startFollowUpsInTransaction, assignSubcategorySequence } = await import("@/lib/crm/sequences");
const { scheduleFollowUpOn } = await import("@/lib/crm/operations");
const { getOrCreateCrmRecordForCall } = await import("@/lib/crm/records");
const { withCrmTransaction } = await import("@/lib/crm/repository");
const { crmConversations, crmConversationMessages, crmDrafts, crmMeetings, crmRecords, crmSequenceRuns, crmSequenceStepRuns, crmSubcategories } = await import("@/lib/crm/schema");
const { sendDraft } = await import("@/lib/crm/send");
const { setPersonDoNotContactInTransaction } = await import("@/lib/crm/policies");
const { callRecordings } = await import("@/lib/meetings/schema");
const { mailboxes } = await import("@/lib/outreach/schema");
const { addToSuppressionList } = await import("@/lib/outreach/suppression");
type CrmSendAdapter = import("@/lib/crm/send").CrmSendAdapter;
type DraftCompletion = import("@/lib/crm/ai/draft").DraftCompletion;
type MeetingNotes = import("@/lib/meetings/types").MeetingNotes;

const token = crypto.randomUUID().slice(0, 8);
const HOUR = 3_600_000;
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const [org, other] = await db.insert(organizations).values([{ name: "Meetings E2E", slug: `meet-${token}` }, { name: "Other", slug: `meet-other-${token}` }]).returning();
const [rep] = await db.insert(users).values({ name: "Rep", email: `rep-${token}@e2e.test`, emailVerified: true }).returning();
const scoped = <T>(fn: () => Promise<T>) => runInOrganization(org!.id, fn);
const SALES = `sales-${token}@e2e.test`;
const SECOND = `second-${token}@e2e.test`;

const prompts: string[] = [];
const writes: DraftCompletion = async (input) => {
  prompts.push(input.userPrompt);
  return { text: JSON.stringify({ subject: "After our meeting", bodyText: "Thank you for your time.", bodyHtml: null, addressTo: null }), provider: "fake", model: "fake/writer", request: {}, response: {} };
};
const breaks: DraftCompletion = async () => { throw new Error("The AI is down"); };
const wentOut: Array<Parameters<CrmSendAdapter>[0]> = [];
const fakeSend: CrmSendAdapter = async (input) => {
  wentOut.push(input);
  return { provider: "gmail", providerMessageId: `p-${crypto.randomUUID()}`, providerThreadId: input.providerThreadId ?? `t-${crypto.randomUUID()}`, rfcMessageId: `<${crypto.randomUUID()}@e2e.test>`, response: {} };
};
const send = (draft: { id: string; revision: number }) => sendDraft({
  draftId: draft.id, revision: draft.revision, idempotencyKey: crypto.randomUUID(), requestId: crypto.randomUUID(),
  sender: { kind: "person", userId: rep!.id, name: rep!.name, canReview: true },
}, { send: fakeSend });

const notes = (summary: string) => ({
  summary, needs: ["LCL rates"], objections: ["Our price is too high"], pricing: null, promises: ["Send the price list"], decisionMakers: [], sentiment: "negative",
  nextSteps: [{ id: "n1", title: "Send the price list", owner: "us", dueInDays: 2, why: "asked" }],
  suggestedStage: null, suggestedFields: [], applied: { tasks: [], stage: false, fields: [] },
}) as unknown as MeetingNotes;

async function addMeeting(lead: { recordId: string; personId: string }, over: Partial<typeof crmMeetings.$inferInsert> = {}, summary: string | null = null, hoursAgo = 3) {
  const startAt = new Date(Date.now() - hoursAgo * HOUR);
  const endAt = new Date(startAt.getTime() + HOUR / 2);
  const [recording] = summary ? await db.insert(callRecordings).values({
    organizationId: org!.id, providerRecordingId: `r-${crypto.randomUUID()}`, title: "Demo", recordingStartAt: startAt, recordingEndAt: endAt, scheduledStartAt: startAt, scheduledEndAt: endAt,
    personId: lead.personId, crmRecordId: lead.recordId, aiNotes: notes(summary), aiNotesStatus: "ready",
  }).returning() : [];
  const [meeting] = await db.insert(crmMeetings).values({
    organizationId: org!.id, crmRecordId: lead.recordId, personId: lead.personId, provider: "calcom", providerBookingUid: `b-${crypto.randomUUID()}`,
    startAt, endAt, outcome: "showed", outcomeAt: new Date(), outcomeSource: "person", answer: "undecided", answerNotes: "They want the price list", recordingId: recording?.id ?? null, ...over,
  }).returning();
  if (recording) await db.update(callRecordings).set({ crmMeetingId: meeting!.id }).where(eq(callRecordings.id, recording.id));
  return { kind: "mt" as const, id: meeting!.id };
}
/** A lead known only from a meeting: no conversation at all. */
async function metLead(email: string | null = `met-${crypto.randomUUID().slice(0, 8)}@lead.test`) {
  const [person] = await db.insert(people).values({ organizationId: org!.id, email, fullName: "Asha Menon", source: "meeting-e2e" }).returning();
  const { record } = await withCrmTransaction((tx) => getOrCreateCrmRecordForCall(tx, { personId: person!.id, cause: "first_meeting", actorType: "system" }));
  return { recordId: record.id, personId: person!.id, email };
}
/** A lead who wrote to us by email. */
async function writingLead() {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [person] = await db.insert(people).values({ organizationId: org!.id, email: `wrote-${suffix}@lead.test`, fullName: "Ravi Nair", source: "meeting-e2e" }).returning();
  const { record } = await ingestInboundReply({
    personId: person!.id, channel: "email", accountRef: SALES, providerThreadId: `thread-${suffix}`, idempotencyKey: `in-${suffix}`,
    providerMessageId: `pm-${suffix}`, subject: "Question", bodyText: "Can we meet?", sentAt: new Date(Date.now() - 48 * HOUR),
  });
  return { recordId: record.id, personId: person!.id, thread: `thread-${suffix}` };
}
const recordOf = async (id: string) => (await db.select().from(crmRecords).where(eq(crmRecords.id, id)))[0]!;
const draftsOf = (id: string) => db.select().from(crmDrafts).where(eq(crmDrafts.crmRecordId, id)).orderBy(desc(crmDrafts.createdAt));
const ask = (ref: { kind: "mt"; id: string }, over: { mention?: string; mailbox?: string } = {}, complete: DraftCompletion = writes) =>
  draftMeetingFollowUp(ref, { mention: over.mention ?? null, mailbox: over.mailbox ?? null }, rep!.id, { complete });

await scoped(async () => { await ensureCrmDefaults(); });

await check("with no mailbox connected it says so, and leaves nothing behind", () => scoped(async () => {
  const lead = await metLead();
  await assert.rejects(ask(await addMeeting(lead)), /Connect a mailbox first/);
  assert.equal((await draftsOf(lead.recordId)).length, 0);
}));

await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: SALES, displayName: "Sales", status: "connected" });

await check("a lead known only from the meeting gets a draft, and the sent email is on their record", () => scoped(async () => {
  const lead = await metLead();
  const ref = await addMeeting(lead, {}, "They asked for LCL rates to Hamburg.");
  assert.deepEqual(await ask(ref, { mention: "Mention the workshop" }), { status: "written", recordId: lead.recordId });
  const prompt = prompts.at(-1)!;
  for (const said of ["LCL rates to Hamburg", "Mention the workshop", "Send the price list", "They want the price list"]) assert.ok(prompt.includes(said), said);
  assert.ok(!prompt.includes("too high") && !prompt.includes("negative"), "no judgements about the person");
  assert.equal(prompt.split("LCL rates to Hamburg").length, 2, "the meeting is given once");
  const [draft] = await draftsOf(lead.recordId);
  assert.deepEqual([draft!.status, draft!.channel, draft!.autoSendAt], ["awaiting_review", "email", null]);
  assert.equal(wentOut.length, 0, "nothing was sent");
  await send(draft!);
  assert.match(JSON.stringify(wentOut.at(-1)), new RegExp(lead.email!));
  const messages = await db.select().from(crmConversationMessages).innerJoin(crmConversations, eq(crmConversations.id, crmConversationMessages.conversationId)).where(eq(crmConversations.crmRecordId, lead.recordId));
  assert.equal(messages.length, 1);
  assert.ok((await recordOf(lead.recordId)).lastOutboundAt);
}));

await check("with two mailboxes the person chooses, and only a connected one", async () => {
  await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: SECOND, displayName: "Second", status: "connected" });
  await scoped(async () => {
    const lead = await metLead();
    const ref = await addMeeting(lead);
    assert.deepEqual(await ask(ref), { status: "choose_mailbox", mailboxes: [SALES, SECOND].sort() });
    assert.equal((await draftsOf(lead.recordId)).length, 0);
    await assert.rejects(ask(ref, { mailbox: "someone@else.test" }), /not connected/);
    assert.equal((await ask(ref, { mailbox: SECOND })).status, "written");
    const [conversation] = await db.select().from(crmConversations).where(eq(crmConversations.crmRecordId, lead.recordId));
    assert.equal(conversation!.accountRef, SECOND);
  });
});

await check("a lead who writes to us is answered in the same thread; asking twice does not make a second draft", () => scoped(async () => {
  const lead = await writingLead();
  const ref = await addMeeting(lead);
  const both = await Promise.all([ask(ref), ask(ref)]);
  assert.deepEqual(both.map((result) => result.status).sort(), ["waiting", "written"]);
  assert.equal((await ask(ref)).status, "waiting");
  const drafts = await draftsOf(lead.recordId);
  assert.equal(drafts.length, 1);
  await send(drafts[0]!);
  assert.equal(wentOut.at(-1)!.providerThreadId, lead.thread);
}));

await check("a reply already waiting for review is not replaced", () => scoped(async () => {
  const lead = await writingLead();
  const reply = await generateFallbackDraft(lead.recordId, { complete: writes });
  assert.equal((await ask(await addMeeting(lead))).status, "waiting");
  assert.deepEqual((await draftsOf(lead.recordId)).map((draft) => [draft.id, draft.status]), [[reply!.id, "awaiting_review"]]);
}));

await check("Rewrite stays about the same meeting, even after a newer one", () => scoped(async () => {
  const lead = await writingLead();
  await ask(await addMeeting(lead, {}, "FIRST MEETING", 30));
  await addMeeting(lead, {}, "SECOND MEETING", 2);
  const [draft] = await draftsOf(lead.recordId);
  for (const feedback of [null, "Shorter"]) {
    const again = await regenerateDraft(draft!.id, { complete: writes }, feedback);
    assert.deepEqual([again.id, again.status], [draft!.id, "awaiting_review"]);
    const context = JSON.parse(prompts.at(-1)!.slice(prompts.at(-1)!.indexOf("{")));
    assert.equal(context.meetingRecap.summary, "FIRST MEETING");
    if (feedback) assert.match(prompts.at(-1)!, /Shorter/);
  }
}));

await check("a scheduled follow-up survives a discard, a failure and a send", () => scoped(async () => {
  const lead = await writingLead();
  const at = new Date(Date.now() + 72 * HOUR);
  await scheduleFollowUpOn({ recordId: lead.recordId, at, note: "Prices" });
  const ref = await addMeeting(lead);
  const waits = async () => { const record = await recordOf(lead.recordId); return [record.workflowState, record.nextActionAt?.getTime()]; };
  await assert.rejects(ask(ref, {}, breaks), /could not write the email/);
  assert.deepEqual(await waits(), ["waiting", at.getTime()], "failed");
  await ask(ref);
  assert.equal((await recordOf(lead.recordId)).workflowState, "action_required");
  await discardDraft({ draftId: (await draftsOf(lead.recordId))[0]!.id });
  assert.deepEqual(await waits(), ["waiting", at.getTime()], "discarded");
  await ask(ref);
  await send((await draftsOf(lead.recordId))[0]!);
  assert.deepEqual(await waits(), ["waiting", at.getTime()], "sent");
}));

await check("a running sequence: a later step stays put on discard, and the sent email counts as it", () => scoped(async () => {
  const { pipelineId } = await ensureCrmDefaults();
  const step = (name: string, delayMinutes: number) => ({ name, delayMinutes, subjectTemplate: null, bodyTemplate: null, aiInstructions: name, knowledgeTags: [] });
  const sequence = await createSequence({ name: `After ${token}`, description: null, steps: [step("Reply", 0), step("Second", 3 * 1440), step("Third", 5 * 1440)] });
  await publishSequence(sequence.id);
  const [stage] = await db.select().from(crmSubcategories).where(and(eq(crmSubcategories.pipelineId, pipelineId), eq(crmSubcategories.key, "demo_request"))).limit(1);
  const lead = await writingLead();
  await db.update(crmRecords).set({ subcategoryId: stage!.id, categoryKey: stage!.categoryKey, categorySource: "human" }).where(eq(crmRecords.id, lead.recordId));
  const record = await recordOf(lead.recordId);
  const [conversation] = await db.select().from(crmConversations).where(eq(crmConversations.crmRecordId, record.id));
  await assignSubcategorySequence(stage!.id, { sequenceId: sequence.id });
  const { sequenceRun: started } = await withCrmTransaction((tx) => startFollowUpsInTransaction(tx, {
    recordId: record.id, conversationId: conversation!.id, triggerMessageId: record.latestInboundMessageId!, expectedContextVersion: record.contextVersion, actorType: "ai",
  }));
  const steps = async () => (await db.select().from(crmSequenceStepRuns).where(eq(crmSequenceStepRuns.sequenceRunId, started!.run.id)))
    .filter((item) => item.status !== "skipped").sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());
  const state = async () => { const now = await recordOf(record.id); return [now.workflowState, now.nextActionAt?.getTime() ?? null]; };
  const waiting = await state();
  assert.equal(waiting[0], "waiting");
  assert.ok(waiting[1], "the second step is ahead");

  const ref = await addMeeting(lead);
  await ask(ref);
  await discardDraft({ draftId: (await draftsOf(record.id))[0]!.id });
  assert.deepEqual(await state(), waiting, "discarded");
  assert.ok((await steps()).some((item) => item.status === "scheduled" && item.dueAt.getTime() === waiting[1]));

  await db.update(crmSequenceStepRuns).set({ dueAt: new Date() }).where(and(eq(crmSequenceStepRuns.sequenceRunId, started!.run.id), eq(crmSequenceStepRuns.status, "scheduled")));
  assert.equal((await ask(ref)).status, "waiting", "a step due now is not doubled");
  await db.update(crmSequenceStepRuns).set({ dueAt: new Date(waiting[1] as number) }).where(and(eq(crmSequenceStepRuns.sequenceRunId, started!.run.id), eq(crmSequenceStepRuns.status, "scheduled")));

  await ask(ref);
  await send((await draftsOf(record.id))[0]!);
  const third = (await steps()).find((item) => item.status === "scheduled")!;
  assert.deepEqual(await state(), ["waiting", third.dueAt.getTime()], "sent: the third step is next");

  await ask(ref);
  await send((await draftsOf(record.id))[0]!);
  const [run] = await db.select().from(crmSequenceRuns).where(eq(crmSequenceRuns.id, started!.run.id));
  assert.equal(run!.status, "completed");
  assert.deepEqual(await state(), ["idle", null], "the last step is done: nothing is left to come back for");
}));

await check("an unsubscribed or Do Not Contact person is refused, before writing and before sending", () => scoped(async () => {
  const early = await metLead();
  await addToSuppressionList(early.email!, "unsubscribed");
  await assert.rejects(ask(await addMeeting(early), { mailbox: SALES }), /No email can be written/);
  const late = await metLead();
  await ask(await addMeeting(late), { mailbox: SALES });
  await addToSuppressionList(late.email!, "unsubscribed");
  const sent = wentOut.length;
  await assert.rejects(send((await draftsOf(late.recordId))[0]!), /suppress|unsubscribed/i);
  const blocked = await writingLead();
  const ref = await addMeeting(blocked);
  await withCrmTransaction((tx) => setPersonDoNotContactInTransaction(tx, { personId: blocked.personId, reason: "asked", source: "human", actorType: "authenticated_operator" }));
  await assert.rejects(ask(ref), /Do Not Contact|do not contact/i);
  assert.equal(wentOut.length, sent);
  await assert.rejects(ask(await addMeeting(await metLead(null)), { mailbox: SALES }), /No email can be written/);
}));

await check("only for a meeting that took place, with something to say, on an open lead, in the same organization", async () => {
  const ref = await scoped(async () => {
    const lead = await metLead();
    for (const over of [{ outcome: "no_show", answer: "no_show" }, { outcome: null, outcomeAt: null, outcomeSource: null, answer: null }, { status: "cancelled", cancelledAt: new Date() }] as const) {
      await assert.rejects(ask(await addMeeting(lead, over)), /took place/);
    }
    await assert.rejects(ask(await addMeeting(lead, { answerNotes: null })), /no notes of this meeting/);
    const good = await addMeeting(lead);
    await db.update(crmRecords).set({ workflowState: "closed" }).where(and(eq(crmRecords.id, lead.recordId)));
    await assert.rejects(ask(good, { mailbox: SALES }), /closed/);
    return good;
  });
  await assert.rejects(runInOrganization(other!.id, () => ask(ref)), /not found/i);
});

console.log(`\nMeeting follow-up emails: ${passed} checks passed.`);
process.exit(0);
