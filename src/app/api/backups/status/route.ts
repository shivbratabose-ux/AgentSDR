import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { backupHealthFor } from "@/lib/backups/status.server";
import { crmOperationErrorResponse } from "@/lib/crm/api";

export const dynamic = "force-dynamic";

/** Health of the daily backups; `backups` is null for anyone who does not run this copy. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => Response.json({ backups: await backupHealthFor(ctx) }));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
