import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { withOrgContext } from "@/lib/auth/context";
import { exportOrganization } from "@/lib/privacy/export.server";
import { organizationActor, requirePrivacyManager } from "@/lib/privacy/requests.server";
import { zipResponse } from "@/lib/privacy/zipResponse";

/** GET: everything the organization has in AgentSDR, as a ZIP. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePrivacyManager(ctx);
      return zipResponse(await exportOrganization(organizationActor(ctx)), "everything");
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
