/**
 * Data mining: finding new leads in public sources through OpenLeads, a
 * separate program (its own process, its own AGPL license) that AgentSDR only
 * talks to over HTTP. None of its code is in this repository; keep it so.
 *
 * Client-safe and pure: the shapes the page and the routes share, and the
 * parsing of everything that arrives from outside (the browser, OpenLeads).
 */

export const MINING_LIMITS = {
  queryLength: 300,
  minCount: 1,
  maxCount: 50,
  defaultCount: 10,
  /** Seconds OpenLeads may spend on one search. */
  budgetSeconds: 120,
  /** Most leads in one import request. */
  importRows: 100,
} as const;

export const MINING_FIELDS = ["email", "phone", "linkedin", "title"] as const;
export type MiningField = (typeof MINING_FIELDS)[number];
export const MINING_FIELD_LABELS: Record<MiningField, string> = {
  email: "Work email",
  phone: "Phone",
  linkedin: "LinkedIn",
  title: "Job title",
};

export type EmailTier = "safe" | "risky" | "bad";
/** How OpenLeads knows the address: seen published, built from a known pattern, or a plain guess. */
export type EmailEvidence = "found" | "pattern" | "guessed" | "none";

export type MinedLead = {
  firstName: string;
  lastName: string;
  email: string;
  emailTier: EmailTier;
  emailEvidence: EmailEvidence;
  title: string;
  phone: string;
  /** A person's profile (linkedin.com/in/…), never a company page. */
  linkedinUrl: string;
  companyName: string;
  website: string;
  location: string;
  source: string;
  /** "company" is a shared inbox such as info@, with nobody's name. */
  contactType: "person" | "company";
  /** The company publishes an outreach.txt that says no cold email. */
  noColdEmail: boolean;
  /** Which paid provider filled a field: { phone: "prospeo" }. */
  filledBy: Partial<Record<MiningField, string>>;
};

export type MiningSearchRequest = {
  query: string;
  count: number;
  fields: MiningField[];
  requireFields: boolean;
  paidFill: boolean;
};

/** One line of the search response (NDJSON). */
export type MiningEvent =
  | { type: "phase"; message: string }
  | { type: "lead"; lead: MinedLead }
  /** The final set: it replaces the leads streamed before it. */
  | { type: "done"; leads: MinedLead[] }
  | { type: "error"; message: string };

export type MiningStatus = {
  state: "ready" | "not_configured" | "unreachable";
  version?: string;
  /** The operator allowed searches to spend OpenLeads' paid provider credits. */
  paidFillAllowed: boolean;
  /** Paid providers that have a key in OpenLeads. */
  paidProviders: string[];
};

export type MiningImportResult = {
  created: number;
  /** Already in People: left exactly as they were. */
  existing: number;
  skipped: { identity: string; error: string }[];
};

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, max = 300): string =>
  (typeof value === "string" ? value : typeof value === "number" ? String(value) : "").trim().slice(0, max);

const isMiningField = (value: unknown): value is MiningField => (MINING_FIELDS as readonly unknown[]).includes(value);

export function parseSearchRequest(body: unknown): Parsed<MiningSearchRequest> {
  if (!isObject(body)) return { ok: false, error: "Request body must be an object" };
  const query = typeof body.query === "string" ? body.query.trim() : "";
  if (!query) return { ok: false, error: "Say who you are looking for" };
  if (query.length > MINING_LIMITS.queryLength) {
    return { ok: false, error: `Keep the search under ${MINING_LIMITS.queryLength} characters` };
  }
  const count = body.count ?? MINING_LIMITS.defaultCount;
  if (typeof count !== "number" || !Number.isInteger(count) || count < MINING_LIMITS.minCount || count > MINING_LIMITS.maxCount) {
    return { ok: false, error: `The number of leads must be between ${MINING_LIMITS.minCount} and ${MINING_LIMITS.maxCount}` };
  }
  const fields = body.fields ?? [];
  if (!Array.isArray(fields) || !fields.every(isMiningField)) return { ok: false, error: "Unknown contact detail" };
  return {
    ok: true,
    value: {
      query,
      count,
      fields: MINING_FIELDS.filter((field) => fields.includes(field)),
      requireFields: body.requireFields === true && fields.length > 0,
      paidFill: body.paidFill === true && fields.length > 0,
    },
  };
}

/** The body of OpenLeads' POST /api/find. `no_fill` is always sent: a search never spends credits by omission. */
export function toOpenLeadsQuery(request: MiningSearchRequest, paidFillAllowed: boolean): Record<string, unknown> {
  return {
    query: request.query,
    count: request.count,
    budget: MINING_LIMITS.budgetSeconds,
    fields: request.fields,
    require_fields: request.requireFields,
    no_fill: !(request.paidFill && paidFillAllowed),
  };
}

const TIERS: readonly EmailTier[] = ["safe", "risky", "bad"];
const EVIDENCE: readonly EmailEvidence[] = ["found", "pattern", "guessed", "none"];

