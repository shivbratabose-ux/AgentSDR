import type { NextRequest } from "next/server";
import { runNow } from "@/lib/automations/run.server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { runInOrganization } from "@/lib/tenancy/scope";

export const dynamic = "force-dynamic";

/** Runs it once now, outside its schedule. */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      await runNow(ctx, parseUuid((await params).id, "id"));
      return Response.json({ ok: true });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
