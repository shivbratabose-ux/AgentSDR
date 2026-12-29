import type { NextRequest } from "next/server";
import { resetMemberTwoFactor } from "@/lib/auth/twoFactor.server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { parseUuid } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";

/** DELETE: an owner or admin turns off a colleague's two-factor sign-in (a lost phone). */
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ userId: string }> }) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const reset = await resetMemberTwoFactor(ctx, parseUuid((await params).userId, "user id"));
    if (reset === null) return Response.json({ error: "Member not found" }, { status: 404 });
    return Response.json({ reset });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
