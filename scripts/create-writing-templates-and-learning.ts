/**
 * Saved message templates, and learning from the messages people send.
 *
 * Run with:  bun run scripts/create-writing-templates-and-learning.ts
 *
 * - writing_templates: messages kept to reuse, a person's own or shared with
 *   the organization.
 * - writing_learned_messages: messages a person wrote, edited or approved and
 *   that were sent, with customer details already removed.
 * - writing_profiles.learn_from_sent: the person's switch for the above.
 * - crm_drafts.edited_by_user_id: who wrote the draft's current text; NULL
 *   while it is the AI's, or when an AI assistant or API key wrote it.
 *
 * Additive and idempotent. Run it before the code that reads these is
 * deployed. Keep in sync with src/lib/writing/schema.ts and src/lib/crm/schema.ts.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS writing_templates (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  shared boolean NOT NULL DEFAULT false,
  name text NOT NULL,
  channel text,
  subject text,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT writing_templates_channel_chk CHECK (channel IN ('email', 'linkedin', 'whatsapp'))
);
CREATE INDEX IF NOT EXISTS writing_templates_org_name_idx
  ON writing_templates (organization_id, name);
CREATE INDEX IF NOT EXISTS writing_templates_user_idx
  ON writing_templates (created_by_user_id);

CREATE TABLE IF NOT EXISTS writing_learned_messages (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  draft_id uuid NOT NULL REFERENCES crm_drafts(id) ON DELETE CASCADE,
  channel text NOT NULL,
  kind text NOT NULL,
  first_draft text,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT writing_learned_messages_channel_chk CHECK (channel IN ('email', 'linkedin', 'whatsapp')),
  CONSTRAINT writing_learned_messages_kind_chk CHECK (kind IN ('edited', 'written', 'approved'))
);
CREATE UNIQUE INDEX IF NOT EXISTS writing_learned_messages_draft_uq
  ON writing_learned_messages (draft_id);
CREATE INDEX IF NOT EXISTS writing_learned_messages_org_user_idx
  ON writing_learned_messages (organization_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS writing_learned_messages_user_idx
  ON writing_learned_messages (user_id);

ALTER TABLE writing_profiles ADD COLUMN IF NOT EXISTS learn_from_sent boolean NOT NULL DEFAULT true;
ALTER TABLE crm_drafts ADD COLUMN IF NOT EXISTS edited_by_user_id uuid;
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
    console.log("Writing templates and learning are in place.");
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
