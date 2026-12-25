/**
 * End-to-end check of Microsoft 365 mail against a pretend Microsoft: sign-in
 * and Graph are answered in memory, so nothing leaves this machine. Covers
 * saving the connection, adding a mailbox, a campaign send, replies (in a
 * conversation Exchange renamed too), a bounce, a repeated read, a CRM reply
 * with Cc/Bcc, failures of every kind, settling an unsettled send, and an
 * organization with both providers.
 *
 *   DATABASE_URL=postgres://postgres@127.0.0.1:55432/agentsdr_e2e DATABASE_SSL=disable \
 *     bun run --conditions=react-server scripts/e2e/microsoft-mail.ts
 *
 * Creates its own organizations and disables every other mailbox in that
 * database; refuses any DATABASE_URL that is not localhost.
 * What it cannot show is how the real Exchange threads and rewrites headers.
 */
import assert from "node:assert/strict";
import { and, eq, inArray } from "drizzle-orm";

if (!/@(localhost|127\.0\.0\.1)[:/]/.test(process.env.DATABASE_URL ?? "")) {
  console.error("Refusing to run: DATABASE_URL must point at a local, disposable database.");
  process.exit(1);
}
for (const name of ["PAUSE_EMAIL_OUTBOUND", "PAUSE_CRM_AUTOSEND", "PEOPLE_MIGRATION_MODE"]) process.env[name] = "false";

const { db } = await import("@/lib/db");
const { organizations } = await import("@/lib/auth/schema");
const { people } = await import("@/lib/leads/schema");
const { inboundEvents } = await import("@/lib/inbox/schema");
const { gridProviders, gridProviderCredentials } = await import("@/lib/grid/schema");
const { encryptIntegrationCredentials } = await import("@/lib/integrations/credentials");
const { mailboxes, outreachCampaigns, outreachLeads, outreachEmails, outreachMailboxQueue, suppressionList } = await import("@/lib/outreach/schema");
const { crmConversations } = await import("@/lib/crm/schema");
const { buildMailboxQueues } = await import("@/lib/outreach/buildQueue");
const { runSchedulerTick } = await import("@/lib/outreach/scheduler");
const { reconcileUnsettledSends } = await import("@/lib/outreach/sendReconcile");
const { syncOutlookInboxes } = await import("@/lib/outreach/outlookInbox");
const { connectMailbox, retestMailbox } = await import("@/lib/outreach/mailboxes");
const { savePlatformIntegration } = await import("@/lib/platform/credentials");
const { sendThroughCrmProvider } = await import("@/lib/crm/send");
const { ensureCrmDefaults } = await import("@/lib/crm/defaults");
const { runInOrganization, currentOrganizationId } = await import("@/lib/tenancy/scope");

