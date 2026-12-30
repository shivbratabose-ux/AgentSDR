import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { deleteOrganization } from "@/lib/privacy/deletion.server";
import { requirePassword } from "@/lib/privacy/password.server";
import { runInOrganization } from "@/lib/tenancy/scope";

/** DELETE { name, password }: deletes the organization and everything in it. Owners only. */
export async function DELETE(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const body = (await request.json()) as { name?: unknown; password?: unknown } | null;
    await requirePassword(ctx.userId, body?.password, request.headers);
    await runInOrganization(ctx.organizationId, () => deleteOrganization(ctx, body?.name));
    return Response.json({ deleted: true });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
