/**
 * The Ideal Customer Profile (ICP) an organization scores its leads against.
 * Pure and client-safe: the settings form, the API and the scorer all read
 * these shapes and `parseIcpConfig`, so they cannot disagree.
 *
 * An ICP is a list of rules. Each rule points at one lead column — a core
 * column (`title`, `domain`, …) or a custom one (`x_<slug>`, registered in
 * `entity_columns`) on the person or their company — so it works with
 * whatever the organization imported or enriched. Nothing here hardcodes
 * "industry" or "employees": those are the organization's own columns.
 *
 * Scoring is deterministic: no model call decides a score (./score.ts).
 */

export const SCORING_MODEL_VERSION = "icp-v1";

export type IcpEntity = "company" | "person";
export const ICP_ENTITIES: readonly IcpEntity[] = ["company", "person"];

export type IcpFieldRef = { entity: IcpEntity; key: string };

/** Seniority levels read from a job title, most senior first. */
export const SENIORITY_LEVELS = ["c_level", "vp", "head", "director", "manager", "senior", "individual"] as const;
export type Seniority = (typeof SENIORITY_LEVELS)[number];

export const SENIORITY_LABELS: Record<Seniority, string> = {
  c_level: "C-level / Founder",
  vp: "VP",
  head: "Head of",
  director: "Director",
  manager: "Manager / Lead",
  senior: "Senior / Principal",
  individual: "Individual contributor",
};

export type IcpMatch =
  /** The value contains any of these (case-insensitive). */
  | { kind: "any_of"; values: string[] }
  /** A number (or a range such as "51-200", or "10k") within [min, max]. */
  | { kind: "range"; min: number | null; max: number | null }
  /** The seniority read from the value (normally a job title) is one of these. */
  | { kind: "seniority"; levels: Seniority[] };

export type IcpMatchKind = IcpMatch["kind"];
export const ICP_MATCH_KINDS: readonly IcpMatchKind[] = ["any_of", "range", "seniority"];

export type IcpRule = {
  /** Stable id for the editor; any short string. */
  id: string;
  label: string;
  field: IcpFieldRef;
  match: IcpMatch;
  /** How much this rule counts toward fit, 1–100. Ignored for exclusions. */
  weight: number;
  /** A matching lead is disqualified (score 0, tier X) instead of earning fit. */
  exclude: boolean;
};

export type IcpTiers = { a: number; b: number; c: number };

export type IcpConfig = {
  rules: IcpRule[];
  /** Share of the final score that comes from intent (engagement), 0–0.8. */
  intentShare: number;
  /** Days for an engagement signal to lose half its weight. */
  intentHalfLifeDays: number;
  /** Minimum score for tier A, B and C; below C is D. */
  tiers: IcpTiers;
};

export const ICP_LIMITS = {
  rules: 30,
  values: 50,
  valueLength: 80,
  labelLength: 80,
  intentShareMax: 0.8,
  halfLifeMin: 1,
  halfLifeMax: 365,
} as const;

export const DEFAULT_ICP_CONFIG: IcpConfig = {
  rules: [
    {
      id: "seniority",
      label: "Decision maker",
      field: { entity: "person", key: "title" },
      match: { kind: "seniority", levels: ["c_level", "vp", "head", "director"] },
      weight: 40,
      exclude: false,
    },
  ],
  intentShare: 0.35,
  intentHalfLifeDays: 21,
  tiers: { a: 75, b: 55, c: 35 },
};

export class IcpValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IcpValidationError";
  }
}

const COLUMN_KEY = /^(?:[a-z][a-z0-9_]{0,62})$/;

function fail(message: string): never {
  throw new IcpValidationError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteOrNull(value: unknown, label: string): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) fail(`${label} must be a number`);
  return n;
}

function parseMatch(input: unknown, label: string): IcpMatch {
  if (!isObject(input)) fail(`${label}: match is required`);
  switch (input.kind) {
    case "any_of": {
      if (!Array.isArray(input.values)) fail(`${label}: values must be a list`);
      const values = [...new Set(
        input.values
          .map((v) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : ""))
          .filter(Boolean),
      )];
      if (!values.length) fail(`${label}: add at least one value`);
      if (values.length > ICP_LIMITS.values) fail(`${label}: at most ${ICP_LIMITS.values} values`);
      if (values.some((v) => v.length > ICP_LIMITS.valueLength)) fail(`${label}: a value is longer than ${ICP_LIMITS.valueLength} characters`);
      return { kind: "any_of", values };
    }
    case "range": {
      const min = finiteOrNull(input.min, `${label}: minimum`);
      const max = finiteOrNull(input.max, `${label}: maximum`);
      if (min === null && max === null) fail(`${label}: set a minimum, a maximum or both`);
      if (min !== null && max !== null && min > max) fail(`${label}: the minimum is above the maximum`);
      return { kind: "range", min, max };
    }
    case "seniority": {
      if (!Array.isArray(input.levels)) fail(`${label}: levels must be a list`);
      const levels = SENIORITY_LEVELS.filter((level) => (input.levels as unknown[]).includes(level));
      if (!levels.length) fail(`${label}: pick at least one seniority`);
      return { kind: "seniority", levels };
    }
    default:
      fail(`${label}: unknown match kind`);
  }
}

/**
 * Validate an ICP from the outside world. `isKnownField` says whether a column
 * exists for the organization (core or registered custom); a rule on an
 * unknown column is refused rather than silently scoring everyone as unknown.
 */