const token = crypto.randomUUID().slice(0, 8);
const MINUTE = 60_000;
const ALWAYS = {
  timezone: "UTC",
  days: Object.fromEntries(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"].map((day) => [day, { enabled: true, from: "00:00", to: "23:59" }])),
};

let passed = 0;
async function check(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

// ── The pretend Microsoft ────────────────────────────────────────────────
type Header = { name: string; value: string };
type Stored = {
  mailbox: string; folder: "inbox" | "drafts" | "sentitems"; id: string; isDraft: boolean; mime: string; subject: string;
  from: string; to: string[]; cc: string[]; bcc: string[]; conversationId: string; internetMessageId: string;
  internetMessageHeaders: Header[]; receivedDateTime: string; sentDateTime: string; createdDateTime: string; body: string;
};
const exchange = {
  secret: "test-secret",
  addresses: new Set<string>(),
  messages: [] as Stored[],
  /** What the next calls of a kind do instead of working. */
  fail: null as null | { on: "draft" | "send"; status: number; code: string; afterSending?: boolean; dropped?: boolean },
};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const refuse = (status: number, code: string) => json(status, { error: { code, message: `${code} from the test server` } });

function parseMime(mime: string) {
  const headers: Header[] = [];
  for (const line of mime.split(/\r?\n\r?\n/)[0]!.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.push({ name: line.slice(0, colon), value: line.slice(colon + 1).trim() });
  }
  const get = (name: string) => headers.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? "";
  const list = (name: string) => get(name).match(/[^\s<>,;"]+@[^\s<>,;"]+/g) ?? [];
  return { headers, get, list };
}

const asGraph = (m: Stored) => ({
  id: m.id, isDraft: m.isDraft, subject: m.subject, conversationId: m.conversationId, internetMessageId: m.internetMessageId,
  internetMessageHeaders: m.internetMessageHeaders, receivedDateTime: m.receivedDateTime, sentDateTime: m.sentDateTime,
  from: { emailAddress: { address: m.from, name: m.from } },
  toRecipients: m.to.map((address) => ({ emailAddress: { address, name: address } })),
  ccRecipients: m.cc.map((address) => ({ emailAddress: { address, name: address } })),
  replyTo: [], body: { contentType: "text", content: m.body },
});

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
  const method = init?.method ?? "GET";
  if (url.host === "login.microsoftonline.com") {
    const secret = new URLSearchParams(String(init?.body)).get("client_secret");
    if (secret !== exchange.secret) return json(401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." });
    return json(200, { access_token: "test-token", expires_in: 3600 });
  }
  assert.equal(url.host, "graph.microsoft.com", `unexpected call to ${url.host}`);
  const headers = new Headers(init?.headers);
  assert.equal(headers.get("authorization"), "Bearer test-token");
  assert.match(headers.get("prefer") ?? "", /IdType="ImmutableId"/);

  const [, , , rawAddress, ...rest] = url.pathname.split("/");
  const mailbox = decodeURIComponent(rawAddress!);
  if (!exchange.addresses.has(mailbox)) return refuse(404, "ErrorInvalidUser");
  const own = exchange.messages.filter((m) => m.mailbox === mailbox);

  if (rest[0] === "mailFolders" && rest.length === 2) return json(200, { id: rest[1] });
  if (rest[0] === "mailFolders") {
    const conditions = [...(url.searchParams.get("$filter") ?? "").matchAll(/(\w+) (ge|le) (\S+)/g)];
    assert(conditions.length > 0, "a folder is always read for a time range");
    const rows = own
      .filter((m) => m.folder === rest[1])
      .filter((m) => conditions.every(([, field, op, value]) => {
        const time = Date.parse(m[field as "receivedDateTime"]);
        return op === "ge" ? time >= Date.parse(value!) : time <= Date.parse(value!);
      }))
      .sort((a, b) => a.receivedDateTime.localeCompare(b.receivedDateTime));
    // Two to a page, so paging is exercised.
    const skip = Number(url.searchParams.get("$skip") ?? 0);
    const next = new URL(url);
    next.searchParams.set("$skip", String(skip + 2));
    return json(200, { value: rows.slice(skip, skip + 2).map(asGraph), ...(rows.length > skip + 2 ? { "@odata.nextLink": next.href } : {}) });
  }

  assert.equal(rest[0], "messages");
  if (method === "POST" && rest.length === 1) {
    if (exchange.fail?.on === "draft") return refuse(exchange.fail.status, exchange.fail.code);
    assert.equal(headers.get("content-type"), "text/plain");
    const mime = Buffer.from(String(init?.body), "base64").toString("utf8");
    const { headers: mimeHeaders, get, list } = parseMime(mime);
    const now = new Date().toISOString();
    const draft: Stored = {
      mailbox, folder: "drafts", id: `id/${crypto.randomUUID()}==`, isDraft: true, mime, subject: get("Subject"), from: mailbox,
      to: list("To"), cc: list("Cc"), bcc: list("Bcc"), conversationId: `conv-${crypto.randomUUID()}`,
      internetMessageId: `<draft-${crypto.randomUUID()}@exchange.test>`, internetMessageHeaders: mimeHeaders,
      receivedDateTime: now, sentDateTime: now, createdDateTime: now, body: mime,
    };
    exchange.messages.push(draft);
    return json(201, asGraph(draft));
  }
  const message = own.find((m) => m.id === decodeURIComponent(rest[1]!));
  if (!message) return refuse(404, "ErrorItemNotFound");
  if (method === "DELETE") {
    exchange.messages.splice(exchange.messages.indexOf(message), 1);
    return new Response(null, { status: 204 });
  }
  if (method === "POST" && rest[2] === "send") {
    const fail = exchange.fail?.on === "send" ? exchange.fail : null;
    if (!fail || fail.afterSending) {
      // Exchange gives the message its final Message-ID as it goes out.
      Object.assign(message, { folder: "sentitems", isDraft: false, internetMessageId: `<sent-${crypto.randomUUID()}@exchange.test>`, sentDateTime: new Date().toISOString() });
    }
    if (fail?.dropped) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    return fail ? refuse(fail.status, fail.code) : new Response(null, { status: 202 });
  }
  return json(200, asGraph(message));
}) as typeof fetch;

function deliver(mailbox: string, from: string, body: string, extra: Partial<Stored> = {}) {
  const now = new Date().toISOString();
  const message: Stored = {
    mailbox, folder: "inbox", id: `in/${crypto.randomUUID()}`, isDraft: false, mime: "", subject: "Re: Hello", from, to: [mailbox], cc: [], bcc: [],
    conversationId: `conv-${crypto.randomUUID()}`, internetMessageId: `<in-${crypto.randomUUID()}@lead.test>`, internetMessageHeaders: [],
    receivedDateTime: now, sentDateTime: now, createdDateTime: now, body, ...extra,
  };
  exchange.messages.push(message);
  return message;
}

// ── Fixtures ─────────────────────────────────────────────────────────────
async function newOrganization(label: string) {
  const [org] = await db.insert(organizations).values({ name: `Microsoft e2e ${label} ${token}`, slug: `microsoft-e2e-${label}-${token}` }).returning();
  return org!.id;
}
const CONNECTION = { tenantId: "Contoso.onmicrosoft.com", clientId: "00000000-0000-0000-0000-000000000001", clientSecret: "test-secret" };

async function newCampaign(mailboxId: string) {
  const [row] = await db.insert(outreachCampaigns).values({
    organizationId: currentOrganizationId(), name: `Campaign ${crypto.randomUUID()}`, status: "active", mailboxIds: [mailboxId],
    sequence: [
      { stepNumber: 1, subject: "Hello {{firstName}}", body: "First email", waitDays: 0 },
      { stepNumber: 2, subject: "", body: "Follow-up", waitDays: 2 },
    ],
  }).returning();
  return row!.id;
}
async function newLead(campaignId: string, name: string) {
  const email = `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 6)}@lead.test`;
  const [person] = await db.insert(people).values({ organizationId: currentOrganizationId(), email, firstName: name, fullName: name, source: "microsoft-e2e" }).returning();
  const [lead] = await db.insert(outreachLeads).values({ campaignId, personId: person!.id }).returning();
  return { id: lead!.id, email, personId: person!.id };
}
const emailsOf = (leadId: string) => db.select().from(outreachEmails).where(eq(outreachEmails.leadId, leadId)).orderBy(outreachEmails.stepNumber);
const leadRow = async (id: string) => (await db.select().from(outreachLeads).where(eq(outreachLeads.id, id)))[0]!;
const mailboxRow = async (id: string) => (await db.select().from(mailboxes).where(eq(mailboxes.id, id)))[0]!;
const freeTurn = (id: string) => db.update(mailboxes).set({ nextEmailTime: null }).where(eq(mailboxes.id, id));
/** Builds the queue and sends one email from the mailbox. */
async function sendNow(mailboxId: string) {
  await freeTurn(mailboxId);
  await buildMailboxQueues({ organizationIds: [currentOrganizationId()] });
  return runSchedulerTick();
}

const rep = `rep-${token}@contoso.test`;
exchange.addresses.add(rep);
// The jobs below work every organization; an earlier run's must not take part.
await db.delete(outreachMailboxQueue);
await db.update(mailboxes).set({ status: "disabled" });
const orgId = await newOrganization("main");
await runInOrganization(orgId, async () => {
  await ensureCrmDefaults();
  let mailboxId = "";

  console.log("Connecting");
  await check("a wrong secret or a shared directory is refused before anything is saved", async () => {
    await assert.rejects(savePlatformIntegration("microsoft", { ...CONNECTION, clientSecret: "wrong" }), /secret's Value/);
    await assert.rejects(savePlatformIntegration("microsoft", { ...CONNECTION, tenantId: "common" }), /tenant/i);
    await savePlatformIntegration("microsoft", CONNECTION);
  });
  await check("the only connected provider is used for a new mailbox, and an unknown address fails its test", async () => {
    const added = await connectMailbox({ emailAddress: rep });
    assert(added.ok, JSON.stringify(added));
    mailboxId = added.mailboxId;
    await db.update(mailboxes).set({ workingHours: ALWAYS as never, dailySendLimit: 100 }).where(eq(mailboxes.id, mailboxId));
    const row = await mailboxRow(mailboxId);
    assert.equal(row.provider, "microsoft");
    assert(row.lastHistoryId?.startsWith("20"));
    const missing = await connectMailbox({ emailAddress: `nobody-${token}@contoso.test` });
    assert(!missing.ok && /no mailbox/.test(missing.error));
  });
  await check("testing again does not jump past unread replies", async () => {
    const before = (await mailboxRow(mailboxId)).lastHistoryId;
    await retestMailbox(mailboxId);
    assert.equal((await mailboxRow(mailboxId)).lastHistoryId, before);
  });

  console.log("Sending and replies");
  const campaignId = await newCampaign(mailboxId);
  const ann = await newLead(campaignId, "Ann");
  await check("a campaign email goes out through Microsoft, with its final Message-ID stored", async () => {
    await sendNow(mailboxId);
    const [email] = await emailsOf(ann.id);
    const sent = exchange.messages.find((m) => m.folder === "sentitems")!;
    assert.equal(email!.status, "sent");
    assert.deepEqual(sent.to, [ann.email]);
    assert.equal(email!.gmailMessageId, sent.id);
    assert.equal(email!.messageId, sent.internetMessageId);
    assert.equal(email!.threadId, sent.conversationId);
    assert(sent.internetMessageHeaders.some((h) => h.name.toLowerCase() === "x-agentsdr-send-id" && h.value === email!.id));
  });
  await check("the next step names the first one in In-Reply-To and keeps the thread", async () => {
    const bob = await newLead(campaignId, "Bob");
    await sendNow(mailboxId);
    await db.update(outreachLeads).set({ nextSendAt: new Date(Date.now() - MINUTE) }).where(eq(outreachLeads.id, bob.id));
    await sendNow(mailboxId);
    const [first, second] = await emailsOf(bob.id);
    assert.equal(second?.status, "sent");
    assert.equal(second!.threadId, first!.threadId);
    const sent = exchange.messages.find((m) => m.id === second!.gmailMessageId)!;
    assert(sent.internetMessageHeaders.some((h) => h.name === "In-Reply-To" && h.value === first!.messageId));
  });
  await check("a reply Exchange put in another conversation still joins its thread and stops the sequence", async () => {
    const [email] = await emailsOf(ann.id);
    deliver(rep, ann.email, "Yes, let's talk", { internetMessageHeaders: [{ name: "In-Reply-To", value: email!.messageId! }] });
    const summary = await syncOutlookInboxes();
    assert.equal(summary.failed, 0);
    const [conversation] = await db.select().from(crmConversations).where(eq(crmConversations.personId, ann.personId));
    assert.equal(conversation?.providerThreadId, email!.threadId);
    assert(!["initial_sent", "in_follow_up", "pending"].includes((await leadRow(ann.id)).sequenceStatus));
  });
  await check("a colleague answering on the lead's thread is filed with the lead", async () => {
    const [email] = await emailsOf(ann.id);
    deliver(rep, `boss-${token}@lead.test`, "Looping in", { internetMessageHeaders: [{ name: "References", value: email!.messageId! }] });
    await syncOutlookInboxes();
    const conversations = await db.select().from(crmConversations).where(eq(crmConversations.providerThreadId, email!.threadId!));
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0]!.personId, ann.personId);
  });
  await check("reading again handles nothing twice, and several pages arrive in one read", async () => {
    const events = () => db.$count(inboundEvents, and(eq(inboundEvents.organizationId, orgId), eq(inboundEvents.source, "outlook")));
    const before = await events();
    await syncOutlookInboxes();
    assert.equal(await events(), before);
    for (let i = 0; i < 5; i += 1) deliver(rep, `stranger-${i}-${token}@else.test`, `Hi ${i}`);
    await syncOutlookInboxes();
    assert.equal(await events(), before + 5);
  });
  await check("a message that fails is tried again without holding back the others", async () => {
    const bad = deliver(rep, `bad-${token}@else.test`, "fails once");
    const good = deliver(rep, `good-${token}@else.test`, "fine");
    const { ingestGmailReply } = await import("@/lib/outreach/replyBridge");
    const seen: string[] = [];
    const failing: typeof ingestGmailReply = async (address, msg, log) => {
      seen.push(msg.gmailMessageId);
      if (msg.gmailMessageId === bad.id) throw new Error("database away");
      return ingestGmailReply(address, msg, log);
    };
    assert.equal((await syncOutlookInboxes({ ingest: failing })).failed, 1);
    assert(seen.includes(good.id));
    assert.match((await mailboxRow(mailboxId)).lastError ?? "", /sync incomplete/);
    seen.length = 0;
    await syncOutlookInboxes({ ingest: async (address, msg, log) => { seen.push(msg.gmailMessageId); return ingestGmailReply(address, msg, log); } });
    assert.deepEqual(seen, [bad.id]);
    assert.equal((await mailboxRow(mailboxId)).lastError, null);
  });
  await check("a Microsoft delivery report suppresses the address", async () => {
    const gone = await newLead(campaignId, "Gone");
    deliver(rep, "MicrosoftExchange329e71ec88ae4615bbc36ab6ce41109e@contoso.test", `Your message to ${gone.email}<mailto:${gone.email}> couldn't be delivered.`, { subject: "Undeliverable: Hello" });
    await syncOutlookInboxes();
    const rows = await db.select().from(suppressionList).where(and(eq(suppressionList.organizationId, orgId), eq(suppressionList.email, gone.email)));
    assert.equal(rows[0]?.reason, "bounced");
  });
  await check("a CRM reply goes out through Microsoft with Cc, Bcc and the thread's headers", async () => {
    const [email] = await emailsOf(ann.id);
    const result = await sendThroughCrmProvider({
      channel: "email", accountRef: rep, providerThreadId: email!.threadId, providerContactId: ann.email, recipientEmail: ann.email, recipientPhone: null,
      subject: "Re: Hello", bodyText: "Tuesday works", bodyHtml: null, inReplyTo: email!.messageId, references: [email!.messageId!],
      ccEmails: ["cc@lead.test"], bccEmails: ["bcc@contoso.test"],
    });
    assert.equal(result.provider, "outlook");
    assert.equal(result.providerThreadId, email!.threadId);
    const sent = exchange.messages.find((m) => m.id === result.providerMessageId)!;
    assert.deepEqual([sent.cc, sent.bcc], [["cc@lead.test"], ["bcc@contoso.test"]]);
    assert(sent.internetMessageHeaders.some((h) => h.name === "References" && h.value.includes(email!.messageId!)));
  });

  console.log("Failures");
  const drafts = () => exchange.messages.filter((m) => m.folder === "drafts").length;
  await check("a refused app rests the mailbox and does not count against the lead", async () => {
    const lead = await newLead(campaignId, "Refused");
    exchange.fail = { on: "draft", status: 403, code: "ErrorAccessDenied" };
    await sendNow(mailboxId);
    exchange.fail = null;
    assert.equal((await leadRow(lead.id)).sequenceStatus, "pending");
    assert((await mailboxRow(mailboxId)).nextEmailTime! > new Date(Date.now() + 20 * MINUTE));
    await sendNow(mailboxId);
    assert.equal((await emailsOf(lead.id))[0]?.status, "sent");
  });
  await check("a throttled send is tried again and leaves no draft behind", async () => {
    const lead = await newLead(campaignId, "Throttled");
    exchange.fail = { on: "send", status: 429, code: "ApplicationThrottled" };
    await sendNow(mailboxId);
    exchange.fail = null;
    assert.equal((await emailsOf(lead.id))[0]?.status, "failed");
    assert.equal(drafts(), 0);
    await sendNow(mailboxId);
    assert.equal((await emailsOf(lead.id))[0]?.status, "sent");
  });
  for (const [label, fail] of [
    ["a 503", { on: "send", status: 503, code: "ServiceUnavailable" }],
    ["a dropped connection", { on: "send", status: 0, code: "", dropped: true }],
  ] as const) {
    await check(`${label} while sending is settled from Sent Items: found there, or sent again`, async () => {
      const later = { now: new Date(Date.now() + 20 * MINUTE) };
      const copies = (email: string) => exchange.messages.filter((m) => m.folder === "sentitems" && m.to.includes(email)).length;
      const arrived = await newLead(campaignId, "Arrived");
      exchange.fail = { ...fail, afterSending: true };
      await sendNow(mailboxId);
      assert.equal((await emailsOf(arrived.id))[0]?.status, "scheduled");
      exchange.fail = null;
      await reconcileUnsettledSends(later);
      assert.equal((await emailsOf(arrived.id))[0]?.status, "sent");
      await sendNow(mailboxId);
      assert.equal(copies(arrived.email), 1);

      const lost = await newLead(campaignId, "Lost");
      exchange.fail = { ...fail };
      await sendNow(mailboxId);
      exchange.fail = null;
      assert.equal(drafts(), 1);
      await reconcileUnsettledSends(later);
      assert.equal(drafts(), 0);
      await sendNow(mailboxId);
      assert.equal((await emailsOf(lost.id))[0]?.status, "sent");
      assert.equal(copies(lost.email), 1);
    });
  }
});

