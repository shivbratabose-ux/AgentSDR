import "server-only";

import { isRetryableOpenRouterError, openRouterTokenLimit } from "@/lib/ai/openrouter-types";
import type { ChatMessage, ToolCall } from "@/lib/assistant/rules";
import { traceGeneration, type ResolvedPrompt } from "@/lib/observability/langfuse";
import { getOpenRouterRuntime } from "./runtime";

/**
 * One answer of a model that may call tools: text, calls, or both. The caller
 * runs the tools and asks again. (Structured answers, where the single tool
 * IS the answer, go through completeStructuredWithOpenRouter instead.)
 */
export type ToolChatInput = {
  system: string;
  messages: readonly ChatMessage[];
  tools: readonly { name: string; description?: string; inputSchema: Record<string, unknown> }[];
  timeoutMs: number;
  maxOutputTokens: number;
  signal?: AbortSignal;
  prompts?: ResolvedPrompt[];
};
export type ToolChatAnswer = { content: string; toolCalls: ToolCall[] };
export type ToolChat = (input: ToolChatInput) => Promise<ToolChatAnswer>;

type Response = {
  choices?: { finish_reason?: string | null; message?: { content?: string | null; tool_calls?: { id?: string; type: string; function?: { name: string; arguments: string } }[] } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  error?: { message?: string };
};
export type ToolChatRuntime = (requested: undefined, timeoutMs: number) => Promise<{
  client: { chat: { completions: { create: (request: never, options: { signal?: AbortSignal }) => Promise<unknown> } } };
  selection: { modelId: string; provider: string };
  provider: unknown;
}>;

const ATTEMPTS = 2;

export async function completeToolChat(input: ToolChatInput, runtime: ToolChatRuntime = getOpenRouterRuntime as ToolChatRuntime): Promise<ToolChatAnswer> {
  const { client, selection, provider } = await runtime(undefined, input.timeoutMs);
  const messages = [{ role: "system", content: input.system }, ...input.messages.map((message) => (
    message.role === "tool" ? { role: "tool", tool_call_id: message.toolCallId, content: message.content }
      : message.role === "assistant" && message.toolCalls?.length
        ? { role: "assistant", content: message.content || null, tool_calls: message.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) }
        : { role: message.role, content: message.content }
  ))];
  const tools = input.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description ?? "", parameters: tool.inputSchema } }));

  return traceGeneration({ name: "assistant-chat", model: selection.modelId, input: messages, prompts: input.prompts ?? [], modelParameters: { max_tokens: input.maxOutputTokens }, metadata: { provider: selection.provider } }, async (record) => {
    let tokens = input.maxOutputTokens;
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt === ATTEMPTS;
      let response: Response;
      try {
        response = await client.chat.completions.create({
          model: selection.modelId, messages, ...openRouterTokenLimit(selection.modelId, tokens), provider, ...(tools.length ? { tools, tool_choice: "auto" } : {}),
        } as never, { signal: input.signal }) as Response;
      } catch (error) {
        if (last || input.signal?.aborted || !isRetryableOpenRouterError(error)) throw error;
        continue;
      }
      const choice = response.choices?.[0];
      const content = choice?.message?.content?.trim() ?? "";
      const toolCalls = (choice?.message?.tool_calls ?? []).flatMap((call, index) => (
        call.type === "function" && call.function?.name ? [{ id: call.id || `call_${Date.now()}_${index}`, name: call.function.name, arguments: call.function.arguments || "{}" }] : []
      ));
      // A call cut off half-way is not one to run.
      if (choice && choice.finish_reason !== "length" && (content || toolCalls.length)) {
        const usage = response.usage;
        record({ output: { content, toolCalls }, usage: usage ? { input: usage.prompt_tokens ?? 0, output: usage.completion_tokens ?? 0, costUsd: usage.cost ?? null } : null });
        return { content, toolCalls };
      }
      if (last) throw new Error(`The model gave no usable answer: ${response.error?.message ?? choice?.finish_reason ?? "empty"}`);
      tokens *= 2;
    }
  });
}
