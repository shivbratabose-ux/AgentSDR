/**
 * End-to-end check of "Follow up later": on the day, the job that runs every
 * five minutes has the AI write the follow-up from the rep's note.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/due-follow-ups.ts
 *
 * Runs the real job (`runDueFollowUpDrafts`) against a disposable database
 * with the live schema; only the AI's answer is fake. Refuses to run unless
 * DATABASE_URL points at localhost.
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
const { runInOrganization } = await import("@/lib/tenancy/scope");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { ingestInboundReply } = await import("@/lib/crm/conversations");
const { regenerateDraft } = await import("@/lib/crm/drafts");
const { runDueFollowUpDrafts } = await import("@/lib/crm/dueFollowUpDrafts");
const { scheduleFollowUpOn } = await import("@/lib/crm/operations");
const { crmDrafts, crmRecords } = await import("@/lib/crm/schema");
type DraftCompletion = import("@/lib/crm/ai/draft").DraftCompletion;

const token = crypto.randomUUID().slice(0, 8);
const HOUR = 3_600_000;
const NOTE = "Budget is approved in January: send the prices";
let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

const [org] = await db.insert(organizations).values({ name: "Follow-ups E2E", slug: `follow-ups-${token}` }).returning();

const prompts: string[] = [];
const writes: DraftCompletion = async (input) => {
  prompts.push(input.userPrompt);
  return { text: JSON.stringify({ subject: "Re: Question", bodyText: "Hello, here are the prices.", bodyHtml: null, addressTo: null }), provider: "fake", model: "fake/writer", request: {}, response: {} };
};
const breaks: DraftCompletion = async () => { throw new Error("The AI is down"); };

async function scheduledLead() {
  const suffix = crypto.randomUUID().slice(0, 8);
  const [lead] = await db.insert(people).values({ organizationId: org!.id, email: `lead-${suffix}@lead.test`, fullName: "Asha Menon", source: "follow-ups-e2e" }).returning();
  const { record } = await ingestInboundReply({
    personId: lead!.id, channel: "email", accountRef: `sales-${token}@e2e.test`, providerThreadId: `thread-${suffix}`, idempotencyKey: `in-${suffix}`,
    providerMessageId: `pm-${suffix}`, subject: "Question", bodyText: "Not now, please ask again later.", sentAt: new Date(),
  });
  const at = new Date(Date.now() + 24 * HOUR);
  await scheduleFollowUpOn({ recordId: record.id, at, note: NOTE });
  return { recordId: record.id, at, onTheDay: new Date(at.getTime() + HOUR) };
}
const recordOf = async (id: string) => (await db.select().from(crmRecords).where(eq(crmRecords.id, id)))[0]!;
const draftsOf = (id: string) => db.select().from(crmDrafts).where(eq(crmDrafts.crmRecordId, id)).orderBy(desc(crmDrafts.createdAt));
const inOrgScope = <T>(fn: () => Promise<T>) => runInOrganization(org!.id, fn);

await inOrgScope(ensureCrmDefaults);

const first = await inOrgScope(scheduledLead);
await check("nothing is written before the day", async () => {
  const summary = await runDueFollowUpDrafts({ complete: writes });
  assert.equal(summary.drafted + summary.failed, 0);
  assert.equal((await draftsOf(first.recordId)).length, 0);
});

await check("on the day the AI writes it from the note, for a person to review", async () => {
  const summary = await runDueFollowUpDrafts({ now: first.onTheDay, complete: writes });
  assert.deepEqual([summary.drafted, summary.failed], [1, 0]);
  assert.match(prompts.at(-1)!, new RegExp(NOTE));
  assert.match(prompts.at(-1)!, /"stepType": "follow_up"/);
  const [draft] = await draftsOf(first.recordId);
  assert.equal(draft!.status, "awaiting_review");
  assert.equal(draft!.aiBodyText, "Hello, here are the prices.");
  assert.equal(draft!.autoSendAt, null, "never sent on its own");
  assert.equal((await recordOf(first.recordId)).workflowState, "action_required");
});

await check("running again writes nothing more", async () => {
  const summary = await runDueFollowUpDrafts({ now: first.onTheDay, complete: writes });
  assert.equal(summary.drafted, 0);
  assert.equal((await draftsOf(first.recordId)).length, 1);
});

await check("regenerating it keeps the note as the brief, with or without feedback", async () => {
  const [draft] = await draftsOf(first.recordId);
  for (const feedback of [null, "Shorter"]) {
    const again = await inOrgScope(() => regenerateDraft(draft!.id, { complete: writes }, feedback));
    assert.equal(again.id, draft!.id);
    assert.equal(again.status, "awaiting_review");
    assert.match(prompts.at(-1)!, new RegExp(NOTE));
    assert.match(prompts.at(-1)!, /"stepType": "follow_up"/);
    assert.doesNotMatch(prompts.at(-1)!, /No reply playbook/);
  }
});

await check("when the AI fails, the lead stays a plain due follow-up and is not retried", async () => {
  const lead = await inOrgScope(scheduledLead);
  const summary = await runDueFollowUpDrafts({ now: lead.onTheDay, complete: breaks });
  assert.equal(summary.failed, 1);
  const record = await recordOf(lead.recordId);
  assert.equal(record.workflowState, "waiting");
  assert.equal(record.nextActionAt?.getTime(), lead.at.getTime());
  assert.equal((await db.select().from(crmDrafts).where(and(eq(crmDrafts.crmRecordId, lead.recordId), eq(crmDrafts.status, "discarded")))).length, 1);
  assert.equal((await runDueFollowUpDrafts({ now: lead.onTheDay, complete: writes })).drafted, 0);
});

console.log(`\n${passed} checks passed`);
process.exit(0);
