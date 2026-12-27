/**
 * People somebody contacted outside AgentSDR (Today → New leads to contact).
 *
 * Run with:  bun run scripts/create-people-contacted.ts
 *
 * - people_contacted: one row per person a colleague marked as contacted, with
 *   who marked it and when. No row means nobody did; undoing deletes the row.
 *   Its organization is the person's.
 *
 * Additive and idempotent. Run it before the code that reads the table is
 * deployed. Keep in sync with src/lib/leads/schema.ts.
 */
import { Client } from "pg";

const DDL = `
CREATE TABLE IF NOT EXISTS people_contacted (
  person_id uuid PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
  marked_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  marked_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS people_contacted_marked_by_idx
  ON people_contacted (marked_by_user_id);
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
    console.log("Contacted marks are in place.");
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
