/**
 * A sending mailbox can be a Microsoft 365 one, not only Google Workspace.
 *
 * Run with:  bun run scripts/add-mailbox-provider.ts
 *
 * - outreach_mailboxes.provider: whose mailbox it is (src/lib/outreach/
 *   mailProvider.ts). Every existing mailbox is 'google', the default.
 *
 * Additive and idempotent. Run it before the code that reads the column is
 * deployed. Keep in sync with src/lib/outreach/schema.ts.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE outreach_mailboxes ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'google';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'outreach_mailboxes_provider_chk' AND conrelid = 'outreach_mailboxes'::regclass) THEN
    ALTER TABLE outreach_mailboxes ADD CONSTRAINT outreach_mailboxes_provider_chk CHECK (provider IN ('google', 'microsoft'));
  END IF;
END $$;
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
    console.log("outreach_mailboxes.provider is in place.");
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
