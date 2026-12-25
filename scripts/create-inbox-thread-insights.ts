/**
 * Conversation summaries and "no reply needed" marks (Master Inbox).
 *
 * Run with:  bun run scripts/create-inbox-thread-insights.ts
 *
 * - inbox_thread_insights: one row per inbox contact, holding the AI summary
 *   of their email conversation with the message it covers, and the email a
 *   person marked as needing no reply. No row means neither.
 *
 * Additive and idempotent. Run it before the code that reads the table is
 * deployed. Keep in sync with src/lib/inbox/schema.ts.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS inbox_thread_insights (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  contact_id uuid NOT NULL REFERENCES crm_leads(id) ON DELETE CASCADE,
  summary text,
  open_points jsonb NOT NULL DEFAULT '[]'::jsonb,
  urgency text,
  urgency_reason text,
  covered_message_id uuid,
  covered_message_at timestamptz,
  model text,
  summarized_at timestamptz,
  handled_message_id uuid,
  handled_by_user_id uuid,
  handled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inbox_thread_insights_urgency_chk CHECK (urgency IN ('high', 'normal', 'low'))
);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_thread_insights_contact_uq
  ON inbox_thread_insights (contact_id);
CREATE INDEX IF NOT EXISTS inbox_thread_insights_organization_idx
  ON inbox_thread_insights (organization_id);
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
    console.log("Inbox conversation summaries are in place.");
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
