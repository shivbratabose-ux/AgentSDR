import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { withOrgContext } from "@/lib/auth/context";
import { parseUuid } from "@/lib/crm/categories";
import { zipResponse } from "@/lib/privacy/zipResponse";
import { exportPersonOnRequest } from "@/lib/privacy/requests.server";

/** GET: everything held about one person, as a ZIP. */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const personId = parseUuid((await params).id, "person id");
    return await withOrgContext(request, async (ctx) => zipResponse(await exportPersonOnRequest(ctx, personId), "person"));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
