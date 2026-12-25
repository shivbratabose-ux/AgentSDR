import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { disconnectMemberConnection } from "@/lib/meetings/connections";
import { runInOrganization } from "@/lib/tenancy/scope";

/**
 * POST /api/integrations/outlook-calendar/disconnect — the signed-in person
 * disconnects their own Outlook calendar: the stored access is wiped (Microsoft
 * cannot revoke one app's). Meetings it already made stay.
 */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const disconnected = await disconnectMemberConnection(ctx.userId, "outlook_calendar");
      return Response.json({ ok: true, disconnected });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