export function parseIcpConfig(input: unknown, isKnownField: (field: IcpFieldRef) => boolean): IcpConfig {
  if (!isObject(input)) fail("ICP must be an object");
  const rawRules = input.rules ?? [];
  if (!Array.isArray(rawRules)) fail("rules must be a list");
  if (rawRules.length > ICP_LIMITS.rules) fail(`At most ${ICP_LIMITS.rules} rules`);

  const ids = new Set<string>();
  const rules = rawRules.map((raw, index): IcpRule => {
    if (!isObject(raw)) fail(`Rule ${index + 1} is not an object`);
    const label = typeof raw.label === "string" ? raw.label.trim() : "";
    const name = label || `Rule ${index + 1}`;
    if (!label) fail(`Rule ${index + 1}: give it a name`);
    if (label.length > ICP_LIMITS.labelLength) fail(`${name}: name is longer than ${ICP_LIMITS.labelLength} characters`);

    let id = typeof raw.id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(raw.id) ? raw.id : `r${index + 1}`;
    while (ids.has(id)) id = `${id}_`;
    ids.add(id);

    if (!isObject(raw.field)) fail(`${name}: pick a column`);
    const entity = raw.field.entity;
    const key = raw.field.key;
    if (entity !== "company" && entity !== "person") fail(`${name}: column must be on the person or the company`);
    if (typeof key !== "string" || !COLUMN_KEY.test(key)) fail(`${name}: invalid column`);
    const field: IcpFieldRef = { entity, key };
    if (!isKnownField(field)) fail(`${name}: the ${entity} column "${key}" does not exist`);

    const match = parseMatch(raw.match, name);
    const exclude = raw.exclude === true;
    const weightRaw = finiteOrNull(raw.weight, `${name}: weight`) ?? 10;
    const weight = Math.round(weightRaw);
    if (!exclude && (weight < 1 || weight > 100)) fail(`${name}: weight must be between 1 and 100`);
    return { id, label, field, match, weight: exclude ? 0 : weight, exclude };
  });

  const intentShare = finiteOrNull(input.intentShare, "Intent share") ?? DEFAULT_ICP_CONFIG.intentShare;
  if (intentShare < 0 || intentShare > ICP_LIMITS.intentShareMax) fail(`Intent share must be between 0 and ${ICP_LIMITS.intentShareMax}`);

  const halfLife = finiteOrNull(input.intentHalfLifeDays, "Half-life") ?? DEFAULT_ICP_CONFIG.intentHalfLifeDays;
  if (halfLife < ICP_LIMITS.halfLifeMin || halfLife > ICP_LIMITS.halfLifeMax) {
    fail(`Half-life must be between ${ICP_LIMITS.halfLifeMin} and ${ICP_LIMITS.halfLifeMax} days`);
  }

  const tiersIn = isObject(input.tiers) ? input.tiers : {};
  const tiers: IcpTiers = {
    a: Math.round(finiteOrNull(tiersIn.a, "Tier A") ?? DEFAULT_ICP_CONFIG.tiers.a),
    b: Math.round(finiteOrNull(tiersIn.b, "Tier B") ?? DEFAULT_ICP_CONFIG.tiers.b),
    c: Math.round(finiteOrNull(tiersIn.c, "Tier C") ?? DEFAULT_ICP_CONFIG.tiers.c),
  };
  if (!(tiers.a <= 100 && tiers.a > tiers.b && tiers.b > tiers.c && tiers.c > 0)) {
    fail("Tier thresholds must satisfy 100 ≥ A > B > C > 0");
  }

  return { rules, intentShare: Math.round(intentShare * 100) / 100, intentHalfLifeDays: Math.round(halfLife), tiers };
}

/** Read a stored config leniently: a row written by an older version never breaks scoring. */
export function storedIcpConfig(value: unknown): IcpConfig {
  try {
    return parseIcpConfig(value, () => true);
  } catch {
    return DEFAULT_ICP_CONFIG;
  }
}

// ---------------------------------------------------------------------------
// API shapes
// ---------------------------------------------------------------------------

export type LeadTier = "A" | "B" | "C" | "D" | "X";
export const LEAD_TIERS: readonly LeadTier[] = ["A", "B", "C", "D", "X"];

export type ScoreReasonKind = "fit" | "fit_miss" | "fit_unknown" | "intent" | "exclusion";
export type ScoreReason = { kind: ScoreReasonKind; label: string; points: number; detail?: string };

export type IcpFieldOption = { entity: IcpEntity; key: string; name: string; type: string };

export type IcpResponse = {
  config: IcpConfig;
  isDefault: boolean;
  updatedAt: string | null;
  fields: IcpFieldOption[];
};

export type ScoringSummary = {
  scored: number;
  byTier: Record<LeadTier, number>;
  computedAt: string;
};

export type ScoredLeadRow = {
  personId: string;
  name: string | null;
  title: string | null;
  email: string | null;
  companyName: string | null;
  companyDomain: string | null;
  fit: number;
  intent: number;
  score: number;
  tier: LeadTier;
  reasons: ScoreReason[];
  computedAt: string;
};

export type ScoredLeadsResponse = {
  leads: ScoredLeadRow[];
  total: number;
  byTier: Record<LeadTier, number>;
  computedAt: string | null;
};
