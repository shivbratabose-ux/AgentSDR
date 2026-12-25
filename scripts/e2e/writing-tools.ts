/**
 * End-to-end check of the writing tools: whose writing style a draft follows,
 * writing modes, and that a rewrite saves nothing until the person does.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/writing-tools.ts
 *
 * Runs the real library code against a disposable database with the live
 * schema. The AI is a fake that records what it was told: this proves the
 * wiring and the safety checks, not how well a model writes. It creates its
 * own organizations and refuses to run unless DATABASE_URL points at localhost.
 */
import assert from "node:assert/strict";
import { desc, eq } from "drizzle-orm";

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
const { updateCrmAiInstructions } = await import("@/lib/crm/aiSettings");
const { generateFallbackDraft, regenerateDraft, updateDraft } = await import("@/lib/crm/drafts");
const { sendOrRequestApproval } = await import("@/lib/crm/approvalDecisions.server");
const { crmDraftApprovals, crmDrafts, crmEvents, crmRecords } = await import("@/lib/crm/schema");
const { loadWritingProfile, saveWritingProfile } = await import("@/lib/writing/profile.server");
const { parseRewriteInput, rewriteText } = await import("@/lib/writing/rewrite.server");
const { EMPTY_WRITING_PROFILE } = await import("@/lib/writing/style");
type DraftCompletionInput = import("@/lib/crm/ai/draft").DraftCompletionInput;
type StructuredCompletionInput = import("@/lib/ai/server/structuredCompletion").StructuredCompletionInput;

const token = crypto.randomUUID().slice(0, 8);
const MAILBOX = `sales-${token}@e2e.test`;

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

let told = "";
const BODY = "Hi Lead,\n\nBook a time that suits you on Tuesday at 15:30: {{booking_link}}\n\nBest regards,\nSales";
const drafting = async (input: DraftCompletionInput) => {
  told = input.systemPrompt;
  return { text: JSON.stringify({ subject: "Re: Question", bodyText: BODY, bodyHtml: null, addressTo: null }), provider: "fake", model: "fake/writer", request: {}, response: {} };
};
let asked: StructuredCompletionInput | null = null;
const answering = (...texts: string[]) => async (input: StructuredCompletionInput) => {
  asked = input;
  const withSubject = JSON.stringify(input.jsonSchema).includes('"maxLength":200');
  return { text: JSON.stringify({ versions: texts.map((text, index) => ({ label: `Option ${index + 1}`, subject: withSubject ? "A subject" : null, text })) }) };
};

const [owner, colleague, former] = await db.insert(users).values(["owner", "colleague", "former"].map((name) => ({
  name, email: `${name}-${token}@e2e.test`, emailVerified: true,
}))).returning();
const [org, other] = await db.insert(organizations).values([
  { name: "Writing E2E", slug: `writing-${token}` }, { name: "Other E2E", slug: `writing-other-${token}` },
]).returning();
await db.insert(members).values([
  { organizationId: org!.id, userId: owner!.id }, { organizationId: org!.id, userId: colleague!.id }, { organizationId: org!.id, userId: former!.id },
  { organizationId: other!.id, userId: owner!.id },
]);

async function newLead(ownerUserId: string | null) {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [person] = await db.insert(people).values({ organizationId: org!.id, email: `lead-${suffix}@lead.test`, fullName: `Lead ${suffix}`, source: "writing-e2e" }).returning();
  const { record } = await ingestInboundReply({
    personId: person!.id, channel: "email", accountRef: MAILBOX, providerThreadId: `thread-${suffix}`,
    idempotencyKey: `in-${crypto.randomUUID()}`, providerMessageId: `pm-${crypto.randomUUID()}`,
    subject: "Question", bodyText: "Can we talk about customs software?", sentAt: new Date(),
  });
  await db.update(crmRecords).set({ ownerUserId }).where(eq(crmRecords.id, record.id));
  return record.id;
}
const draftRow = async (id: string) => (await db.select().from(crmDrafts).where(eq(crmDrafts.id, id)))[0]!;
const approval = async (draftId: string) => (await db.select().from(crmDraftApprovals).where(eq(crmDraftApprovals.draftId, draftId)).orderBy(desc(crmDraftApprovals.createdAt)).limit(1))[0]!;
const rewriteInput = (over: Record<string, unknown> = {}) => parseRewriteInput({ tool: "rewrite", text: BODY, channel: "email", ...over });