console.log("Both providers");
const mixedId = await newOrganization("mixed");
await runInOrganization(mixedId, async () => {
  const outlook = `mixed-${token}@contoso.test`;
  exchange.addresses.add(outlook);
  await savePlatformIntegration("microsoft", CONNECTION);
  const added = await connectMailbox({ emailAddress: outlook, provider: "microsoft" });
  assert(added.ok);
  const [gmailBox] = await db.insert(mailboxes).values({ organizationId: mixedId, emailAddress: `gmail-${token}@send.test`, status: "connected", workingHours: ALWAYS as never }).returning();
  await db.update(mailboxes).set({ workingHours: ALWAYS as never }).where(eq(mailboxes.id, added.mailboxId));
  const queued = async () => (await db.select({ id: outreachMailboxQueue.mailboxId }).from(outreachMailboxQueue)
    .where(inArray(outreachMailboxQueue.mailboxId, [gmailBox!.id, added.mailboxId]))).map((r) => r.id);

  await check("an existing mailbox stays on Google", async () => assert.equal(gmailBox!.provider, "google"));
  await check("with Google not connected, new leads only go to the Microsoft mailbox", async () => {
    const [campaign] = await db.insert(outreachCampaigns).values({
      organizationId: mixedId, name: "Mixed", status: "active", sequence: [{ stepNumber: 1, subject: "Hi", body: "Hi", waitDays: 0 }],
    }).returning();
    for (const name of ["One", "Two", "Three", "Four"]) await newLead(campaign!.id, name);
    await buildMailboxQueues({ organizationIds: [mixedId] });
    assert.deepEqual(await queued(), Array(4).fill(added.mailboxId));
  });
  await check("with Google connected too, both get leads, and only the Microsoft ones reach Microsoft", async () => {
    const [provider] = await db.insert(gridProviders).values({ organizationId: mixedId, key: "platform-google", name: "google", enabled: true }).returning();
    await db.insert(gridProviderCredentials).values({ providerId: provider!.id, encryptedPayload: encryptIntegrationCredentials({ clientEmail: "x@e2e.test", privateKey: "not a key", gmailWatchTopic: "" }) });
    // Written past savePlatformIntegration (it would ask Google), so its 30-second cache has to run out.
    await new Promise((resolve) => setTimeout(resolve, 31_000));
    await buildMailboxQueues({ organizationIds: [mixedId] });
    assert.deepEqual(new Set(await queued()), new Set([gmailBox!.id, added.mailboxId]));
    const before = exchange.messages.length;
    await runSchedulerTick();
    assert.equal(exchange.messages.length, before + 1);
    assert.equal(exchange.messages.at(-1)!.mailbox, outlook);
  });
});

console.log(`\n${passed} checks passed.`);
process.exit(0);
