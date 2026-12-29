/**
 * Turns off two-factor sign-in for one person who lost their phone and their
 * backup codes, when nobody in the app can: the only owner, or someone who
 * belongs to several organizations. Ends every session they have; they sign
 * in with their password and can set it up again.
 *
 *   bun --conditions=react-server scripts/reset-two-factor.ts name@company.com
 *
 * Whoever runs this must be sure who is asking. DATABASE_URL picks the
 * installation; add DATABASE_SSL=disable for the bundled Compose database.
 * Nothing else has to be set.
 */
import { eq } from "drizzle-orm";
import { clearTwoFactor } from "@/lib/auth/clearTwoFactor.server";
import { users } from "@/lib/auth/schema";
import { db } from "@/lib/db";

const email = process.argv[2]?.trim().toLowerCase();
if (!email) {
  console.error("Usage: bun --conditions=react-server scripts/reset-two-factor.ts name@company.com");
  process.exit(2);
}
const [user] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
if (!user) {
  console.error(`No account has the email ${email}.`);
  process.exit(1);
}
console.log(
  (await clearTwoFactor(user.id))
    ? `Two-factor sign-in is off for ${email}, and they are signed out everywhere.`
    : `Two-factor sign-in was not on for ${email}. Nothing changed.`,
);
process.exit(0);
