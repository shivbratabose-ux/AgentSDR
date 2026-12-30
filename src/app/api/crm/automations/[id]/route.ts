import type { NextRequest } from "next/server";
import type { OrgContext } from "@/lib/auth/context";
import { changeAutomation, deleteAutomation } from "@/lib/automations/run.server";
import { parseAutomation } from "@/lib/automations/rules";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { assertExactKeys, assertObject, CrmConfigurationValidationError, parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";

type Params = { params: Promise<{ id: string }> };

async function run(request: NextRequest, { params }: Params, work: (ctx: OrgContext, id: string) => Promise<void>) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      await work(ctx, parseUuid((await params).id, "id"));
      return Response.json({ ok: true });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

/** PUT the whole automation. */
export function PUT(request: NextRequest, context: Params) {
  return run(request, context, async (ctx, id) => {
    const input = parseAutomation(await readCrmJson(request));
    if ("error" in input) throw new CrmConfigurationValidationError(input.error);
    await changeAutomation(ctx, id, input);
  });
}

/** PATCH { enabled } switches it on or off. */
export function PATCH(request: NextRequest, context: Params) {
  return run(request, context, async (ctx, id) => {
    const value = await readCrmJson(request);
    assertObject(value);
    assertExactKeys(value, ["enabled"]);
    if (typeof value.enabled !== "boolean") throw new CrmConfigurationValidationError("enabled must be true or false");
    await changeAutomation(ctx, id, { enabled: value.enabled });
  });
}

export function DELETE(request: NextRequest, context: Params) {
  return run(request, context, (ctx, id) => deleteAutomation(ctx, id));
}
