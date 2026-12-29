/**
 * Two-factor sign-in (Settings → Security).
 *
 * Run with:  bun run scripts/add-two-factor.ts
 *
 * - users.two_factor_enabled: whether a password alone is refused for them.
 * - two_factors: the person's authenticator app and backup codes, encrypted
 *   with BETTER_AUTH_SECRET. No row means they never set it up.
 *
 * Additive and idempotent; nobody's sign-in changes until they turn it on.
 * Run it BEFORE the code is deployed: every sign-in reads the new column.
 * Keep in sync with src/lib/auth/schema.ts.
 */
import { Client } from "pg";

const DDL = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS two_factor_enabled boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS two_factors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  secret text NOT NULL,
  backup_codes text NOT NULL,
  verified boolean DEFAULT true,
  failed_verification_count integer DEFAULT 0,
  locked_until timestamptz
);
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
    console.log("Two-factor sign-in is in place.");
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
