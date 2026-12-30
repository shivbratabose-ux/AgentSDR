import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { erasePersonOnRequest } from "@/lib/privacy/requests.server";
import { runInOrganization } from "@/lib/tenancy/scope";

/** DELETE { confirm }: erases everything about one person, for good. `confirm` is their email address. */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const personId = parseUuid((await params).id, "person id");
    const body = (await request.json()) as { confirm?: unknown } | null;
    return await runInOrganization(ctx.organizationId, async () => Response.json(await erasePersonOnRequest(ctx, personId, body?.confirm)));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
