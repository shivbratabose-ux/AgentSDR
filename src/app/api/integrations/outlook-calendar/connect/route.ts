import { NextResponse, type NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { newOAuthNonce, OAUTH_STATE_TTL_MS, OUTLOOK_NONCE_COOKIE, signOAuthState } from "@/lib/meetings/oauthState";
import { currentOutlookRedirectUri } from "@/lib/meetings/outlook";
import { OUTLOOK_CALENDAR_PATH, outlookAuthorizeUrl } from "@/lib/meetings/outlookRules";
import { getPlatformCredentials } from "@/lib/platform/credentials";

/**
 * GET /api/integrations/outlook-calendar/connect — "Connect my Outlook
 * Calendar": sends the signed-in person to their organization's Microsoft
 * sign-in (read-only calendar). As for Google, the state names the
 * organization and the person and is bound to this browser. 409 when the
 * organization has no Microsoft 365 app saved.
 */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      const app = await getPlatformCredentials("microsoft");
      const secret = process.env.BETTER_AUTH_SECRET;
      if (!app || !secret) {
        return Response.json({ error: "Microsoft 365 is not connected for your organization. An admin connects it in Settings → Email → Connection.", code: "MICROSOFT_NOT_CONFIGURED" }, { status: 409 });
      }
      const redirectUri = currentOutlookRedirectUri();
      if (!redirectUri) {
        return Response.json({ error: "This deployment has no public URL (BETTER_AUTH_URL) to receive Microsoft's answer.", code: "NO_PUBLIC_URL" }, { status: 409 });
      }
      const nonce = newOAuthNonce();
      const state = signOAuthState({ organizationId: ctx.organizationId, userId: ctx.userId, nonce }, secret, new Date(), "outlook-calendar");
      const response = NextResponse.redirect(outlookAuthorizeUrl({ tenantId: app.tenantId, clientId: app.clientId, redirectUri, state, loginHint: ctx.userEmail }));
      response.cookies.set(OUTLOOK_NONCE_COOKIE, nonce, {
        httpOnly: true,
        sameSite: "lax",
        secure: redirectUri.startsWith("https://"),
        path: OUTLOOK_CALENDAR_PATH,
        maxAge: Math.floor(OAUTH_STATE_TTL_MS / 1000),
      });
      return response;
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
