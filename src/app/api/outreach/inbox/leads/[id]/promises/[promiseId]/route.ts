import type { NextRequest } from "next/server";
import { crmOperationErrorResponse, routeActorRef } from "@/lib/crm/api";
import { readCrmJson } from "@/lib/crm/categories";
import { CrmRequestError, requireCrmMutationContext } from "@/lib/crm/http";
import { isUuid } from "@/lib/inbox/ids";
import { addPromiseTask, promisesOfContact, removePromise } from "@/lib/inbox/promises.server";
import { runInOrganization } from "@/lib/tenancy/scope";

type Context = { params: Promise<{ id: string; promiseId: string }> };

async function change(request: NextRequest, { params }: Context, act: (contactId: string, promiseId: string, actorRef: string) => Promise<void>) {
  try {
    const ctx = await requireCrmMutationContext(request);
    return await runInOrganization(ctx.organizationId, async () => {
      const { id, promiseId } = await params;
      if (!isUuid(id) || !isUuid(promiseId)) throw new CrmRequestError("This promise was not found.", 404, "NOT_FOUND");
      await act(id, promiseId, routeActorRef(ctx));
      return Response.json({ promises: await promisesOfContact(id) });
    });
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}

/** POST { day: "YYYY-MM-DD" } → { promises }: makes the promise's follow-up task on the lead, once. */
export async function POST(request: NextRequest, context: Context) {
  return change(request, context, async (contactId, promiseId, actorRef) => {
    const body = (await readCrmJson(request)) as { day?: unknown } | null;
    await addPromiseTask(contactId, promiseId, body?.day, { actorType: "authenticated_operator", actorRef });
  });
}

/** DELETE → { promises }: "Not a promise"; it is not offered again. */
export async function DELETE(request: NextRequest, context: Context) {
  return change(request, context, removePromise);
}
