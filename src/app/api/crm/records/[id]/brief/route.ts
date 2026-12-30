import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmConfigurationValidationError, parseUuid } from "@/lib/crm/categories";
import { meetingBrief } from "@/lib/meetings/brief.server";

export const dynamic = "force-dynamic";

/** GET /api/crm/records/:id/brief?before=<when the meeting starts>: what to know before it. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(request, async () => {
      const id = parseUuid((await params).id, "record id");
      const before = new Date(request.nextUrl.searchParams.get("before") ?? Date.now());
      if (Number.isNaN(before.getTime())) throw new CrmConfigurationValidationError("before must be a date and time");
      return Response.json(await meetingBrief(id, before), { headers: { "Cache-Control": "no-store" } });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
