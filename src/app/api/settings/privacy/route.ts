import type { NextRequest } from "next/server";
import { crmOperationErrorResponse, requireParsed } from "@/lib/crm/api";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { withOrgContext } from "@/lib/auth/context";
import { organizationActor, privacyOverview, requirePrivacyManager } from "@/lib/privacy/requests.server";
import { retentionPreview, saveRetention } from "@/lib/privacy/retention.server";
import { parseRetention } from "@/lib/privacy/rules";
import { runInOrganization } from "@/lib/tenancy/scope";

/** GET: the periods, what they would delete today, and the log. Owners and admins. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => Response.json(await privacyOverview(ctx)));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

/** PUT { quietLeadMonths, recordingMonths, technicalDays, preview? }: saves the periods, or with `preview` only counts. */
export async function PUT(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    requirePrivacyManager(ctx);
    const body = (await request.json()) as Record<string, unknown> | null;
    const value = requireParsed(parseRetention(body));
    return await runInOrganization(ctx.organizationId, async () => {
      const due = await retentionPreview(value);
      if (body?.preview !== true) await saveRetention(value, organizationActor(ctx));
      return Response.json({ settings: value, due });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
