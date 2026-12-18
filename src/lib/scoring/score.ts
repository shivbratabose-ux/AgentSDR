/**
 * The lead scorer: fit × intent → one 0–100 score, a tier and the reasons.
 * Pure and deterministic — the same facts, ICP and clock always give the same
 * score, and every point is explained by a reason. No model call.
 *
 *   fit     how closely the person and their company match the ICP rules
 *           (weighted; a rule whose column is empty earns half credit)
 *   intent  what the lead (and their colleagues) did recently — replies,
 *           CRM category, meetings — each decaying with a half-life
 *   score   (1 − s)·fit + s·intent·gate, s = config.intentShare,
 *           gate = min(1, fit / FIT_GATE): a poor fit cannot be lifted
 *           into tier A by activity alone
 *   tier    A / B / C / D by the config's thresholds; X when an exclusion
 *           rule matches (score 0)
 */
import type { IcpConfig, IcpMatch, IcpRule, LeadTier, ScoreReason, Seniority } from "./icp";
import { SENIORITY_LABELS } from "./icp";

/** Below this fit, intent counts proportionally less. */
export const FIT_GATE = 40;
/** Share of a rule's weight earned when its column is empty. */
export const UNKNOWN_CREDIT = 0.5;

/** Base points per engagement signal, before decay. */
export const INTENT_POINTS = {
  replied: 30,
  interested: 25,
  customer: 20,
  notInterested: -40,
  meetingBooked: 35,
  colleagueReplied: 10,
} as const;

export type EngagementFacts = {
  /** Their latest inbound message on any channel. */
  lastInboundAt: Date | null;
  /** The CRM category of their record (interested / customer / not_interested / other). */
  categoryKey: string | null;
  /** When the record entered its current stage. */
  categorySince: Date | null;
  /** The latest meeting booked with them that is not cancelled. */
  meetingBookedAt: Date | null;
  /** The latest reply from someone else at the same company. */
  colleagueRepliedAt: Date | null;
};

export const NO_ENGAGEMENT: EngagementFacts = {
  lastInboundAt: null,
  categoryKey: null,
  categorySince: null,
  meetingBookedAt: null,
  colleagueRepliedAt: null,
};

export type LeadFacts = {
  /** Person column values by key: core columns plus custom `x_` keys. */
  person: Record<string, unknown>;
  /** Company column values by key, or null when the person has no company. */
  company: Record<string, unknown> | null;
  engagement: EngagementFacts;
};

export type LeadScore = {
  fit: number;
  intent: number;
  score: number;
  tier: LeadTier;
  reasons: ScoreReason[];
};

// ---------------------------------------------------------------------------
// Reading values
// ---------------------------------------------------------------------------

/** The value as text, or "" when empty. Arrays and objects are flattened. */
export function valueText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return value.map(valueText).filter(Boolean).join(", ");
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).map(valueText).filter(Boolean).join(", ");
  return "";
}

const SUFFIX: Record<string, number> = { k: 1e3, m: 1e6, b: 1e9, bn: 1e9, mm: 1e6 };

/**
 * A number from a cell: 250, "250", "1,001-5,000" (midpoint), "10k", "$5M",
 * "10,001+" (the lower bound). Null when there is none.
 */
export function valueNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const text = valueText(value).toLowerCase().replace(/,/g, "");
  if (!text) return null;
  const numbers = [...text.matchAll(/(\d+(?:\.\d+)?)\s*(bn|mm|k|m|b)?\b/g)].map((m) => {
    const base = Number(m[1]);
    return m[2] ? base * (SUFFIX[m[2]] ?? 1) : base;
  });
  if (!numbers.length) return null;
  if (numbers.length >= 2 && /\d\s*(?:-|–|to)\s*\$?\d/.test(text)) return (numbers[0]! + numbers[1]!) / 2;
  return numbers[0]!;
}

const SENIORITY_PATTERNS: readonly [Seniority, RegExp][] = [
  ["c_level", /\b(ceo|cto|cfo|coo|cmo|cro|cio|ciso|cpo|chief|founder|co-?founder|owner|(?<!vice[- ])president|managing partner|managing director|partner)\b/],
  ["vp", /\b(vp|svp|evp|avp|vice[- ]president)\b/],
  ["head", /\bhead\b/],
  ["director", /\bdirector\b/],
  ["manager", /\b(manager|lead|supervisor)\b/],
  ["senior", /\b(senior|sr|principal|staff)\b/],
];

/** The seniority a job title reads as, or null for an empty title. */
export function seniorityOf(title: unknown): Seniority | null {
  const text = valueText(title).toLowerCase();
  if (!text) return null;
  for (const [level, pattern] of SENIORITY_PATTERNS) if (pattern.test(text)) return level;
  return "individual";
}

type RuleResult = { state: "match" | "miss" | "unknown"; detail?: string };

