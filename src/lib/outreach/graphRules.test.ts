import { describe, expect, test } from "bun:test";
import { GraphError, explainSignInError, normalizeTenantId, requestGraphToken } from "@/lib/platform/microsoft";
import { matchSentMessage, parseInboxCursor, toInboundMessage, type GraphMessage } from "./graphRules";
import { classifySendError, EmailSendError } from "./sendErrors";

const HEADER = "X-AgentSDR-Send-Id";
const at = (address: string, name = address) => ({ emailAddress: { address, name } });

describe("the Microsoft directory", () => {
  test("takes an id or a domain, never a shared endpoint or a path", () => {
    expect(normalizeTenantId(" 00000000-0000-0000-0000-00000000000A ")).toBe("00000000-0000-0000-0000-00000000000a");
    expect(normalizeTenantId("contoso.onmicrosoft.com")).toBe("contoso.onmicrosoft.com");
    for (const bad of ["common", "organizations", "", "contoso.com/../x", "a b.com"]) expect(() => normalizeTenantId(bad)).toThrow();
  });

  test("known sign-in refusals say what to do", () => {
    expect(explainSignInError("AADSTS7000215: Invalid client secret provided.")).toContain("Value");
    expect(explainSignInError("AADSTS7000222: The provided client secret keys are expired.")).toContain("expired");
    expect(explainSignInError("AADSTS1: other")).toBeNull();
  });
});

describe("toInboundMessage", () => {
  test("maps addresses, thread and reference headers", () => {
    const message = toInboundMessage({
      id: "immutable-1",
      subject: "RE: Hello",
      from: at("Lead@Example.com", "Lead Person"),
      toRecipients: [at("rep@contoso.com")],
      ccRecipients: [at("Boss@example.com", "Boss")],
      conversationId: "conv",
      internetMessageId: "<reply@example.com>",
      internetMessageHeaders: [{ name: "in-reply-to", value: "<b@x>" }, { name: "References", value: "<a@x>\r\n <b@x>" }],
      receivedDateTime: "2026-12-20T10:00:00Z",
      body: { contentType: "text", content: "Yes please" },
    });
    expect(message).toMatchObject({
      gmailMessageId: "immutable-1", threadId: "conv", fromEmail: "lead@example.com", fromName: "Lead Person",
      toEmail: "rep@contoso.com", ccEmails: ["boss@example.com"], inReplyTo: "<b@x>", references: ["<a@x>", "<b@x>"], bodyText: "Yes please",
    });
    expect(message.to).toEqual([{ email: "rep@contoso.com", name: null }]);
    expect(message.internalDate?.toISOString()).toBe("2026-12-20T10:00:00.000Z");
  });
});

describe("matchSentMessage", () => {
  const base: GraphMessage = { id: "1", subject: "Hello  Ann", toRecipients: [at("Ann@example.com")], sentDateTime: "2026-12-20T10:00:00Z" };
  const search = { to: "ann@example.com", subject: "Hello Ann", sendId: "send-1" };

  test("our own header decides", () => {
    const other = { ...base, id: "2", internetMessageHeaders: [{ name: HEADER, value: "send-2" }] };
    const ours = { ...base, id: "3", subject: "changed", internetMessageHeaders: [{ name: HEADER.toLowerCase(), value: "send-1" }] };
    expect(matchSentMessage([other, ours], search, HEADER)?.id).toBe("3");
    expect(matchSentMessage([other], search, HEADER)).toBeNull();
  });

  test("without the header: same recipient and subject, never a draft", () => {
    expect(matchSentMessage([base], search, HEADER)?.id).toBe("1");
    expect(matchSentMessage([{ ...base, isDraft: true }], search, HEADER)).toBeNull();
    expect(matchSentMessage([base], { ...search, to: "bob@example.com" }, HEADER)).toBeNull();
    expect(matchSentMessage([{ ...base, subject: "" }], { ...search, subject: null }, HEADER)).toBeNull();
  });
});

test("a Gmail history id is not a Microsoft position", () => {
  expect(parseInboxCursor("1234567")).toBeNull();
  expect(parseInboxCursor(null)).toBeNull();
  expect(parseInboxCursor("2026-12-20T10:00:00.000Z")?.getTime()).toBe(Date.UTC(2026, 11, 20, 10));
});

describe("classifySendError for Microsoft 365", () => {
  const kind = (phase: "auth" | "send", error: unknown) => classifySendError(new EmailSendError(phase, error)).kind;

  test("a refused app or mailbox is not the lead's fault", () => {
    expect(kind("auth", new GraphError(400, "sign_in_failed (invalid_request)", "no such directory"))).toBe("mailbox");
    expect(kind("auth", new GraphError(403, "ErrorAccessDenied", "Access is denied."))).toBe("mailbox");
    expect(kind("auth", new GraphError(404, "ErrorInvalidUser", "The requested user is invalid."))).toBe("mailbox");
  });

  test("a refused sign-in rests the mailbox; an outage of the sign-in service does not", async () => {
    const realFetch = globalThis.fetch;
    const signIn = async (status: number, body: string) => {
      globalThis.fetch = (async () => new Response(body, { status })) as unknown as typeof fetch;
      try {
        await requestGraphToken({ tenantId: "contoso.com", clientId: "c", clientSecret: "s" });
      } catch (error) {
        return kind("auth", error);
      } finally {
        globalThis.fetch = realFetch;
      }
      return "signed in";
    };
    expect(await signIn(401, JSON.stringify({ error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret" }))).toBe("mailbox");
    expect(await signIn(400, JSON.stringify({ error: "invalid_request", error_description: "AADSTS90002: Tenant not found" }))).toBe("mailbox");
    expect(await signIn(503, "<html>down</html>")).toBe("not_sent");
    expect(await signIn(429, "")).toBe("not_sent");
    expect(await signIn(400, JSON.stringify({ error: "temporarily_unavailable" }))).toBe("not_sent");
  });

  test("a throttled or failed draft never went out", () => {
    expect(kind("auth", new GraphError(429, "ApplicationThrottled", "slow down"))).toBe("not_sent");
    expect(kind("auth", new GraphError(503, "http_503", "down"))).toBe("not_sent");
  });

  test("no clear answer to the send itself is uncertain", () => {
    expect(kind("send", new Error("http_503: down"))).toBe("uncertain");
    expect(kind("send", new GraphError(400, "ErrorInvalidRecipients", "bad address"))).toBe("not_sent");
  });
});
