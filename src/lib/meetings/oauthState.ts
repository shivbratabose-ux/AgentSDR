/**
 * The `state` of the calendar OAuth flows (Google, Microsoft): who started it (organization,
 * user), a nonce that must equal the httpOnly cookie set on the same browser,
 * and an expiry — HMAC-SHA256-signed so the callback can trust it. Pure apart
 * from node:crypto; the secret is passed in (BETTER_AUTH_SECRET in the routes).
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type OAuthStatePayload = {
  /** Organization id. */
  o: string;
  /** User id. */
  u: string;
  /** Nonce, also in the cookie. */
  n: string;
  /** Expiry, epoch milliseconds. */
  e: number;
};

/** How long a started sign-in may take. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const OAUTH_NONCE_COOKIE = "asdr_gcal_nonce";
export const OUTLOOK_NONCE_COOKIE = "asdr_outlook_nonce";
/** Which sign-in a state belongs to: part of its signature, so one is never taken for the other. */
export type OAuthStatePurpose = "google-calendar" | "outlook-calendar";

export function newOAuthNonce(): string {
  return randomBytes(18).toString("base64url");
}

function sign(body: string, secret: string, purpose: OAuthStatePurpose): string {
  return createHmac("sha256", `agentsdr:${purpose}-state:${secret}`).update(body).digest("base64url");
}

export function signOAuthState(
  input: { organizationId: string; userId: string; nonce: string },
  secret: string,
  now: Date = new Date(),
  purpose: OAuthStatePurpose = "google-calendar",
): string {
  const payload: OAuthStatePayload = { o: input.organizationId, u: input.userId, n: input.nonce, e: now.getTime() + OAUTH_STATE_TTL_MS };
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${sign(body, secret, purpose)}`;
}

/**
 * The state's payload when its signature holds, it has not expired, its
 * nonce equals the cookie's, and it was started by this user in this
 * organization; otherwise null.
 */
export function verifyOAuthState(
  state: string | null | undefined,
  input: { secret: string; cookieNonce: string | null | undefined; organizationId: string; userId: string; now?: Date; purpose?: OAuthStatePurpose },
): OAuthStatePayload | null {
  if (!state || !input.cookieNonce) return null;
  const [body, signature, extra] = state.split(".");
  if (!body || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(body, input.secret, input.purpose ?? "google-calendar"));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  let payload: OAuthStatePayload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OAuthStatePayload;
  } catch {
    return null;
  }
  if (typeof payload?.e !== "number" || payload.e < (input.now ?? new Date()).getTime()) return null;
  const nonce = Buffer.from(String(payload.n ?? ""));
  const cookie = Buffer.from(input.cookieNonce);
  if (nonce.length === 0 || nonce.length !== cookie.length || !timingSafeEqual(nonce, cookie)) return null;
  if (payload.o !== input.organizationId || payload.u !== input.userId) return null;
  return payload;
}
