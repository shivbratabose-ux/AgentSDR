import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { exportOwnMemory, exportSharedMemory } from "@/lib/privacy/export.server";
import { organizationActor, requirePrivacyManager } from "@/lib/privacy/requests.server";
import { zipResponse } from "@/lib/privacy/zipResponse";

/** GET: what the AI knows about how the signed-in person writes. ?scope=shared: every summary and note, for owners and admins. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      if (request.nextUrl.searchParams.get("scope") !== "shared") return zipResponse(await exportOwnMemory(ctx.userId), "my-memory");
      requirePrivacyManager(ctx);
      return zipResponse(await exportSharedMemory(organizationActor(ctx)), "summaries-and-notes");
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