/** Only http(s), so a link from a crawled page can never be a javascript: URL. */
function webUrl(value: unknown): string {
  const raw = text(value, 500);
  if (!raw) return "";
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : "";
  } catch {
    return "";
  }
}

/** A person's LinkedIn profile URL; a company page or any other site is dropped. */
function personLinkedin(value: unknown): string {
  const url = webUrl(value);
  if (!url) return "";
  const { hostname, pathname } = new URL(url);
  return /(^|\.)linkedin\.com$/i.test(hostname) && /^\/in\/[^/]+/i.test(pathname) ? url : "";
}

function parseFilledBy(value: unknown): MinedLead["filledBy"] {
  const out: MinedLead["filledBy"] = {};
  if (!isObject(value)) return out;
  for (const [key, provider] of Object.entries(value)) {
    const field = key === "linkedin_url" ? "linkedin" : key;
    if (isMiningField(field) && text(provider)) out[field] = text(provider, 60);
  }
  return out;
}

/** A lead as OpenLeads' `Lead.to_dict()` writes it. Its workspace's own state (is_new, fit_score) is left out. */
export function fromOpenLeads(value: unknown): MinedLead | null {
  if (!isObject(value)) return null;
  const tier = TIERS.find((t) => t === value.tier) ?? "bad";
  return {
    firstName: text(value.first_name, 120),
    lastName: text(value.last_name, 120),
    email: text(value.email, 254).toLowerCase(),
    emailTier: tier,
    emailEvidence: EVIDENCE.find((e) => e === value.evidence) ?? "none",
    title: text(value.title),
    phone: text(value.phone, 40),
    linkedinUrl: personLinkedin(value.linkedin_url),
    companyName: text(value.organization),
    website: webUrl(value.website),
    location: [text(value.city, 120), text(value.country, 120)].filter(Boolean).join(", "),
    source: text(value.source, 60),
    contactType: value.contact_type === "person" ? "person" : "company",
    noColdEmail: isObject(value.outreach) && value.outreach.policy === "no-cold-email",
    filledBy: parseFilledBy(value.field_sources),
  };
}

/** One NDJSON line from OpenLeads → our event, or null for the kinds the page does not use. */
export function fromOpenLeadsLine(line: string): MiningEvent | null {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(event)) return null;
  if (event.type === "phase") return { type: "phase", message: text(event.message) };
  if (event.type === "error") return { type: "error", message: text(event.message) || "The search failed" };
  if (event.type === "lead") {
    const lead = fromOpenLeads(event.lead);
    return lead && { type: "lead", lead };
  }
  if (event.type === "done") {
    const leads = Array.isArray(event.leads) ? event.leads.map(fromOpenLeads).filter((lead) => lead !== null) : [];
    return { type: "done", leads };
  }
  return null;
}

/** Why a lead cannot be imported, or null when it can. */
export function importBlocker(lead: MinedLead): string | null {
  if (lead.noColdEmail) return "Their website asks for no cold email";
  if (usableEmail(lead) || lead.linkedinUrl) return null;
  return lead.email ? "The email would probably bounce, and there is no LinkedIn profile" : "No email or LinkedIn profile";
}

/** The address worth keeping: one OpenLeads expects to bounce is not a contact detail. */
export function usableEmail(lead: MinedLead): string {
  return lead.emailTier === "bad" ? "" : lead.email;
}

export function leadKey(lead: MinedLead): string {
  return lead.email || lead.linkedinUrl || `${lead.firstName} ${lead.lastName} ${lead.companyName} ${lead.website}`.toLowerCase();
}

export function leadName(lead: MinedLead): string {
  return [lead.firstName, lead.lastName].filter(Boolean).join(" ");
}

/** Leads the browser sends back to import. They are re-checked, not trusted. */
export function parseImportRequest(body: unknown): Parsed<MinedLead[]> {
  const rows = isObject(body) ? body.leads : undefined;
  if (!Array.isArray(rows) || !rows.length) return { ok: false, error: "Pick at least one lead" };
  if (rows.length > MINING_LIMITS.importRows) return { ok: false, error: `Import at most ${MINING_LIMITS.importRows} leads at a time` };
  const leads: MinedLead[] = [];
  for (const row of rows) {
    if (!isObject(row)) return { ok: false, error: "Each lead must be an object" };
    leads.push({
      firstName: text(row.firstName, 120),
      lastName: text(row.lastName, 120),
      email: text(row.email, 254).toLowerCase(),
      emailTier: TIERS.find((t) => t === row.emailTier) ?? "bad",
      emailEvidence: EVIDENCE.find((e) => e === row.emailEvidence) ?? "none",
      title: text(row.title),
      phone: text(row.phone, 40),
      linkedinUrl: personLinkedin(row.linkedinUrl),
      companyName: text(row.companyName),
      website: webUrl(row.website),
      location: text(row.location),
      source: text(row.source, 60),
      contactType: row.contactType === "person" ? "person" : "company",
      noColdEmail: row.noColdEmail === true,
      filledBy: parseFilledBy(row.filledBy),
    });
  }
  return { ok: true, value: leads };
}