function evaluate(match: IcpMatch, raw: unknown): RuleResult {
  const text = valueText(raw);
  if (!text) return { state: "unknown" };
  switch (match.kind) {
    case "any_of": {
      const lower = text.toLowerCase();
      const hit = match.values.find((v) => lower.includes(v.toLowerCase()));
      return hit ? { state: "match", detail: text } : { state: "miss", detail: text };
    }
    case "range": {
      const n = valueNumber(raw);
      if (n === null) return { state: "unknown", detail: text };
      const inRange = (match.min === null || n >= match.min) && (match.max === null || n <= match.max);
      return { state: inRange ? "match" : "miss", detail: text };
    }
    case "seniority": {
      const level = seniorityOf(raw);
      if (!level) return { state: "unknown" };
      const detail = `${text} (${SENIORITY_LABELS[level]})`;
      return match.levels.includes(level) ? { state: "match", detail } : { state: "miss", detail };
    }
  }
}

function ruleValue(rule: IcpRule, facts: LeadFacts): unknown {
  const source = rule.field.entity === "person" ? facts.person : facts.company;
  return source ? source[rule.field.key] : undefined;
}

// ---------------------------------------------------------------------------
// Scoring
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;

/** Weight left after `age` with the given half-life: 1 now, 0.5 after one half-life. */
export function decay(at: Date, now: Date, halfLifeDays: number): number {
  const days = Math.max(0, (now.getTime() - at.getTime()) / DAY_MS);
  return Math.pow(0.5, days / halfLifeDays);
}

function ago(at: Date, now: Date): string {
  const days = Math.floor(Math.max(0, now.getTime() - at.getTime()) / DAY_MS);
  if (days === 0) return "today";
  if (days === 1) return "1 day ago";
  return `${days} days ago`;
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function tierFor(score: number, config: IcpConfig): Exclude<LeadTier, "X"> {
  if (score >= config.tiers.a) return "A";
  if (score >= config.tiers.b) return "B";
  if (score >= config.tiers.c) return "C";
  return "D";
}

function fitOf(facts: LeadFacts, config: IcpConfig): { fit: number; reasons: ScoreReason[]; excludedBy: ScoreReason | null } {
  const reasons: ScoreReason[] = [];
  for (const rule of config.rules.filter((r) => r.exclude)) {
    const result = evaluate(rule.match, ruleValue(rule, facts));
    if (result.state === "match") {
      return { fit: 0, reasons, excludedBy: { kind: "exclusion", label: rule.label, points: 0, detail: result.detail } };
    }
  }

  const scoring = config.rules.filter((r) => !r.exclude);
  const total = scoring.reduce((sum, r) => sum + r.weight, 0);
  if (!total) {
    return { fit: 50, reasons: [{ kind: "fit_unknown", label: "No ICP rules yet", points: 50 }], excludedBy: null };
  }

  let earned = 0;
  for (const rule of scoring) {
    const result = evaluate(rule.match, ruleValue(rule, facts));
    const credit = result.state === "match" ? 1 : result.state === "unknown" ? UNKNOWN_CREDIT : 0;
    earned += rule.weight * credit;
    const points = Math.round((100 * rule.weight * credit) / total);
    const kind = result.state === "match" ? "fit" : result.state === "unknown" ? "fit_unknown" : "fit_miss";
    const label = result.state === "unknown" ? `${rule.label}: no data` : rule.label;
    reasons.push({ kind, label, points, ...(result.detail ? { detail: result.detail } : {}) });
  }
  return { fit: Math.round((100 * earned) / total), reasons, excludedBy: null };
}

function intentOf(e: EngagementFacts, config: IcpConfig, now: Date): { intent: number; reasons: ScoreReason[] } {
  const reasons: ScoreReason[] = [];
  let sum = 0;
  const add = (base: number, at: Date | null, label: string) => {
    if (!at) return;
    const points = Math.round(base * decay(at, now, config.intentHalfLifeDays));
    if (points === 0) return;
    sum += points;
    reasons.push({ kind: "intent", label, points, detail: ago(at, now) });
  };

  add(INTENT_POINTS.replied, e.lastInboundAt, "Replied");
  const since = e.categorySince ?? e.lastInboundAt;
  if (e.categoryKey === "interested") add(INTENT_POINTS.interested, since, "Marked interested");
  if (e.categoryKey === "customer") add(INTENT_POINTS.customer, since, "Existing customer");
  if (e.categoryKey === "not_interested") add(INTENT_POINTS.notInterested, since, "Not interested");
  add(INTENT_POINTS.meetingBooked, e.meetingBookedAt, "Meeting booked");
  add(INTENT_POINTS.colleagueReplied, e.colleagueRepliedAt, "A colleague replied");

  return { intent: clamp(Math.round(sum), 0, 100), reasons };
}

export function scoreLead(facts: LeadFacts, config: IcpConfig, now: Date): LeadScore {
  const { fit, reasons: fitReasons, excludedBy } = fitOf(facts, config);
  if (excludedBy) return { fit: 0, intent: 0, score: 0, tier: "X", reasons: [excludedBy] };

  const { intent, reasons: intentReasons } = intentOf(facts.engagement, config, now);
  const gate = Math.min(1, fit / FIT_GATE);
  const s = config.intentShare;
  const score = clamp(Math.round((1 - s) * fit + s * intent * gate), 0, 100);

  const reasons = [...fitReasons, ...intentReasons].sort(
    (a, b) => Math.abs(b.points) - Math.abs(a.points),
  );
  return { fit, intent, score, tier: tierFor(score, config), reasons };
}
