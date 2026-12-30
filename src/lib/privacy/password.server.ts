import "server-only";

import { auth } from "@/lib/auth/server";
import { AuthContextError } from "@/lib/auth/context";
import { twoFactorStatus } from "@/lib/auth/twoFactor.server";

const TRIES = 5;
const WINDOW_MS = 15 * 60_000;
const FRESH_MS = 24 * 60 * 60_000;
const tries = new Map<string, { count: number; until: number }>();

/**
 * Asks for the password again before something that cannot be undone. People
 * who only sign in with Google have none: they must have signed in today.
 */
export async function requirePassword(userId: string, password: unknown, headers: Headers): Promise<void> {
  if (!(await twoFactorStatus(userId)).hasPassword) {
    const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
    if (session && Date.now() - new Date(session.session.createdAt).getTime() < FRESH_MS) return;
    throw new AuthContextError("Sign out and sign in again, then try once more.", 403, "FORBIDDEN");
  }
  const now = Date.now();
  const seen = tries.get(userId);
  const attempt = seen && seen.until > now ? seen : { count: 0, until: now + WINDOW_MS };
  if (attempt.count >= TRIES) throw new AuthContextError("Too many wrong passwords. Wait 15 minutes.", 403, "FORBIDDEN");
  tries.set(userId, { ...attempt, count: attempt.count + 1 });
  const ok = typeof password === "string" && password !== ""
    && (await auth.api.verifyPassword({ body: { password }, headers }).then((result) => result.status, () => false));
  if (!ok) throw new AuthContextError("That isn't your password.", 403, "FORBIDDEN");
  tries.delete(userId);
}
