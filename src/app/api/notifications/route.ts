import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { listNotifications } from "@/lib/notifications/store.server";

export const dynamic = "force-dynamic";

/** The signed-in person's own notices; there is no way to name another person. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => Response.json(await listNotifications(ctx.userId)));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
