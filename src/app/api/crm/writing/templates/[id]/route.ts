import type { NextRequest } from "next/server";
import { crmOperationErrorResponse, requireParsed } from "@/lib/crm/api";
import { parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";
import { parseTemplateInput } from "@/lib/writing/templates";
import { deleteTemplate, updateTemplate } from "@/lib/writing/templates.server";

type Params = { params: Promise<{ id: string }> };

/** Replaces the template. */
export async function PUT(request: NextRequest, { params }: Params) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const id = parseUuid((await params).id, "template id");
      const input = requireParsed(parseTemplateInput(await readCrmJson(request)));
      return Response.json({ template: await updateTemplate(ctx, id, input) });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest, { params }: Params) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      await deleteTemplate(ctx, parseUuid((await params).id, "template id"));
      return Response.json({ deleted: true });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
