/**
 * The daily briefing (Settings → Notifications) and people's own automations
 * (CRM → Automations).
 *
 * Run with:  bun run scripts/add-briefing-and-automations.ts
 *
 * - notification_preferences.briefing_at / briefing_weekdays: when a person
 *   wants their briefing, in the organization's time zone. NULL is off, so
 *   nobody gets one until they ask.
 * - automations: what to look for, when, and what to do (tell its owner, or
 *   add a task). Nothing here can send a message to a lead.
 * - automation_runs: when each ran and how many leads it found, never who.
 * - crm_record_tasks.automation_id: which automation made a task, so the same
 *   lead is not given it twice.
 *
 * Additive and idempotent. Run it BEFORE the code is deployed: reading tasks
 * and notification settings needs the new columns. Keep in sync with
 * src/lib/automations/schema.ts, src/lib/notifications/schema.ts,
 * src/lib/crm/schema.ts and db/schema.sql.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE notification_preferences ADD COLUMN IF NOT EXISTS briefing_at text;
ALTER TABLE notification_preferences ADD COLUMN IF NOT EXISTS briefing_weekdays boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS automations (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  schedule jsonb NOT NULL,
  scope jsonb NOT NULL,
  action jsonb NOT NULL,
  max_leads integer NOT NULL DEFAULT 25,
  last_slot timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT automations_max_leads_chk CHECK (max_leads BETWEEN 1 AND 100)
);
CREATE INDEX IF NOT EXISTS automations_org_idx ON automations (organization_id, created_at);
CREATE INDEX IF NOT EXISTS automations_user_idx ON automations (user_id);

CREATE TABLE IF NOT EXISTS automation_runs (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  automation_id uuid NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  manual boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'running',
  found integer NOT NULL DEFAULT 0,
  done integer NOT NULL DEFAULT 0,
  error text,
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  CONSTRAINT automation_runs_status_chk CHECK (status IN ('running', 'ok', 'failed'))
);
CREATE INDEX IF NOT EXISTS automation_runs_automation_idx ON automation_runs (automation_id, started_at);
CREATE INDEX IF NOT EXISTS automation_runs_org_idx ON automation_runs (organization_id);

ALTER TABLE crm_record_tasks ADD COLUMN IF NOT EXISTS automation_id uuid;
DO $$ BEGIN
  ALTER TABLE crm_record_tasks ADD CONSTRAINT crm_record_tasks_automation_fk
    FOREIGN KEY (automation_id) REFERENCES automations(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
CREATE INDEX IF NOT EXISTS crm_record_tasks_automation_idx ON crm_record_tasks (automation_id, crm_record_id) WHERE automation_id IS NOT NULL;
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
    console.log("The daily briefing and automations are in place.");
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
