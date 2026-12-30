import type { NextRequest } from "next/server";
import { findLeads } from "@/lib/automations/run.server";
import { parseAutomation } from "@/lib/automations/rules";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmConfigurationValidationError, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";

const SHOWN = 5;

/** What the form as filled in would find now, before it is saved. Changes nothing. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const input = parseAutomation(await readCrmJson(request));
      if ("error" in input) throw new CrmConfigurationValidationError(input.error);
      return Response.json(await findLeads(input.scope, ctx.userId, { limit: SHOWN }));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
