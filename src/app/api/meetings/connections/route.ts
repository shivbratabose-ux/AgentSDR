import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { listMemberConnections } from "@/lib/meetings/connections";
import { currentGoogleRedirectUri, googleOAuthConfig } from "@/lib/meetings/google";
import { currentOutlookRedirectUri } from "@/lib/meetings/outlook";
import { isPlatformConnected } from "@/lib/platform/credentials";
import type { MeetingConnectionsResponse } from "@/lib/meetings/types";
import { isLocalOrigin } from "@/lib/meetings/fathomRules";
import { publicAppUrl } from "@/lib/http/publicAppUrl";

/** GET /api/meetings/connections — the team's calendar and Fathom connections, for Settings → Meetings & calls. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      const body: MeetingConnectionsResponse = {
        googleConfigured: googleOAuthConfig() !== null,
        googleRedirectUri: currentGoogleRedirectUri(),
        outlookConfigured: await isPlatformConnected("microsoft"),
        outlookRedirectUri: currentOutlookRedirectUri(),
        fathomAvailable: true,
        fathomWebhooksLocal: isLocalOrigin(publicAppUrl()),
        connections: await listMemberConnections(ctx.userId),
      };
      return Response.json(body);
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
