/**
 * End-to-end check of the approval centre: with approval on, nothing reaches a
 * lead that a reviewer did not approve in exactly that form.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/crm-approvals.ts
 *
 * Runs the real library code (drafts, sendDraft, approvals) against a
 * disposable database with the live schema. The provider and the AI are fakes:
 * nothing is sent anywhere. It creates its own organizations and refuses to
 * run unless DATABASE_URL points at localhost.
 */
import assert from "node:assert/strict";
import { and, desc, eq } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}

const { db } = await import("@/lib/db");
const { organizations } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { mailboxes } = await import("@/lib/outreach/schema");
const { channelSettings } = await import("@/lib/channels/schema");
const { currentOrganizationId, runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { createManualDraft } = await import("@/lib/crm/operations");
const { discardDraft, updateDraft } = await import("@/lib/crm/drafts");
const { sendDraft } = await import("@/lib/crm/send");
const { ApprovalRequiredError, countWaitingApprovals, listApprovals, recordDecision, requireReviewerWhileApprovalOn } = await import("@/lib/crm/approvals.server");
const { decideApproval, sendOrRequestApproval } = await import("@/lib/crm/approvalDecisions.server");
const { crmDraftApprovals, crmDrafts, crmEvents, crmRecords } = await import("@/lib/crm/schema");
const { describeError } = await import("@/lib/mcp/tools/runtime");
type CrmSendAdapter = import("@/lib/crm/send").CrmSendAdapter;
type CrmSender = import("@/lib/crm/approvalRules").CrmSender;

const token = crypto.randomUUID().slice(0, 8);
const MAILBOX = `sales-${token}@e2e.test`;
const member: CrmSender = { kind: "person", userId: crypto.randomUUID(), name: "Member", canReview: false };
const reviewer = { userId: crypto.randomUUID(), name: "Reviewer" };
const reviewerSender: CrmSender = { kind: "person", ...reviewer, canReview: true };
const assistant: CrmSender = { kind: "assistant", userId: reviewer.userId, name: "Assistant" };

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

type Sent = Parameters<CrmSendAdapter>[0];
const sent: (Sent & { body: string })[] = [];
const fakeSend: CrmSendAdapter = async (input) => {
  sent.push({ ...input, body: input.bodyText });
  return {
    provider: "gmail",
    providerMessageId: `provider-${crypto.randomUUID()}`,
    providerThreadId: input.providerThreadId,
    rfcMessageId: `<${crypto.randomUUID()}@e2e.test>`,
    response: { fixture: true },
  };
};

async function setApproval(on: boolean) {
  await db.insert(channelSettings).values({ organizationId: currentOrganizationId(), channel: "general", values: { approvalRequired: on } })
    .onConflictDoUpdate({ target: [channelSettings.organizationId, channelSettings.channel], set: { values: { approvalRequired: on } } });
}

async function newDraft(bodyText: string) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [person] = await db.insert(people).values({
    organizationId: currentOrganizationId(), email: `lead-${suffix}@lead.test`, fullName: `Lead ${suffix}`, source: "crm-approvals-e2e",
  }).returning();
  const reply = (body: string) => ingestInboundReply({
    personId: person!.id, channel: "email", accountRef: MAILBOX, providerThreadId: `thread-${suffix}`,
    idempotencyKey: `in-${crypto.randomUUID()}`, providerMessageId: `pm-${crypto.randomUUID()}`,
    subject: "Question", bodyText: body, sentAt: new Date(),
  });
  const inbound = await reply("Tell me more");
  const draft = await createManualDraft({ recordId: inbound.record.id, conversationId: inbound.conversation.id, subject: "Re: Question", bodyText });
  return { draft, person: person!, recordId: inbound.record.id, reply };
}

