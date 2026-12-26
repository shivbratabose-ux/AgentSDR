import type { NextRequest } from "next/server";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { assertExactKeys, assertObject, CrmConfigurationValidationError, parseUuid, readCrmJson } from "@/lib/crm/categories";
import { requireCrmMutationContext } from "@/lib/crm/http";
import { NOTIFICATION_LIST_LIMIT } from "@/lib/notifications/rules";
import { listNotifications, markRead } from "@/lib/notifications/store.server";
import { runInOrganization } from "@/lib/tenancy/scope";

/** `{ ids: [...] }` marks those read, `{ ids: null }` all of them. Only the signed-in person's own. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const value = await readCrmJson(request);
      assertObject(value);
      assertExactKeys(value, ["ids"]);
      const { ids } = value;
      if (ids !== null && (!Array.isArray(ids) || ids.length > NOTIFICATION_LIST_LIMIT)) {
        throw new CrmConfigurationValidationError(`ids must be null or a list of at most ${NOTIFICATION_LIST_LIMIT} ids`);
      }
      await markRead(ctx.userId, ids === null ? null : ids.map((id) => parseUuid(id, "ids")));
      return Response.json(await listNotifications(ctx.userId));
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