let foreignRecord = "";
await runInOrganization(org!.id, async () => {
  await ensureCrmDefaults();
  await db.insert(mailboxes).values({ organizationId: org!.id, emailAddress: MAILBOX, displayName: "Sales", status: "connected" });

  let plain = "";
  await check("no profile, no mode: the prompt has no style section", async () => {
    await generateFallbackDraft(await newLead(owner!.id), { complete: drafting });
    plain = told;
    assert(!plain.includes("sets style only"));
  });

  await saveWritingProfile(owner!.id, { ...EMPTY_WRITING_PROFILE, tone: "OWNER-TONE", signOff: "OWNER-CLOSING", defaultMode: "brief", examples: ["OWNER-EXAMPLE"] });
  await saveWritingProfile(colleague!.id, { ...EMPTY_WRITING_PROFILE, tone: "COLLEAGUE-TONE" });
  await saveWritingProfile(former!.id, { ...EMPTY_WRITING_PROFILE, tone: "FORMER-TONE" });
  await db.delete(members).where(eq(members.userId, former!.id));

  await check("a draft follows the lead owner's style and usual mode, added after today's prompt", async () => {
    await generateFallbackDraft(await newLead(owner!.id), { complete: drafting });
    assert(told.startsWith(plain));
    for (const part of ["OWNER-TONE", "OWNER-CLOSING", "OWNER-EXAMPLE", "Brief:"]) assert(told.includes(part), part);
    assert(!told.includes("COLLEAGUE-TONE"));
  });

  await check("a colleague's rewrite of an owned lead still uses the owner's style; a mode works without feedback", async () => {
    const draft = await generateFallbackDraft(await newLead(owner!.id), { complete: drafting });
    await regenerateDraft(draft!.id, { complete: drafting }, null, { mode: "diplomatic", userId: colleague!.id });
    assert(told.includes("OWNER-TONE") && !told.includes("COLLEAGUE-TONE"));
    assert(told.includes("Diplomatic:") && !told.includes("Brief:"));
  });

  await check("nobody owns the lead: the worker uses no style, a person who asks gets their own", async () => {
    const draft = await generateFallbackDraft(await newLead(null), { complete: drafting });
    assert.equal(told, plain);
    await regenerateDraft(draft!.id, { complete: drafting }, "Shorter", { userId: colleague!.id });
    assert(told.includes("COLLEAGUE-TONE"));
    await regenerateDraft(draft!.id, { complete: drafting }, "Shorter");
    assert(!told.includes("sets style only"), "a reviewer's note through approvals brings no style of its own");
  });

  await check("someone who left the organization no longer sets the style", async () => {
    await generateFallbackDraft(await newLead(former!.id), { complete: drafting });
    assert(!told.includes("FORMER-TONE"));
  });

  await updateCrmAiInstructions({ draftInstructions: [{ id: "one", title: "Rules", content: "ORG-RULE" }] });

  await check("a rewrite uses the asker's style, the organization's rules and the lead's message", async () => {
    const recordId = await newLead(owner!.id);
    const versions = await rewriteText(rewriteInput({ recordId, mode: "persuasive", brief: "Mention Mumbai" }), colleague!.id, { complete: answering(BODY.replace("Hi", "Hello")) });
    assert.equal(versions.length, 1);
    assert.equal(versions[0]!.subject, null, "a reply's subject is left alone");
    for (const part of ["COLLEAGUE-TONE", "ORG-RULE", "Persuasive:", "Task: rewrite"]) assert(asked!.systemPrompt.includes(part), part);
    assert(!asked!.systemPrompt.includes("OWNER-TONE"));
    for (const part of ["customs software", "Mention Mumbai"]) assert(asked!.userPrompt.includes(part), part);
  });

  await check("fixing grammar brings no style, rules or thread", async () => {
    await rewriteText(rewriteInput({ tool: "grammar", mode: "persuasive", recordId: await newLead(owner!.id) }), owner!.id, { complete: answering(BODY) });
    for (const part of ["OWNER-TONE", "ORG-RULE", "Persuasive:"]) assert(!asked!.systemPrompt.includes(part), part);
    assert(!asked!.userPrompt.includes("customs software"));
  });

  await check("three options come back, and three identical ones are refused", async () => {
    const three = await rewriteText(rewriteInput({ options: 3 }), owner!.id, { complete: answering(`${BODY} A`, `${BODY} B`, `${BODY} C`) });
    assert.equal(three.length, 3);
    await assert.rejects(() => rewriteText(rewriteInput({ options: 3 }), owner!.id, { complete: answering(BODY, BODY, BODY) }), /could not finish/);
  });

  await check("a version that loses the booking link or adds a link never reaches the person", async () => {
    await assert.rejects(() => rewriteText(rewriteInput(), owner!.id, { complete: answering("Book a time with us on Tuesday at 15:30.") }), /Your text is unchanged/);
    await assert.rejects(() => rewriteText(rewriteInput(), owner!.id, { complete: answering(`${BODY} https://evil.test`) }), /Your text is unchanged/);
  });

  await check("without an AI key the person is told where to connect one", async () => {
    await assert.rejects(() => rewriteText(rewriteInput(), owner!.id), /not set up yet.*Settings → AI provider/);
  });

  await db.insert(channelSettings).values({ organizationId: org!.id, channel: "general", values: { approvalRequired: true } })
    .onConflictDoUpdate({ target: [channelSettings.organizationId, channelSettings.channel], set: { values: { approvalRequired: true } } });

  await check("a rewrite leaves the draft and its open approval alone; saving the version is an ordinary edit that cancels it", async () => {
    const recordId = await newLead(owner!.id);
    const draft = (await generateFallbackDraft(recordId, { complete: drafting }))!;
    const requested = await sendOrRequestApproval({
      draftId: draft.id, revision: draft.revision, idempotencyKey: `e2e-${crypto.randomUUID()}`, requestId: crypto.randomUUID(),
      sender: { kind: "person", userId: owner!.id, name: "Owner", canReview: false },
    });
    assert(requested.approval);
    const before = await draftRow(draft.id);
    const eventsBefore = (await db.select().from(crmEvents).where(eq(crmEvents.crmRecordId, recordId))).length;
    const [version] = await rewriteText(rewriteInput({ recordId }), owner!.id, { complete: answering(BODY.replace("Hi", "Dear")) });
    assert.deepEqual(await draftRow(draft.id), before);
    assert.equal((await approval(draft.id)).status, "pending");
    assert.equal((await db.select().from(crmEvents).where(eq(crmEvents.crmRecordId, recordId))).length, eventsBefore);

    await updateDraft({ draftId: draft.id, revision: before.revision, bodyText: version!.text });
    const after = await draftRow(draft.id);
    assert.equal(after.editedBodyText, version!.text);
    assert.equal(after.aiBodyText, BODY, "what the AI first wrote is kept");
    assert.equal((await approval(draft.id)).status, "cancelled");
    foreignRecord = recordId;
  });

  await check("an empty profile is removed", async () => {
    await saveWritingProfile(colleague!.id, EMPTY_WRITING_PROFILE);
    assert.equal(await loadWritingProfile(colleague!.id), null);
  });
});

await runInOrganization(other!.id, async () => {
  await check("another organization sees neither the profile nor the lead", async () => {
    assert.equal(await loadWritingProfile(owner!.id), null, "the same person has a separate profile in each organization");
    await assert.rejects(() => rewriteText(rewriteInput({ recordId: foreignRecord }), owner!.id, { complete: answering(BODY) }), /not found/i);
  });
});

console.log(`\n${passed} checks passed`);
process.exit(0);
