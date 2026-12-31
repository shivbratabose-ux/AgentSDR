/**
 * Promises found in email conversations (Master Inbox).
 *
 * Run with:  bun run scripts/add-inbox-promises.ts
 *
 * - inbox_thread_insights.promises: what either side said they would do, with
 *   the words it was read from, the date if one was named, and the task made
 *   from it (src/lib/inbox/promises.ts). Null means the conversation was
 *   summarized before promises were looked for.
 *
 * Additive and idempotent. Run it before the code that reads the column is
 * deployed. Keep in sync with src/lib/inbox/schema.ts.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE inbox_thread_insights ADD COLUMN IF NOT EXISTS promises jsonb;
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
    console.log("Promises in email conversations are in place.");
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
