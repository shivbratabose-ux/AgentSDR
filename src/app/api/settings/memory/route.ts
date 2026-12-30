import type { NextRequest } from "next/server";
import { withOrgContext } from "@/lib/auth/context";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmConfigurationValidationError } from "@/lib/crm/categories";
import { listMemory } from "@/lib/memory/memory.server";
import { isMemoryKind } from "@/lib/memory/rules";

/** GET ?kind=conversation|meeting&q=&offset=: what the AI keeps, newest first. */
export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => {
      const params = request.nextUrl.searchParams;
      const kind = params.get("kind");
      const offset = Number(params.get("offset") ?? 0);
      if (!isMemoryKind(kind)) throw new CrmConfigurationValidationError("kind must be conversation or meeting");
      if (!Number.isInteger(offset) || offset < 0 || offset > 100_000) throw new CrmConfigurationValidationError("offset must be a number");
      return Response.json(await listMemory(kind, { search: params.get("q") ?? "", offset }), { headers: { "Cache-Control": "no-store" } });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
