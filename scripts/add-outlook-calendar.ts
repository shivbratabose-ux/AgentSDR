/**
 * A person can connect an Outlook (Microsoft 365) calendar, not only a Google one.
 *
 * Run with:  bun run scripts/add-outlook-calendar.ts
 *
 * - member_connections.provider and crm_meetings.provider also accept
 *   'outlook_calendar'. No row changes.
 *
 * Idempotent. Run it before the code that writes the value is deployed. Keep
 * in sync with src/lib/meetings/schema.ts and src/lib/crm/schema.ts.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE member_connections DROP CONSTRAINT IF EXISTS member_connections_provider_chk;
ALTER TABLE member_connections ADD CONSTRAINT member_connections_provider_chk CHECK (provider IN ('google_calendar', 'outlook_calendar', 'fathom'));
ALTER TABLE crm_meetings DROP CONSTRAINT IF EXISTS crm_meetings_provider_chk;
ALTER TABLE crm_meetings ADD CONSTRAINT crm_meetings_provider_chk CHECK (provider IN ('calcom', 'google_calendar', 'outlook_calendar', 'fathom'));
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
    console.log("Outlook calendars are accepted.");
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
