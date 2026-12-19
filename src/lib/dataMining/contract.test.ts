import { describe, expect, test } from "bun:test";
import { fromOpenLeads, fromOpenLeadsLine, importBlocker, parseImportRequest, parseSearchRequest, toOpenLeadsQuery, type MinedLead } from "./contract";

/** The shape OpenLeads' Lead.to_dict() writes. */
const raw = {
  first_name: "Asha", last_name: "Rao", email: "Asha@Acme.example", title: "VP Sales", organization: "Acme",
  linkedin_url: "linkedin.com/in/asha", city: "Mumbai", country: "India", website: "acme.example",
  source: "companies", tier: "safe", evidence: "found", phone: "+91 22 5555 0100", contact_type: "person",
  field_sources: { phone: "prospeo" }, is_new: false, fit_score: 90, signals: { mx: true },
};
const lead = (over: Record<string, unknown> = {}) => fromOpenLeads({ ...raw, ...over }) as MinedLead;

describe("parseSearchRequest", () => {
  test("fills defaults and keeps the field order", () => {
    expect(parseSearchRequest({ query: " dentists ", fields: ["phone", "email"] })).toEqual({
      ok: true, value: { query: "dentists", count: 10, fields: ["email", "phone"], requireFields: false, paidFill: false },
    });
  });
  test.each([[null], [{}], [{ query: " " }], [{ query: "x".repeat(301) }], [{ query: "x", count: 51 }], [{ query: "x", count: 1.5 }], [{ query: "x", count: "5" }], [{ query: "x", fields: ["ssn"] }], [{ query: "x", fields: "email" }]])("refuses %j", (body) => {
    expect(parseSearchRequest(body).ok).toBe(false);
  });
});

describe("paid lookups", () => {
  const request = (paidFill: boolean) => ({ query: "x", count: 5, fields: ["email" as const], requireFields: false, paidFill });
  test("need both the person's choice and the operator's", () => {
    expect(toOpenLeadsQuery(request(true), true).no_fill).toBe(false);
    expect(toOpenLeadsQuery(request(true), false).no_fill).toBe(true);
    expect(toOpenLeadsQuery(request(false), true).no_fill).toBe(true);
  });
});

describe("fromOpenLeads", () => {
  test("maps a lead and leaves out the shared workspace's own state", () => {
    const mapped = lead();
    expect(mapped).toMatchObject({ firstName: "Asha", email: "asha@acme.example", website: "https://acme.example/", linkedinUrl: "https://linkedin.com/in/asha", location: "Mumbai, India", filledBy: { phone: "prospeo" }, noColdEmail: false });
    expect(mapped).not.toHaveProperty("is_new");
    expect(mapped).not.toHaveProperty("fit_score");
  });
  test("drops unsafe links, company pages and look-alike hosts", () => {
    expect(lead({ website: "javascript:alert(1)" }).website).toBe("");
    expect(lead({ linkedin_url: "https://www.linkedin.com/company/acme" }).linkedinUrl).toBe("");
    expect(lead({ linkedin_url: "https://evil-linkedin.com/in/asha" }).linkedinUrl).toBe("");
  });
  test("treats an unknown tier as bad", () => expect(lead({ tier: "great" }).emailTier).toBe("bad"));
});

describe("fromOpenLeadsLine", () => {
  test("reads the kinds the page uses and ignores the rest", () => {
    expect(fromOpenLeadsLine('{"type":"phase","message":"searching"}')).toEqual({ type: "phase", message: "searching" });
    expect(fromOpenLeadsLine(JSON.stringify({ type: "done", leads: [raw, null] }))).toEqual({ type: "done", leads: [lead()] });
    expect(fromOpenLeadsLine('{"type":"report","report":{}}')).toBeNull();
    expect(fromOpenLeadsLine("not json")).toBeNull();
  });
});

describe("importBlocker", () => {
  test("needs a usable email or a LinkedIn profile", () => {
    expect(importBlocker(lead())).toBeNull();
    expect(importBlocker(lead({ tier: "bad" }))).toBeNull();
    expect(importBlocker(lead({ tier: "bad", linkedin_url: "" }))).toContain("bounce");
    expect(importBlocker(lead({ email: "", linkedin_url: "" }))).toContain("No email");
  });
  test("respects a website that asks for no cold email", () => {
    expect(importBlocker(lead({ outreach: { policy: "no-cold-email" } }))).toContain("no cold email");
    expect(importBlocker(lead({ outreach: { policy: "ask-first" } }))).toBeNull();
  });
});

describe("parseImportRequest", () => {
  test("round-trips a mapped lead", () => expect(parseImportRequest({ leads: [lead()] })).toEqual({ ok: true, value: [lead()] }));
  test("refuses nothing, too many and junk", () => {
    expect(parseImportRequest({ leads: [] }).ok).toBe(false);
    expect(parseImportRequest({ leads: Array(101).fill(lead()) }).ok).toBe(false);
    expect(parseImportRequest({ leads: ["x"] }).ok).toBe(false);
  });
});
