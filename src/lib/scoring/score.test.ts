import { describe, expect, test } from "bun:test";
import { DEFAULT_ICP_CONFIG, IcpValidationError, parseIcpConfig, storedIcpConfig, type IcpConfig } from "./icp";
import { NO_ENGAGEMENT, decay, scoreLead, seniorityOf, tierFor, valueNumber, type LeadFacts } from "./score";

const NOW = new Date("2026-12-18T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

const ICP: IcpConfig = {
  rules: [
    { id: "ind", label: "SaaS company", field: { entity: "company", key: "x_industry" }, match: { kind: "any_of", values: ["software", "saas"] }, weight: 30, exclude: false },
    { id: "size", label: "50–1,000 employees", field: { entity: "company", key: "x_employees" }, match: { kind: "range", min: 50, max: 1000 }, weight: 30, exclude: false },
    { id: "sen", label: "Decision maker", field: { entity: "person", key: "title" }, match: { kind: "seniority", levels: ["c_level", "vp", "head"] }, weight: 40, exclude: false },
    { id: "ex", label: "Competitor", field: { entity: "company", key: "domain" }, match: { kind: "any_of", values: ["rival.com"] }, weight: 0, exclude: true },
  ],
  intentShare: 0.35,
  intentHalfLifeDays: 21,
  tiers: { a: 75, b: 55, c: 35 },
};

function lead(person: Record<string, unknown>, company: Record<string, unknown> | null, engagement = NO_ENGAGEMENT): LeadFacts {
  return { person, company, engagement };
}

describe("valueNumber", () => {
  test("reads plain numbers, ranges, suffixes and open ranges", () => {
    expect(valueNumber(250)).toBe(250);
    expect(valueNumber("250")).toBe(250);
    expect(valueNumber("51-200")).toBe(125.5);
    expect(valueNumber("1,001 - 5,000")).toBe(3000.5);
    expect(valueNumber("10k")).toBe(10_000);
    expect(valueNumber("$5M")).toBe(5_000_000);
    expect(valueNumber("10,001+")).toBe(10_001);
    expect(valueNumber("about 200 employees")).toBe(200);
  });
  test("is null without a number", () => {
    expect(valueNumber("")).toBeNull();
    expect(valueNumber(null)).toBeNull();
    expect(valueNumber("unknown")).toBeNull();
  });
});

describe("seniorityOf", () => {
  test("reads common titles", () => {
    expect(seniorityOf("CEO & Co-founder")).toBe("c_level");
    expect(seniorityOf("Chief Revenue Officer")).toBe("c_level");
    expect(seniorityOf("VP of Sales")).toBe("vp");
    expect(seniorityOf("Vice President, Marketing")).toBe("vp");
    expect(seniorityOf("Head of Growth")).toBe("head");
    expect(seniorityOf("Sales Director")).toBe("director");
    expect(seniorityOf("Team Lead, SDR")).toBe("manager");
    expect(seniorityOf("Senior Account Executive")).toBe("senior");
    expect(seniorityOf("Account Executive")).toBe("individual");
    expect(seniorityOf("")).toBeNull();
  });
});

describe("scoreLead", () => {
  test("a perfect fit with no activity scores its fit share", () => {
    const result = scoreLead(lead({ title: "VP Sales" }, { domain: "acme.io", x_industry: "Computer Software", x_employees: "201-500" }), ICP, NOW);
    expect(result.fit).toBe(100);
    expect(result.intent).toBe(0);
    expect(result.score).toBe(65);
    expect(result.tier).toBe("B");
    expect(result.reasons.every((r) => r.kind === "fit")).toBe(true);
  });

  test("recent engagement lifts a good fit into tier A, with reasons", () => {
    const engagement = { ...NO_ENGAGEMENT, lastInboundAt: daysAgo(1), categoryKey: "interested", categorySince: daysAgo(1), meetingBookedAt: daysAgo(0) };
    const result = scoreLead(lead({ title: "CEO" }, { domain: "acme.io", x_industry: "SaaS", x_employees: 120 }, engagement), ICP, NOW);
    expect(result.intent).toBeGreaterThan(80);
    expect(result.tier).toBe("A");
    expect(result.reasons.map((r) => r.label)).toContain("Meeting booked");
  });

  test("an exclusion disqualifies regardless of fit", () => {
    const result = scoreLead(lead({ title: "CEO" }, { domain: "rival.com", x_industry: "SaaS", x_employees: 100 }), ICP, NOW);
    expect(result).toMatchObject({ score: 0, tier: "X" });
    expect(result.reasons[0]).toMatchObject({ kind: "exclusion", label: "Competitor" });
  });

  test("empty columns earn half credit and say so", () => {
    const result = scoreLead(lead({ title: "Head of Ops" }, null), ICP, NOW);
    // 40 (title) + 0.5·30 + 0.5·30 = 70
    expect(result.fit).toBe(70);
    expect(result.reasons.filter((r) => r.kind === "fit_unknown")).toHaveLength(2);
  });

  test("a poor fit is not lifted into tier A by activity alone", () => {
    const engagement = { ...NO_ENGAGEMENT, lastInboundAt: daysAgo(0), categoryKey: "interested", categorySince: daysAgo(0), meetingBookedAt: daysAgo(0) };
    const result = scoreLead(lead({ title: "Intern" }, { domain: "x.io", x_industry: "Retail", x_employees: 5 }, engagement), ICP, NOW);
    expect(result.fit).toBe(0);
    expect(result.intent).toBe(90);
    expect(result.score).toBe(0);
    expect(result.tier).toBe("D");
  });

  test("not interested pulls intent down to zero, never below", () => {
    const engagement = { ...NO_ENGAGEMENT, lastInboundAt: daysAgo(2), categoryKey: "not_interested", categorySince: daysAgo(2) };
    const result = scoreLead(lead({ title: "CEO" }, { domain: "acme.io", x_industry: "SaaS", x_employees: 100 }, engagement), ICP, NOW);
    expect(result.intent).toBe(0);
  });

  test("engagement decays with the half-life", () => {
    expect(decay(daysAgo(0), NOW, 21)).toBe(1);
    expect(decay(daysAgo(21), NOW, 21)).toBeCloseTo(0.5, 5);
    const fresh = scoreLead(lead({ title: "CEO" }, null, { ...NO_ENGAGEMENT, lastInboundAt: daysAgo(0) }), ICP, NOW);
    const old = scoreLead(lead({ title: "CEO" }, null, { ...NO_ENGAGEMENT, lastInboundAt: daysAgo(42) }), ICP, NOW);
    expect(fresh.intent).toBe(30);
    expect(old.intent).toBe(8);
  });

  test("no rules gives a neutral fit", () => {
    const result = scoreLead(lead({}, null), { ...ICP, rules: [] }, NOW);
    expect(result.fit).toBe(50);
  });

  test("is deterministic", () => {
    const facts = lead({ title: "VP Sales" }, { domain: "a.io", x_industry: "SaaS", x_employees: "51-200" }, { ...NO_ENGAGEMENT, colleagueRepliedAt: daysAgo(3) });
    expect(scoreLead(facts, ICP, NOW)).toEqual(scoreLead(facts, ICP, NOW));
  });
});

describe("tierFor", () => {
  test("uses the thresholds", () => {
    expect(tierFor(75, ICP)).toBe("A");
    expect(tierFor(74, ICP)).toBe("B");
    expect(tierFor(35, ICP)).toBe("C");
    expect(tierFor(34, ICP)).toBe("D");
  });
});

describe("parseIcpConfig", () => {
  const known = () => true;

  test("round-trips a valid config", () => {
    expect(parseIcpConfig(ICP, known)).toEqual(ICP);
    expect(parseIcpConfig(DEFAULT_ICP_CONFIG, known)).toEqual(DEFAULT_ICP_CONFIG);
  });

  test("refuses a rule on a column the organization does not have", () => {
    expect(() => parseIcpConfig(ICP, (field) => field.key !== "x_industry")).toThrow(IcpValidationError);
  });

  test("refuses bad matches, weights and tiers", () => {
    const rule = ICP.rules[0]!;
    const bad = (patch: Record<string, unknown>) => () => parseIcpConfig({ ...ICP, ...patch }, known);
    expect(bad({ rules: [{ ...rule, match: { kind: "any_of", values: [] } }] })).toThrow("add at least one value");
    expect(bad({ rules: [{ ...rule, match: { kind: "range", min: 10, max: 5 } }] })).toThrow("minimum is above");
    expect(bad({ rules: [{ ...rule, weight: 0 }] })).toThrow("weight");
    expect(bad({ rules: [{ ...rule, field: { entity: "deal", key: "x" } }] })).toThrow("person or the company");
    expect(bad({ tiers: { a: 50, b: 60, c: 10 } })).toThrow("Tier thresholds");
    expect(bad({ intentShare: 0.9 })).toThrow("Intent share");
  });

  test("dedupes values and ids", () => {
    const parsed = parseIcpConfig({
      rules: [
        { ...ICP.rules[0], id: "same", match: { kind: "any_of", values: ["SaaS", " SaaS ", "software"] } },
        { ...ICP.rules[1], id: "same" },
      ],
    }, known);
    expect(parsed.rules[0]!.match).toEqual({ kind: "any_of", values: ["SaaS", "software"] });
    expect(new Set(parsed.rules.map((r) => r.id)).size).toBe(2);
  });

  test("a broken stored config falls back to the default", () => {
    expect(storedIcpConfig({ rules: "nope" })).toEqual(DEFAULT_ICP_CONFIG);
  });
});
