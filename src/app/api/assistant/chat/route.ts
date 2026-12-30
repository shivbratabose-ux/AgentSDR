import type { NextRequest } from "next/server";
import { chatStep } from "@/lib/assistant/chat.server";
import { parseChat, recordOnPage } from "@/lib/assistant/rules";
import { crmOperationErrorResponse } from "@/lib/crm/api";
import { CrmRequestError, requireCrmMutationContext } from "@/lib/crm/http";

export const dynamic = "force-dynamic";

/** POST { messages, page? } → ChatStep. One step of the chat; the page asks again while `more` is true. Nothing is stored. */
export async function POST(request: NextRequest) {
  try {
    const ctx = await requireCrmMutationContext(request);
    const body = (await request.json().catch(() => null)) as { messages?: unknown; page?: unknown } | null;
    const chat = parseChat(body?.messages);
    if (!chat.ok) throw new CrmRequestError(chat.error, 400, "INVALID_CHAT");
    return Response.json(await chatStep(ctx, chat.messages, { recordId: recordOnPage(body?.page), signal: request.signal }));
  } catch (error) {
    return crmOperationErrorResponse(error);
  }
}
