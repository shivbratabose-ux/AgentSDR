/**
 * Lead scoring: the organization's Ideal Customer Profile and each person's
 * latest score against it (src/lib/scoring/).
 *
 * Run with:  bun run scripts/create-lead-scoring-tables.ts
 *
 * - icp_profiles (scoped) — one row per organization; `config` is an
 *   IcpConfig (src/lib/scoring/icp.ts). No row = the default profile.
 * - lead_scores (scoped) — one row per person per organization: fit, intent,
 *   score (0–100), tier (A/B/C/D, X = excluded) and the reasons. Derived:
 *   a recompute rebuilds it, so it cascades away with the person.
 *
 * Additive, idempotent (every statement guarded) and in one transaction.
 * After it: `bun run db:schema:dump` so a fresh install gets the tables.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS icp_profiles (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  config jsonb NOT NULL,
  updated_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT icp_profiles_config_chk CHECK (jsonb_typeof(config) = 'object')
);
CREATE UNIQUE INDEX IF NOT EXISTS icp_profiles_org_uq ON icp_profiles (organization_id);

CREATE TABLE IF NOT EXISTS lead_scores (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  company_id uuid REFERENCES companies(id) ON DELETE SET NULL,
  fit smallint NOT NULL,
  intent smallint NOT NULL,
  score smallint NOT NULL,
  tier text NOT NULL,
  excluded boolean NOT NULL DEFAULT false,
  reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  model_version text NOT NULL,
  computed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lead_scores_range_chk CHECK (
    fit BETWEEN 0 AND 100 AND intent BETWEEN 0 AND 100 AND score BETWEEN 0 AND 100
  ),
  CONSTRAINT lead_scores_tier_chk CHECK (tier IN ('A', 'B', 'C', 'D', 'X')),
  CONSTRAINT lead_scores_reasons_chk CHECK (jsonb_typeof(reasons) = 'array')
);
CREATE UNIQUE INDEX IF NOT EXISTS lead_scores_org_person_uq ON lead_scores (organization_id, person_id);
CREATE INDEX IF NOT EXISTS lead_scores_org_score_idx ON lead_scores (organization_id, score);
CREATE INDEX IF NOT EXISTS lead_scores_company_idx ON lead_scores (company_id);
`;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set — copy .env.example to .env.local and fill it in");
  const client = new Client({
    connectionString: url,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(DDL);
    await client.query("COMMIT");
    console.log("Lead scoring tables are in place: icp_profiles, lead_scores.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
