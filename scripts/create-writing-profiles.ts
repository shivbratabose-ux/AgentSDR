/**
 * Personal writing profiles (Settings → Writing style).
 *
 * Run with:  bun run scripts/create-writing-profiles.ts
 *
 * - writing_profiles: how one person writes in one organization (tone,
 *   formality, length, sentence structure, vocabulary, greeting, closing
 *   phrase, default writing mode, example messages). One row per person and
 *   organization; no row means no profile.
 *
 * Additive and idempotent. Run it before the code that reads the table is
 * deployed. Keep in sync with src/lib/writing/schema.ts.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS writing_profiles (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tone text,
  formality text,
  length text,
  sentence_structure text,
  vocabulary text,
  greeting text,
  sign_off text,
  default_mode text,
  examples jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT writing_profiles_formality_chk CHECK (formality IN ('casual', 'neutral', 'formal')),
  CONSTRAINT writing_profiles_length_chk CHECK (length IN ('short', 'medium', 'long')),
  CONSTRAINT writing_profiles_default_mode_chk CHECK (default_mode IN ('executive', 'professional', 'conversational', 'persuasive', 'diplomatic', 'brief', 'thought_leadership'))
);
CREATE UNIQUE INDEX IF NOT EXISTS writing_profiles_org_user_uq
  ON writing_profiles (organization_id, user_id);
CREATE INDEX IF NOT EXISTS writing_profiles_user_idx
  ON writing_profiles (user_id);
`;

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set: check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("BEGIN");
    await client.query(DDL);
    await client.query("COMMIT");
    console.log("Writing profiles are in place.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
