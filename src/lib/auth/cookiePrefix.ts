import { getSessionCookie } from "better-auth/cookies";

export const DEFAULT_COOKIE_PREFIX = "better-auth";

/**
 * The start of every sign-in cookie's name. Browsers share cookies between
 * ports of one host, so two copies on localhost:3001 and :3002 would replace
 * each other's session and sign people out; giving one its own
 * AUTH_COOKIE_PREFIX keeps them apart. Changing it signs everyone out of that copy.
 */
export function authCookiePrefix(env: Record<string, string | undefined> = process.env): string {
  const value = env.AUTH_COOKIE_PREFIX?.trim();
  if (!value) return DEFAULT_COOKIE_PREFIX;
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(value)) {
    throw new Error("AUTH_COOKIE_PREFIX may hold only letters, digits, - and _ (at most 40)");
  }
  return value;
}

/** This copy's session cookie, unverified. Never call Better Auth's getSessionCookie directly: it assumes the default prefix. */
export function sessionCookie(request: Request): string | null {
  return getSessionCookie(request, { cookiePrefix: authCookiePrefix() });
}
