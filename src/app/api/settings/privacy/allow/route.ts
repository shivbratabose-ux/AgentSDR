import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { allowAgain } from "@/lib/privacy/requests.server";
import { runInOrganization } from "@/lib/tenancy/scope";

/** POST { identity }: lets an erased person (by email or LinkedIn address) be added again. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const body = (await request.json()) as { identity?: unknown } | null;
    const identity = typeof body?.identity === "string" ? body.identity : "";
    const result = await runInOrganization(ctx.organizationId, () => allowAgain(ctx, identity));
    if (!result) return Response.json({ error: "Nobody with that address was erased." }, { status: 404 });
    return Response.json(result);
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
