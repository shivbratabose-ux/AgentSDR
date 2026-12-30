import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { leadsOfAutomation } from "@/lib/automations/run.server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid } from "@/lib/crm/categories";

export const dynamic = "force-dynamic";

/** The leads it finds right now; which ones it found earlier is not kept. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    return await withOrgContext(request, async (ctx) =>
      Response.json(await leadsOfAutomation(ctx, parseUuid((await params).id, "id")), { headers: { "Cache-Control": "no-store" } }));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
