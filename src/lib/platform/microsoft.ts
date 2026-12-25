/**
 * Signing in to Microsoft Graph through an organization's own Entra app:
 * as the app itself (mail, src/lib/outreach/graphMail.ts, and the check made
 * when the credentials are saved), or for a person who signed in to it
 * (their calendar, src/lib/meetings/outlook.ts).
 */
import type { PlatformCredentials } from "./catalog";

const TIMEOUT_MS = 30_000;

/** Microsoft answered with an error: its HTTP status, and its code at the start of the message. */
export class GraphError extends Error {
  constructor(readonly status: number, readonly code: string, readonly detail: string) {
    super(`${code}: ${detail}`);
    this.name = "GraphError";
  }
}

/** A tenant is part of the sign-in URL: a directory id or one of its domains, never a shared endpoint like "common". */
export function normalizeTenantId(value: string): string {
  const tenant = value.trim().toLowerCase();
  const guid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const domain = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
  if (!guid.test(tenant) && !domain.test(tenant)) {
    throw new Error("Directory (tenant) ID must look like 00000000-0000-0000-0000-000000000000, or be your domain, like yourcompany.onmicrosoft.com");
  }
  return tenant;
}

/** Microsoft's sign-in refusals in words an admin can act on; null for one we do not know. */
export function explainSignInError(description: string): string | null {
  if (/AADSTS7000222/.test(description)) return "The client secret has expired. Create a new one in Microsoft Entra and save it here";
  if (/AADSTS7000215/.test(description)) return "Microsoft rejected the client secret. Paste the secret's Value, not its Secret ID";
  if (/AADSTS700016/.test(description)) return "Microsoft found no app with this Application (client) ID in that directory";
  if (/AADSTS90002|AADSTS900023/.test(description)) return "Microsoft found no directory with this tenant ID";
  return null;
}

export type GraphToken = { value: string; expires: number };

type TokenBody = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
};

/**
 * One call to the directory's token endpoint as the organization's app.
 * Throws a GraphError: sign_in_failed (<Microsoft's error>) when Microsoft
 * refuses, sign_in_unavailable when it may work later.
 */
async function requestToken(credentials: PlatformCredentials["microsoft"], grant: Record<string, string>): Promise<TokenBody & { access_token: string }> {
  const response = await fetch(`https://login.microsoftonline.com/${normalizeTenantId(credentials.tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: credentials.clientId, client_secret: credentials.clientSecret, ...grant }).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = (await response.json().catch(() => null)) as TokenBody | null;
  if (!response.ok || !body?.access_token) {
    const description = body?.error_description?.split(/\r?\n/)[0] ?? `Microsoft sign-in answered ${response.status}`;
    const temporary = response.ok || response.status >= 500 || response.status === 408 || response.status === 429 || body?.error === "temporarily_unavailable";
    throw new GraphError(response.status, `${temporary ? "sign_in_unavailable" : "sign_in_failed"} (${body?.error ?? response.status})`, explainSignInError(description) ?? description);
  }
  return { ...body, access_token: body.access_token };
}

/** Signs the app itself in (application permissions). */
export async function requestGraphToken(credentials: PlatformCredentials["microsoft"]): Promise<GraphToken> {
  const body = await requestToken(credentials, { grant_type: "client_credentials", scope: "https://graph.microsoft.com/.default" });
  // Renewed a little early, so a token never expires mid-request.
  return { value: body.access_token, expires: Date.now() + ((body.expires_in ?? 3600) - 300) * 1000 };
}

/** A person's own access through the app (delegated permissions). */
export type PersonToken = { accessToken: string; refreshToken: string | null; scope: string | null; idToken: string | null };

/** For a person who signed in: the code they came back with, or the refresh token kept since. */
export async function requestPersonToken(
  credentials: PlatformCredentials["microsoft"],
  grant: { code: string; redirectUri: string } | { refreshToken: string },
  scope: string,
): Promise<PersonToken> {
  const body = await requestToken(credentials, "code" in grant
    ? { grant_type: "authorization_code", code: grant.code, redirect_uri: grant.redirectUri, scope }
    : { grant_type: "refresh_token", refresh_token: grant.refreshToken, scope });
  return { accessToken: body.access_token, refreshToken: body.refresh_token ?? null, scope: body.scope ?? null, idToken: body.id_token ?? null };
}

/** The person has to sign in again: their access was revoked or expired, or Microsoft wants to see them. */
export function needsPersonSignIn(error: unknown): boolean {
  return error instanceof GraphError && /^sign_in_failed \((invalid_grant|interaction_required|login_required|consent_required)\)$/.test(error.code);
}
