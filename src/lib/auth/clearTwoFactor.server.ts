import "server-only";

import { and, eq, like, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { sessions, twoFactors, users, verifications } from "./schema";

// On its own, away from the Better Auth instance: scripts/reset-two-factor.ts
// has to run with nothing configured but the database.

/**
 * Turns two-factor sign-in off for someone who lost their phone, and ends
 * every session they have: the phone may still be signed in. They get in with
 * their password and can set it up again. Returns false when it was not on.
 */
export async function clearTwoFactor(userId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const cleared = await tx
      .update(users)
      .set({ twoFactorEnabled: false })
      .where(and(eq(users.id, userId), eq(users.twoFactorEnabled, true)))
      .returning({ id: users.id });
    if (cleared.length === 0) return false;
    await tx.delete(twoFactors).where(eq(twoFactors.userId, userId));
    await tx.delete(sessions).where(eq(sessions.userId, userId));
    // Sign-ins waiting for a code, and any remembered devices.
    await tx
      .delete(verifications)
      .where(and(eq(verifications.value, userId), or(like(verifications.identifier, "2fa-%"), like(verifications.identifier, "trust-device-%"))));
    return true;
  });
}
