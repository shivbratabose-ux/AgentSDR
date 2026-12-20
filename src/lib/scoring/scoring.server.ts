import "server-only";

import { and, asc, desc, sql, type SQL } from "drizzle-orm";
import { db } from "@/lib/db";
import { listColumns } from "@/lib/leads/columns";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import {
  DEFAULT_ICP_CONFIG,
  LEAD_TIERS,
  SCORING_MODEL_VERSION,
  parseIcpConfig,
  storedIcpConfig,
  type IcpConfig,
  type IcpFieldOption,
  type IcpResponse,
  type LeadTier,
  type ScoredLeadRow,
  type ScoredLeadsResponse,
  type ScoringSummary,
} from "./icp";
import { icpProfiles, leadScores } from "./schema";
import { NO_ENGAGEMENT, scoreLead, type EngagementFacts, type LeadFacts } from "./score";

/** People scored per round trip. */
const BATCH = 500;

/** Column types a rule can read. Images are never ICP material. */
const SCORABLE_TYPES = new Set<string>(["text", "url", "email", "select", "number", "currency", "boolean", "multiselect", "json"]);

// ---------------------------------------------------------------------------
// The ICP
// ---------------------------------------------------------------------------

/** Every lead column a rule may point at: core and custom, person and company. */
export async function listIcpFields(): Promise<IcpFieldOption[]> {
  const columns = await listColumns();
  return columns
    .filter((column) => SCORABLE_TYPES.has(column.type))
    .map((column) => ({ entity: column.entity, key: column.key, name: column.name, type: column.type }));
}

export async function getIcp(): Promise<IcpResponse> {
  const [row] = await db.select().from(icpProfiles).where(inOrg(icpProfiles)).limit(1);
  return {
    config: row ? storedIcpConfig(row.config) : DEFAULT_ICP_CONFIG,
    isDefault: !row,
    updatedAt: row ? row.updatedAt.toISOString() : null,
    fields: await listIcpFields(),
  };
}

async function loadIcpConfig(): Promise<IcpConfig> {
  const [row] = await db.select({ config: icpProfiles.config }).from(icpProfiles).where(inOrg(icpProfiles)).limit(1);
  return row ? storedIcpConfig(row.config) : DEFAULT_ICP_CONFIG;
}

/** Validate against the organization's own columns, then save (one row per organization). */
export async function saveIcp(input: unknown, userId: string | null): Promise<IcpConfig> {
  const fields = await listIcpFields();
  const known = new Set(fields.map((field) => `${field.entity}:${field.key}`));
  const config = parseIcpConfig(input, (field) => known.has(`${field.entity}:${field.key}`));
  const organizationId = currentOrganizationId();
  const now = new Date();
  await db
    .insert(icpProfiles)
    .values({ organizationId, config, updatedByUserId: userId, updatedAt: now })
    .onConflictDoUpdate({
      target: [icpProfiles.organizationId],
      set: { config, updatedByUserId: userId, updatedAt: now },
    });
  return config;
}

// ---------------------------------------------------------------------------
// Recompute
// ---------------------------------------------------------------------------

type PersonRow = {
  id: string;
  email: string | null;
  linkedin_url: string | null;
  first_name: string | null;
  last_name: string | null;
  full_name: string | null;
  title: string | null;
  phone: string | null;
  custom: Record<string, unknown> | null;
  company_id: string | null;
  company_domain: string | null;
  company_name: string | null;
  company_linkedin_url: string | null;
  company_custom: Record<string, unknown> | null;
};

type RecordRow = { person_id: string; category_key: string | null; last_inbound_at: Date | string | null; stage_entered_at: Date | string | null };
type MeetingRow = { person_id: string; booked_at: Date | string | null };
type ColleagueRow = { company_id: string; person_id: string; last_inbound_at: Date | string };

function asDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function uuidArray(ids: readonly string[]): SQL {
  return ids.length ? sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)}]` : sql`ARRAY[]::uuid[]`;
}

function personFacts(row: PersonRow): Record<string, unknown> {
  return {
    ...(row.custom ?? {}),
    email: row.email,
    linkedin_url: row.linkedin_url,
    first_name: row.first_name,
    last_name: row.last_name,
    full_name: row.full_name,
    title: row.title,
    phone: row.phone,
  };
}

function companyFacts(row: PersonRow): Record<string, unknown> | null {
  if (!row.company_id) return null;
  return {
    ...(row.company_custom ?? {}),
    domain: row.company_domain,
    name: row.company_name,
    linkedin_url: row.company_linkedin_url,
  };
}

/** Replies, CRM category and meetings for one batch of people (and their colleagues' replies). */
async function loadEngagement(people: PersonRow[]): Promise<Map<string, EngagementFacts>> {
  const organizationId = currentOrganizationId();
  const personIds = people.map((p) => p.id);
  const companyIds = [...new Set(people.map((p) => p.company_id).filter((id): id is string => Boolean(id)))];

  const [records, meetings, colleagues] = await Promise.all([
    db.execute<RecordRow>(sql`
      SELECT DISTINCT ON (person_id) person_id, category_key, last_inbound_at, stage_entered_at
      FROM crm_records
      WHERE organization_id = ${organizationId} AND person_id = ANY(${uuidArray(personIds)})
      ORDER BY person_id, updated_at DESC`),
    db.execute<MeetingRow>(sql`
      SELECT person_id, max(booked_at) AS booked_at
      FROM crm_meetings
      WHERE organization_id = ${organizationId} AND person_id = ANY(${uuidArray(personIds)}) AND status <> 'cancelled'
      GROUP BY person_id`),
    companyIds.length
      ? db.execute<ColleagueRow>(sql`
          SELECT p.company_id, r.person_id, max(r.last_inbound_at) AS last_inbound_at
          FROM crm_records r
          JOIN people p ON p.id = r.person_id AND p.organization_id = ${organizationId}
          WHERE r.organization_id = ${organizationId}
            AND p.company_id = ANY(${uuidArray(companyIds)})
            AND r.last_inbound_at IS NOT NULL
          GROUP BY p.company_id, r.person_id`)
      : Promise.resolve([] as ColleagueRow[]),
  ]);

  const recordBy = new Map<string, RecordRow>();
  for (const row of records) recordBy.set(row.person_id, row);
  const meetingBy = new Map<string, Date | null>();
  for (const row of meetings) meetingBy.set(row.person_id, asDate(row.booked_at));
  const repliesByCompany = new Map<string, { personId: string; at: Date }[]>();
  for (const row of colleagues) {
    const at = asDate(row.last_inbound_at);
    if (!at) continue;
    const list = repliesByCompany.get(row.company_id) ?? [];
    list.push({ personId: row.person_id, at });
    repliesByCompany.set(row.company_id, list);
  }

  const result = new Map<string, EngagementFacts>();
  for (const person of people) {
    const record = recordBy.get(person.id);
    let colleagueRepliedAt: Date | null = null;
    for (const reply of person.company_id ? repliesByCompany.get(person.company_id) ?? [] : []) {
      if (reply.personId !== person.id && (!colleagueRepliedAt || reply.at > colleagueRepliedAt)) colleagueRepliedAt = reply.at;
    }
    result.set(person.id, {
      lastInboundAt: asDate(record?.last_inbound_at),
      categoryKey: record?.category_key ?? null,
      categorySince: asDate(record?.stage_entered_at),
      meetingBookedAt: meetingBy.get(person.id) ?? null,
      colleagueRepliedAt,
    });
  }
  return result;
}

function emptyTierCounts(): Record<LeadTier, number> {
  return Object.fromEntries(LEAD_TIERS.map((tier) => [tier, 0])) as Record<LeadTier, number>;
}

/**
 * A person's score is stale when it is missing, from an older scoring model,
 * or older than the last change to the person, their company, their CRM
 * record or their meetings. A colleague's reply is not tracked here; the daily
 * full rescore (and decay) picks it up.
 */
function staleScoreSql(organizationId: string): SQL {
  return sql`(
    s.person_id IS NULL
    OR s.model_version <> ${SCORING_MODEL_VERSION}
    OR p.updated_at > s.computed_at
    OR c.updated_at > s.computed_at
    OR EXISTS (SELECT 1 FROM crm_records r
               WHERE r.organization_id = ${organizationId} AND r.person_id = p.id AND r.updated_at > s.computed_at)
    OR EXISTS (SELECT 1 FROM crm_meetings m
               WHERE m.organization_id = ${organizationId} AND m.person_id = p.id AND m.updated_at > s.computed_at)
  )`;
}

/**
 * Score the organization's people against its ICP and store the result:
 * everyone, or with `onlyStale` just those whose score is out of date (see
 * staleScoreSql). Deterministic for a given clock; safe to run again at any time.
 */
export async function recomputeLeadScores(options: { now?: Date; onlyStale?: boolean } = {}): Promise<ScoringSummary> {
  const organizationId = currentOrganizationId();
  const now = options.now ?? new Date();
  const config = await loadIcpConfig();
  const byTier = emptyTierCounts();
  let scored = 0;
  let after = "00000000-0000-0000-0000-000000000000";

  for (;;) {
    const people = [...(await db.execute<PersonRow>(sql`
      SELECT p.id, p.email, p.linkedin_url, p.first_name, p.last_name, p.full_name, p.title, p.phone, p.custom,
             p.company_id, c.domain AS company_domain, c.name AS company_name,
             c.linkedin_url AS company_linkedin_url, c.custom AS company_custom
      FROM people p
      LEFT JOIN companies c ON c.id = p.company_id AND c.organization_id = ${organizationId}
      LEFT JOIN lead_scores s ON s.person_id = p.id AND s.organization_id = ${organizationId}
      WHERE p.organization_id = ${organizationId} AND p.id > ${after}::uuid
        ${options.onlyStale ? sql`AND ${staleScoreSql(organizationId)}` : sql``}
      ORDER BY p.id
      LIMIT ${BATCH}`))];
    if (!people.length) break;

    const engagement = await loadEngagement(people);
    const rows = people.map((person) => {
      const facts: LeadFacts = {
        person: personFacts(person),
        company: companyFacts(person),
        engagement: engagement.get(person.id) ?? NO_ENGAGEMENT,
      };
      const result = scoreLead(facts, config, now);
      byTier[result.tier] += 1;
      return {
        organizationId,
        personId: person.id,
        companyId: person.company_id,
        fit: result.fit,
        intent: result.intent,
        score: result.score,
        tier: result.tier,
        excluded: result.tier === "X",
        reasons: result.reasons,
        modelVersion: SCORING_MODEL_VERSION,
        computedAt: now,
      };
    });

    await db
      .insert(leadScores)
      .values(rows)
      .onConflictDoUpdate({
        target: [leadScores.organizationId, leadScores.personId],
        set: {
          companyId: sql`excluded.company_id`,
          fit: sql`excluded.fit`,
          intent: sql`excluded.intent`,
          score: sql`excluded.score`,
          tier: sql`excluded.tier`,
          excluded: sql`excluded.excluded`,
          reasons: sql`excluded.reasons`,
          modelVersion: sql`excluded.model_version`,
          computedAt: sql`excluded.computed_at`,
        },
      });

    scored += people.length;
    after = people[people.length - 1]!.id;
    if (people.length < BATCH) break;
  }

  return { scored, byTier, computedAt: now.toISOString() };
}

// ---------------------------------------------------------------------------
// Reading scores
// ---------------------------------------------------------------------------

export async function listScoredLeads(options: { tier?: LeadTier | null; limit?: number; offset?: number } = {}): Promise<ScoredLeadsResponse> {
  const organizationId = currentOrganizationId();
  const limit = Math.min(200, Math.max(1, Math.floor(options.limit ?? 50)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  const [rows, counts] = await Promise.all([
    db.execute<{
      person_id: string; name: string | null; title: string | null; email: string | null;
      company_name: string | null; company_domain: string | null;
      fit: number; intent: number; score: number; tier: LeadTier; reasons: ScoredLeadRow["reasons"]; computed_at: Date | string;
    }>(sql`
      SELECT s.person_id,
             coalesce(nullif(p.full_name, ''), nullif(concat_ws(' ', p.first_name, p.last_name), '')) AS name,
             p.title, p.email, c.name AS company_name, c.domain AS company_domain,
             s.fit, s.intent, s.score, s.tier, s.reasons, s.computed_at
      FROM lead_scores s
      JOIN people p ON p.id = s.person_id AND p.organization_id = ${organizationId}
      LEFT JOIN companies c ON c.id = p.company_id AND c.organization_id = ${organizationId}
      WHERE s.organization_id = ${organizationId}
        ${options.tier ? sql`AND s.tier = ${options.tier}` : sql``}
      ORDER BY s.score DESC, s.intent DESC, s.person_id
      LIMIT ${limit} OFFSET ${offset}`),
    db
      .select({ tier: leadScores.tier, count: sql<number>`count(*)::int`, computedAt: sql<Date | string | null>`max(${leadScores.computedAt})` })
      .from(leadScores)
      .where(and(inOrg(leadScores)))
      .groupBy(leadScores.tier),
  ]);

  const byTier = emptyTierCounts();
  let latest: Date | null = null;
  for (const row of counts) {
    byTier[row.tier] = Number(row.count);
    const at = asDate(row.computedAt);
    if (at && (!latest || at > latest)) latest = at;
  }
  const total = options.tier ? byTier[options.tier] : Object.values(byTier).reduce((a, b) => a + b, 0);

  return {
    leads: [...rows].map((row) => ({
      personId: row.person_id,
      name: row.name,
      title: row.title,
      email: row.email,
      companyName: row.company_name,
      companyDomain: row.company_domain,
      fit: Number(row.fit),
      intent: Number(row.intent),
      score: Number(row.score),
      tier: row.tier,
      reasons: row.reasons ?? [],
      computedAt: (asDate(row.computed_at) ?? new Date(0)).toISOString(),
    })),
    total,
    byTier,
    computedAt: latest ? latest.toISOString() : null,
  };
}

/** The scores of specific people (for the People list). */
export async function scoresForPeople(personIds: readonly string[]): Promise<Map<string, { score: number; tier: LeadTier }>> {
  if (!personIds.length) return new Map();
  const rows = await db
    .select({ personId: leadScores.personId, score: leadScores.score, tier: leadScores.tier })
    .from(leadScores)
    .where(and(inOrg(leadScores), sql`${leadScores.personId} = ANY(${uuidArray(personIds)})`))
    .orderBy(desc(leadScores.score), asc(leadScores.personId));
  return new Map(rows.map((row) => [row.personId, { score: row.score, tier: row.tier }]));
}
