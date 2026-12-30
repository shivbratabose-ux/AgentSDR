import "server-only";

import { completeToolChat, type ToolChat } from "@/lib/ai/server/toolChat";
import type { OrgContext } from "@/lib/auth/context";
import { CrmRequestError } from "@/lib/crm/http";
import { crmInstructions } from "@/lib/mcp/server";
import { fillPrompt } from "@/lib/prompts/template";
import { resolveTemplates } from "@/lib/prompts/templates.server";
import { runInOrganization } from "@/lib/tenancy/scope";
import { CardRefused, cardFor } from "./card.server";
import { forModel, MAX_STEPS, needsConfirmation, openCalls, stepsSoFar, type ChatMessage, type ChatStep, type ConfirmCard, type ToolCall } from "./rules";
import { listTools, runTool, type AssistantTool } from "./tools.server";

const TIMEOUT_MS = 60_000;
const MAX_OUTPUT_TOKENS = 4_000;

function argumentsOf(call: ToolCall): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(call.arguments);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Runs the reading calls and makes a card for each of the others. */
async function settle(ctx: OrgContext, calls: readonly ToolCall[], tools: readonly AssistantTool[]): Promise<{ results: ChatMessage[]; confirm: ConfirmCard[] }> {
  const results: ChatMessage[] = [];
  const confirm: ConfirmCard[] = [];
  const answer = (call: ToolCall, content: string) => { results.push({ role: "tool", toolCallId: call.id, content }); };
  for (const call of calls) {
    const tool = tools.find((candidate) => candidate.name === call.name);
    const args = argumentsOf(call);
    if (!tool) answer(call, "There is no such tool in this chat.");
    else if (!args) answer(call, "The arguments were not a JSON object. Call it again.");
    else if (!needsConfirmation(tool)) answer(call, (await runTool(ctx, tool.name, args)).text);
    else {
      try {
        confirm.push(await runInOrganization(ctx.organizationId, () => cardFor(call, args, tool)));
      } catch (error) {
        if (!(error instanceof CardRefused)) throw error;
        answer(call, error.message);
      }
    }
  }
  return { results, confirm };
}

/** One step: the open calls if there are any, else the model's next answer and its reading calls. Nothing here changes anything. */
export async function chatStep(ctx: OrgContext, messages: ChatMessage[], options: { recordId?: string | null; signal?: AbortSignal; complete?: ToolChat } = {}): Promise<ChatStep> {
  const tools = await listTools(ctx);
  const open = openCalls(messages);
  if (open.length) {
    const { results, confirm } = await settle(ctx, open, tools);
    return { messages: results, confirm, more: !confirm.length };
  }
  if (stepsSoFar(messages) >= MAX_STEPS) {
    return { messages: [{ role: "assistant", content: "I stopped here because this took too many steps. Tell me which part to go on with." }], confirm: [], more: false };
  }
  let answer: Awaited<ReturnType<ToolChat>>;
  try {
    const { templates, prompts } = await runInOrganization(ctx.organizationId, () => resolveTemplates(["assistant/chat-system"]));
    answer = await runInOrganization(ctx.organizationId, () => (options.complete ?? completeToolChat)({
      system: fillPrompt(templates["assistant/chat-system"], {
        person: ctx.userName || ctx.userEmail, organization: ctx.organizationName, now: new Date().toISOString(), record_id: options.recordId ?? "", guide: crmInstructions(null),
      }),
      messages: forModel(messages), tools, timeoutMs: TIMEOUT_MS, maxOutputTokens: MAX_OUTPUT_TOKENS, signal: options.signal, prompts,
    }));
  } catch (error) {
    throw chatFailure(error);
  }
  const { results, confirm } = await settle(ctx, answer.toolCalls, tools);
  return {
    messages: [{ role: "assistant", content: answer.content, ...(answer.toolCalls.length ? { toolCalls: answer.toolCalls } : {}) }, ...results],
    confirm, more: answer.toolCalls.length > 0 && !confirm.length,
  };
}

/** Does what one card showed, after the person's click. */
export async function runConfirmed(ctx: OrgContext, call: ToolCall): Promise<{ message: ChatMessage; failed: boolean }> {
  const tool = (await listTools(ctx)).find((candidate) => candidate.name === call.name);
  const args = argumentsOf(call);
  if (!tool || !args) throw new CrmRequestError("This cannot be done from the chat.", 400, "INVALID_CALL");
  const { text, failed } = await runTool(ctx, tool.name, args);
  return { message: { role: "tool", toolCallId: call.id, content: text }, failed };
}

/** The runtime's setup messages all name AI Settings (src/lib/ai/server/runtime.ts). */
function chatFailure(error: unknown): CrmRequestError {
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes("AI Settings")) return new CrmRequestError("The chat needs the AI, which is not set up yet. An owner or admin can connect OpenRouter in Settings → AI provider.", 409, "AI_NOT_CONNECTED");
  console.error("Assistant chat failed", message);
  return new CrmRequestError("The AI did not answer. Try again.", 502, "AI_FAILED");
}
