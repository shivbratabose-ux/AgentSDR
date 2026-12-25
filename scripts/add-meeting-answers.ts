/**
 * "What happened in the meeting?" (docs/crm/meeting-answers-plan.md).
 *
 * Run with:  bun run scripts/add-meeting-answers.ts
 *
 * On crm_meetings (src/lib/crm/schema.ts, kept in sync by hand):
 * - answer text — what a person said happened (src/lib/crm/meetingAnswerRules.ts:
 *   next_step, no_show, rescheduled, not_interested, not_now, undecided,
 *   will_install, app_installed); NULL = not answered, or answered before answers existed
 *   (outcome alone).
 * - answer_notes text — what they wrote about the call.
 * - provider may now be 'fathom': a meeting made from a recorded call that
 *   no calendar event or booking stands for.
 *
 * On call_recordings (src/lib/meetings/schema.ts):
 * - review_state text NOT NULL DEFAULT 'none' — 'ignored' takes a recording
 *   nobody will link (an internal call) off Meetings → Not linked.
 *
 * Additive, idempotent (every DDL guarded) and in one transaction. Run it
 * before the code that reads these columns is deployed.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE crm_meetings ADD COLUMN IF NOT EXISTS answer text;
ALTER TABLE crm_meetings ADD COLUMN IF NOT EXISTS answer_notes text;
ALTER TABLE crm_meetings DROP CONSTRAINT IF EXISTS crm_meetings_answer_chk;
ALTER TABLE crm_meetings ADD CONSTRAINT crm_meetings_answer_chk CHECK (answer IS NULL OR answer IN
  ('next_step', 'no_show', 'rescheduled', 'not_interested', 'not_now', 'undecided', 'will_install', 'app_installed'));
ALTER TABLE crm_meetings DROP CONSTRAINT IF EXISTS crm_meetings_provider_chk;
ALTER TABLE crm_meetings ADD CONSTRAINT crm_meetings_provider_chk CHECK (provider IN ('calcom', 'google_calendar', 'outlook_calendar', 'fathom'));

ALTER TABLE call_recordings ADD COLUMN IF NOT EXISTS review_state text NOT NULL DEFAULT 'none';
ALTER TABLE call_recordings DROP CONSTRAINT IF EXISTS call_recordings_review_state_chk;
ALTER TABLE call_recordings ADD CONSTRAINT call_recordings_review_state_chk CHECK (review_state IN ('none', 'ignored'));
`;

const EXPECTED: Array<[string, string]> = [
  ["crm_meetings", "answer"],
  ["crm_meetings", "answer_notes"],
  ["call_recordings", "review_state"],
];

async function main() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set — check .env.local");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.DATABASE_SSL === "disable" ? false : { rejectUnauthorized: false },
  });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    await client.query("SET statement_timeout = '5min'");
    await client.query("BEGIN");
    await client.query(DDL);
    for (const [table, column] of EXPECTED) {
      const { rowCount } = await client.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
        [table, column],
      );
      if (!rowCount) throw new Error(`Missing after migration: ${table}.${column}`);
    }
    await client.query("COMMIT");
    console.log("Meeting answers schema is in place.");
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