const input = (draft: { id: string; revision: number }, sender: CrmSender, extra: { ccEmails?: string[] } = {}) => ({
  draftId: draft.id, revision: draft.revision, sender, ...extra,
  idempotencyKey: `e2e-${crypto.randomUUID()}`, requestId: crypto.randomUUID(),
});
const latest = async (draftId: string) => (await db.select().from(crmDraftApprovals)
  .where(eq(crmDraftApprovals.draftId, draftId)).orderBy(desc(crmDraftApprovals.createdAt)).limit(1))[0]!;
const draftRow = async (id: string) => (await db.select().from(crmDrafts).where(eq(crmDrafts.id, id)))[0]!;
const events = async (recordId: string, type: string) => db.select().from(crmEvents)
  .where(and(eq(crmEvents.crmRecordId, recordId), eq(crmEvents.eventType, type)));

async function request(draft: { id: string; revision: number }, extra: { ccEmails?: string[] } = {}) {
  const result = await sendOrRequestApproval(input(draft, member, extra));
  assert(result.approval, "a member's send becomes a request");
  return result.approval.id;
}
const decide = (approvalId: string, decision: "approve" | "reject" | "request_changes", note: string | null = null) =>
  decideApproval({ approvalId, decision, note, rewrite: false, reviewer }, { send: fakeSend });

let foreign: { id: string; draftId: string } | null = null;
const [org, other] = await db.insert(organizations).values([
  { name: "Approvals E2E", slug: `approvals-${token}` }, { name: "Other E2E", slug: `approvals-other-${token}` },
]).returning();

