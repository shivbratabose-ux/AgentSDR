import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmConfigurationValidationError, parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { correctMemory, forgetMemory } from "@/lib/memory/memory.server";
import { isMemoryKind, parseCorrection, type MemoryKind } from "@/lib/memory/rules";
import { runInOrganization } from "@/lib/tenancy/scope";

type Params = { params: Promise<{ kind: string; id: string }> };

async function run(request: NextRequest, { params }: Params, work: (kind: MemoryKind, id: string) => Promise<Response>) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const { kind, id } = await params;
      if (!isMemoryKind(kind)) throw new CrmConfigurationValidationError("kind must be conversation or meeting");
      return work(kind, parseUuid(id, "id"));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

/** PUT { summary, lists }: a person's correction. */
export function PUT(request: NextRequest, context: Params) {
  return run(request, context, async (kind, id) => {
    const correction = parseCorrection(kind, await readCrmJson(request));
    if ("error" in correction) throw new CrmConfigurationValidationError(correction.error);
    return Response.json({ item: await correctMemory(kind, id, correction) });
  });
}

export function DELETE(request: NextRequest, context: Params) {
  return run(request, context, async (kind, id) => {
    await forgetMemory(kind, id);
    return Response.json({ ok: true });
  });
}
