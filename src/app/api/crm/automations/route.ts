import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { createAutomation, listAutomations } from "@/lib/automations/run.server";
import { parseAutomation } from "@/lib/automations/rules";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmConfigurationValidationError, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";

export const dynamic = "force-dynamic";

/** The signed-in person's automations; everyone's for an owner or admin. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => Response.json(await listAutomations(ctx), { headers: { "Cache-Control": "no-store" } }));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const input = parseAutomation(await readCrmJson(request));
      if ("error" in input) throw new CrmConfigurationValidationError(input.error);
      const id = await createAutomation(ctx, input);
      return Response.json({ id }, { status: 201 });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
