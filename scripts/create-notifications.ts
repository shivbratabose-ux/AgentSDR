/**
 * Notifications: the bell in the app, and the email that can go with it.
 *
 * Run with:  bun run scripts/create-notifications.ts
 *
 * - notifications: one row per person per thing they were told about.
 *   dedupe_key names that thing, so the job that looks for due work can run
 *   every few minutes and tell each person once.
 * - notification_preferences: what a person switched off, and whether they
 *   also want email. No row means everything in the app and no email.
 *
 * Additive and idempotent. Run it before the code that reads these is
 * deployed. Keep in sync with src/lib/notifications/schema.ts.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS notifications (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  dedupe_key text NOT NULL,
  title text NOT NULL,
  body text,
  href text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz,
  emailed_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS notifications_org_user_key_uq
  ON notifications (organization_id, user_id, dedupe_key);
CREATE INDEX IF NOT EXISTS notifications_org_user_created_idx
  ON notifications (organization_id, user_id, created_at);
CREATE INDEX IF NOT EXISTS notifications_unread_idx
  ON notifications (organization_id, user_id) WHERE read_at IS NULL;
CREATE INDEX IF NOT EXISTS notifications_user_idx
  ON notifications (user_id);

CREATE TABLE IF NOT EXISTS notification_preferences (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  off_kinds jsonb NOT NULL DEFAULT '[]'::jsonb,
  email boolean NOT NULL DEFAULT false,
  last_emailed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS notification_preferences_org_user_uq
  ON notification_preferences (organization_id, user_id);
CREATE INDEX IF NOT EXISTS notification_preferences_user_idx
  ON notification_preferences (user_id);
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
    console.log("Notifications are in place.");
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
