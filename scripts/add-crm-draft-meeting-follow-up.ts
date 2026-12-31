/**
 * Follow-up emails after a meeting.
 *
 * Run with:  bun run scripts/add-crm-draft-meeting-follow-up.ts
 *
 * - crm_drafts.meeting_follow_up: the meeting a draft follows up, as it was
 *   given to the AI, and the time the lead was waiting for before the draft
 *   was asked for (src/lib/crm/schema.ts, CrmDraftMeetingFollowUp). Null for
 *   every other draft.
 *
 * Additive and idempotent. Run it before the code that reads the column is
 * deployed. Keep in sync with src/lib/crm/schema.ts.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE crm_drafts ADD COLUMN IF NOT EXISTS meeting_follow_up jsonb;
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
    console.log("Follow-up emails after a meeting are in place.");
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
