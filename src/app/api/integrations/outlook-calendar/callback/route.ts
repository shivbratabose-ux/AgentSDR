import { after, NextResponse, type NextRequest } from "next/server";
import { isAuthContextError, requireOrgContext } from "@/lib/auth/context";
import { publicAppUrl } from "@/lib/http/publicAppUrl";
import { saveOutlookConnection } from "@/lib/meetings/connections";
import { OUTLOOK_NONCE_COOKIE, verifyOAuthState } from "@/lib/meetings/oauthState";
import { currentOutlookRedirectUri, exchangeOutlookCode, outlookCalendarOwner } from "@/lib/meetings/outlook";
import { grantsOutlookCalendarRead, OUTLOOK_CALENDAR_PATH, outlookSignInRefusal } from "@/lib/meetings/outlookRules";
import { syncOutlookConnection } from "@/lib/meetings/outlookSync";
import type { OutlookConnectErrorCode } from "@/lib/meetings/types";
import { isPlatformNotConnectedError } from "@/lib/platform/credentials";
import { GraphError } from "@/lib/platform/microsoft";
import { runInOrganization } from "@/lib/tenancy/scope";

const SETTINGS_PATH = "/settings/meetings";

/** Why the sign-in could not be finished, for the person who tried. */
function failureCode(error: unknown): OutlookConnectErrorCode {
  if (isPlatformNotConnectedError(error)) return "outlook_not_configured";
  if (error instanceof GraphError && /^sign_in_failed \((invalid_client|unauthorized_client)\)/.test(error.code)) return "outlook_app_secret";
  if (error instanceof GraphError && !error.code.startsWith("sign_in_") && error.status >= 400 && error.status < 500 && error.status !== 429) return "outlook_no_calendar";
  return "outlook_exchange_failed";
}

/**
 * GET /api/integrations/outlook-calendar/callback — Microsoft sends the
 * person back here. The same checks as Google's callback: a signed-in
 * session, and a state that is ours, unexpired, this person's in this
 * organization and bound to this browser. Lands on Settings → Meetings &
 * calls with `?connected=outlook` or `?error=<code>`.
 */
export async function GET(request: NextRequest) {
  const base = publicAppUrl() ?? request.nextUrl.origin;
  const back = (query: { connected: "outlook" } | { error: OutlookConnectErrorCode }) => {
    const url = new URL(SETTINGS_PATH, base);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const response = NextResponse.redirect(url);
    response.cookies.set(OUTLOOK_NONCE_COOKIE, "", { httpOnly: true, path: OUTLOOK_CALENDAR_PATH, maxAge: 0 });
    return response;
  };

  let ctx;
  try {
    ctx = await requireOrgContext(request);
  } catch (error) {
    if (!isAuthContextError(error)) throw error;
    const signIn = new URL("/sign-in", base);
    signIn.searchParams.set("from", SETTINGS_PATH);
    return NextResponse.redirect(signIn);
  }

  const params = request.nextUrl.searchParams;
  const secret = process.env.BETTER_AUTH_SECRET;
  const redirectUri = currentOutlookRedirectUri();
  if (!secret || !redirectUri) return back({ error: "outlook_not_configured" });
  const { organizationId, userId } = ctx;
  const state = verifyOAuthState(params.get("state"), {
    secret,
    cookieNonce: request.cookies.get(OUTLOOK_NONCE_COOKIE)?.value,
    organizationId,
    userId,
    purpose: "outlook-calendar",
  });
  if (!state) return back({ error: "outlook_invalid_state" });
  const refused = params.get("error");
  if (refused) return back({ error: outlookSignInRefusal(refused, params.get("error_description")) });
  const code = params.get("code");
  if (!code) return back({ error: "outlook_exchange_failed" });

  let connection;
  try {
    // The app's credentials are the organization's, so its scope is open from here on.
    connection = await runInOrganization(organizationId, async () => {
      const token = await exchangeOutlookCode(code, redirectUri);
      if (!grantsOutlookCalendarRead(token.scope)) return "outlook_calendar_scope_missing" as const;
      if (!token.refreshToken) return "outlook_no_refresh_token" as const;
      const accountEmail = await outlookCalendarOwner(token);
      if (!accountEmail) return "outlook_no_calendar" as const;
      return saveOutlookConnection({ userId, accountEmail, credentials: { refreshToken: token.refreshToken, scope: token.scope } });
    });
  } catch (error) {
    console.warn(`[meetings] connecting an Outlook calendar failed: ${error instanceof Error ? error.message : String(error)}`);
    return back({ error: failureCode(error) });
  }
  if (typeof connection === "string") return back({ error: connection });

  const connectionId = connection.id;
  // after() may not carry the request's async context, so the scope is opened inside it.
  after(() =>
    runInOrganization(organizationId, () => syncOutlookConnection(connectionId)).catch((error) => {
      console.warn(`[meetings] first sync of ${connectionId} failed: ${error instanceof Error ? error.message : String(error)}`);
    }),
  );
  return back({ connected: "outlook" });
}
