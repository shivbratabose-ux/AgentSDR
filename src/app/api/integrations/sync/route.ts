import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { syncOrganizationCalendars } from "@/lib/meetings/calendarSync";
import { syncOrganizationFathom } from "@/lib/meetings/fathomSync";
import type { MeetingSyncResponse } from "@/lib/meetings/types";
import { runInOrganization } from "@/lib/tenancy/scope";

/**
 * POST /api/integrations/sync — "Sync now": reads every active
 * calendar connection of the current organization, and reconciles every
 * Fathom one (recordings since its last sync, less a day; any member may ask).
 * Works while PAUSE_MEETING_SYNC holds the scheduled job.
 */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const calendars = await syncOrganizationCalendars();
      const fathom = await syncOrganizationFathom();
      const body: MeetingSyncResponse = {
        connections: calendars.connections + fathom.connections,
        synced: calendars.synced + fathom.synced,
        failed: calendars.failed + fathom.failed,
        events: calendars.events,
        recordings: fathom.recordings,
      };
      return Response.json(body);
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
