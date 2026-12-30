import type { NextRequest } from "next/server";
import { runConfirmed } from "@/lib/assistant/chat.server";
import { parseCall } from "@/lib/assistant/rules";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmRequestError, requireCrmMutationContext } from "@/lib/crm/http";

export const dynamic = "force-dynamic";

/** POST { call } → { message, failed }. The person pressed Confirm on this call's card. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const body = (await request.json().catch(() => null)) as { call?: unknown } | null;
    const call = parseCall(body?.call);
    if (!call) throw new CrmRequestError("call is not valid", 400, "INVALID_CALL");
    return Response.json(await runConfirmed(ctx, call));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