await runInOrganization(org!.id, async () => {
  await ensureCrmDefaults();
  await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: MAILBOX, status: "connected" });

  await check("off: a member's send goes straight out", async () => {
    const { draft } = await newDraft("Off");
    await sendDraft(input(draft, member), { send: fakeSend });
    assert.equal(sent.at(-1)?.body, "Off");
  });

  await setApproval(true);
  let before = sent.length;

  await check("on: a member or an assistant cannot send, a request is queued once", async () => {
    const { draft, recordId } = await newDraft("Needs approval");
    await assert.rejects(() => sendDraft(input(draft, member), { send: fakeSend }), ApprovalRequiredError);
    await assert.rejects(() => sendDraft(input(draft, assistant), { send: fakeSend }), ApprovalRequiredError);
    const first = await request(draft);
    assert.equal(await request(draft), first);
    assert.equal(await countWaitingApprovals(), 1);
    assert.equal((await events(recordId, "approval.requested")).length, 1);
    assert.equal(sent.length, before);

    const result = await decide(first, "approve");
    assert.deepEqual(result, { decision: "approve", sent: true, deliveryUnconfirmed: false, rewritten: false, problem: null });
    assert.equal(sent.at(-1)?.body, "Needs approval");
    const [sending] = await events(recordId, "message.sending");
    assert.equal((sending!.meta as { approvalId?: string }).approvalId, first);
    await assert.rejects(() => decide(first, "approve"), /already decided/);
    assert.equal(sent.length, before + 1);
    assert.equal(await countWaitingApprovals(), 0);
  });

  before = sent.length;
  await check("an edit cancels the request, and the old one cannot be approved", async () => {
    const { draft } = await newDraft("First version");
    const id = await request(draft);
    const edited = await updateDraft({ draftId: draft.id, revision: draft.revision, subject: draft.subject, bodyText: "Second version" });
    assert.equal((await latest(draft.id)).status, "cancelled");
    await assert.rejects(() => decide(id, "approve"), /no longer waiting/);
    await assert.rejects(() => sendDraft(input(edited, member), { send: fakeSend }), ApprovalRequiredError);
    assert.equal(sent.length, before);
  });

  await check("a new recipient address after the request cancels it at the decision", async () => {
    const { draft, person } = await newDraft("Same words, other address");
    const id = await request(draft);
    await db.update(people).set({ email: `moved-${person.email}` }).where(eq(people.id, person.id));
    await assert.rejects(() => decide(id, "approve"), /changed after this was requested/);
    assert.equal((await latest(draft.id)).status, "cancelled");
    assert.equal(sent.length, before);
  });

  await check("a new reply from the lead takes the request out of the queue", async () => {
    const { draft, reply } = await newDraft("Before their reply");
    const id = await request(draft);
    await reply("Actually, something else");
    assert.equal(await countWaitingApprovals(), 0);
    assert.equal((await listApprovals({ draftId: draft.id }))[0]?.status, "cancelled");
    await assert.rejects(() => decide(id, "approve"));
    assert.equal(sent.length, before);
  });

  await check("approval covers the exact Cc, and nobody else can be added afterwards", async () => {
    const { draft } = await newDraft("With a colleague");
    const id = await request(draft, { ccEmails: ["colleague@lead.test"] });
    // Approved, but not sent by the reviewer: the member may now send that, and only that.
    await recordDecision({ approvalId: id, status: "approved", note: null, reviewer });
    await assert.rejects(() => sendDraft(input(draft, member, { ccEmails: ["stranger@else.test"] }), { send: fakeSend }), ApprovalRequiredError);
    await assert.rejects(() => sendDraft(input(draft, member), { send: fakeSend }), ApprovalRequiredError);
    assert.equal(sent.length, before);
    await sendDraft(input(draft, member, { ccEmails: ["colleague@lead.test"] }), { send: fakeSend });
    assert.equal(sent.length, before + 1);
    before = sent.length;
  });

  await check("a send that fails after approval is reported, and the decision stands", async () => {
    const { draft } = await newDraft("Mailbox trouble");
    const result = await decideApproval({ approvalId: await request(draft), decision: "approve", note: null, rewrite: false, reviewer }, {
      send: async () => { throw new Error("mailbox is offline"); },
    });
    assert.equal(result.sent, false);
    assert.match(result.problem ?? "", /mailbox is offline/);
    assert.equal(result.deliveryUnconfirmed, true, "a timeout may have delivered it");
    assert.equal((await latest(draft.id)).status, "approved");
  });

  await check("what goes out is exactly what was reviewed, HTML part included", async () => {
    const same = async (draftId: string) => {
      const { content } = await latest(draftId);
      const out = sent.at(-1)!;
      assert.deepEqual(
        [out.recipientEmail, out.ccEmails ?? [], out.bccEmails ?? [], out.subject, out.bodyText, out.bodyHtml, out.accountRef],
        [content.toEmail, content.cc, content.bcc, content.subject, content.bodyText, content.bodyHtml, content.accountRef],
      );
    };
    const ai = async () => {
      const made = await newDraft("placeholder");
      const [row] = await db.update(crmDrafts).set({ editedBodyText: null, editedBodyHtml: null, aiBodyText: "AI text", aiBodyHtml: "<p>AI text</p>" })
        .where(eq(crmDrafts.id, made.draft.id)).returning();
      return row!;
    };
    const untouched = await ai();
    await decide(await request(untouched, { ccEmails: ["colleague@lead.test"] }), "approve");
    assert.equal(sent.at(-1)!.bodyHtml, "<p>AI text</p>");
    await same(untouched.id);
    const draft = await ai();
    const edited = await updateDraft({ draftId: draft.id, revision: draft.revision, subject: draft.subject, bodyText: "Edited by a person" });
    await decide(await request(edited), "approve");
    assert.equal(sent.at(-1)!.bodyHtml, null, "the AI's old HTML does not go out with the new text");
    await same(draft.id);
    before = sent.length;
  });

  await check("a rewrite is queued again for the same person, Cc and close", async () => {
    const { draft } = await newDraft("Too long");
    await db.update(crmDrafts).set({ provider: "openrouter" }).where(eq(crmDrafts.id, draft.id));
    const close = { outcome: "lost" as const, reason: "No budget" };
    const asked = await sendOrRequestApproval({ ...input(draft, member, { ccEmails: ["colleague@lead.test"] }), close });
    let notes: string | null = null;
    const result = await decideApproval({ approvalId: asked.approval!.id, decision: "request_changes", note: "Shorter", rewrite: true, reviewer }, {
      rewrite: async (id, _dependencies, feedback) => {
        notes = feedback ?? null;
        const row = await draftRow(id);
        return updateDraft({ draftId: id, revision: row.revision, subject: row.subject, bodyText: "Short" });
      },
    });
    assert.deepEqual([result.rewritten, result.problem, notes], [true, null, "Shorter"]);
    const again = await latest(draft.id);
    assert.deepEqual([again.status, again.requestedByName, again.content.bodyText, again.content.cc, again.close], ["pending", "Member", "Short", ["colleague@lead.test"], close]);
    assert.equal(sent.length, before);
  });

  await check("send and close: the lead closes once the approved message is out", async () => {
    const { draft, recordId } = await newDraft("Goodbye");
    const asked = await sendOrRequestApproval({ ...input(draft, member), close: { outcome: "lost", reason: "No budget" } });
    const state = async () => (await db.select().from(crmRecords).where(eq(crmRecords.id, recordId)))[0]!.workflowState;
    assert.notEqual(await state(), "closed");
    assert.deepEqual([(await decide(asked.approval!.id, "approve")).problem, await state()], [null, "closed"]);
    before = sent.length;
  });

  await check("reject discards the draft; request changes keeps it, with the note", async () => {
    const rejected = await newDraft("Bad idea");
    assert.equal((await decide(await request(rejected.draft), "reject", "Wrong customer")).problem, null);
    assert.equal((await draftRow(rejected.draft.id)).status, "discarded");
    assert.equal((await latest(rejected.draft.id)).status, "rejected");
    const returned = await newDraft("Nearly");
    await decide(await request(returned.draft), "request_changes", "Softer opening");
    assert.equal((await draftRow(returned.draft.id)).status, "awaiting_review");
    assert.equal((await latest(returned.draft.id)).note, "Softer opening");
    await assert.rejects(() => sendDraft(input(returned.draft, member), { send: fakeSend }), ApprovalRequiredError);
    assert.equal(sent.length, before);
  });

  await check("a reviewer sends directly, and that is recorded as an approval", async () => {
    const { draft } = await newDraft("From the reviewer");
    await sendDraft(input(draft, reviewerSender), { send: fakeSend });
    const row = await latest(draft.id);
    assert.equal(row.status, "approved");
    assert.equal(row.decidedByName, "Reviewer");
    assert.equal(sent.at(-1)?.body, "From the reviewer");
  });

  await check("discarding a draft cancels its request", async () => {
    const { draft } = await newDraft("Never mind");
    await request(draft);
    await discardDraft({ draftId: draft.id });
    assert.equal((await latest(draft.id)).status, "cancelled");
  });

  await check("the side doors take a reviewer", async () => {
    await assert.rejects(() => requireReviewerWhileApprovalOn({ roles: ["member"] }, "test"), /only a reviewer/);
    await assert.rejects(() => requireReviewerWhileApprovalOn(null, "test"), /only a reviewer/);
    assert.match(await describeError(await requireReviewerWhileApprovalOn(null, "test").catch((error) => error)), /only a reviewer/);
    for (const role of ["reviewer", "admin", "owner"] as const) await requireReviewerWhileApprovalOn({ roles: [role] }, "test");
  });

  const { draft } = await newDraft("Ours");
  foreign = { id: await request(draft), draftId: draft.id };
});

await runInOrganization(other!.id, async () => {
  await check("another organization cannot see or decide a request", async () => {
    assert.equal(await countWaitingApprovals(), 0);
    assert.equal((await listApprovals({ view: "waiting" })).length, 0);
    assert.equal((await listApprovals({ draftId: foreign!.draftId })).length, 0);
    await assert.rejects(() => decide(foreign!.id, "approve"), /not found/i);
    assert.equal((await latest(foreign!.draftId)).status, "pending");
  });
});

console.log(`\nAll ${passed} approval checks pass.`);
process.exit(0);
