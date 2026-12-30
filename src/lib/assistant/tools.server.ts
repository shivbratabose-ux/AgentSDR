import "server-only";

import type { OrgContext } from "@/lib/auth/context";
import type { McpCaller } from "@/lib/mcp/caller";
import { mcpHandler } from "@/lib/mcp/server";
import { MCP_SCOPES } from "@/lib/publicApi/scopes";
import { cutResult, isOffered } from "./rules";

/**
 * The tools outside assistants use (src/lib/mcp), called inside the process as
 * the signed-in person: same rules, same checks, same texts, one place to
 * change. Their membership was read for this request already.
 */
export type AssistantTool = { name: string; title?: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean; openWorldHint?: boolean } };

async function rpc<T>(ctx: OrgContext, method: string, params: Record<string, unknown>): Promise<{ result?: T; error?: { message: string } }> {
  const label = ctx.userName || ctx.userEmail;
  const caller: McpCaller = { kind: "oauth", organizationId: ctx.organizationId, userId: ctx.userId, actorRef: `${label} via AI assistant`, label, scopes: [...MCP_SCOPES] };
  const response = await mcpHandler.fetch(new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), { authInfo: { token: "in-app", clientId: "in-app", scopes: caller.scopes, extra: { caller } } });
  const text = (await response.text()).trim();
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5));
}

export async function listTools(ctx: OrgContext): Promise<AssistantTool[]> {
  const { result, error } = await rpc<{ tools: AssistantTool[] }>(ctx, "tools/list", {});
  if (!result) throw new Error(`The assistant's tools could not be listed: ${error?.message}`);
  return result.tools.filter((tool) => isOffered(tool.name));
}

/** Runs one tool. A refusal comes back as text for the model, never as an exception. */
export async function runTool(ctx: OrgContext, name: string, args: Record<string, unknown>): Promise<{ text: string; failed: boolean }> {
  const { result, error } = await rpc<{ content?: { type: string; text?: string }[]; isError?: boolean }>(ctx, "tools/call", { name, arguments: args });
  if (!result) return { text: `Refused: ${error?.message ?? "unknown error"}`, failed: true };
  return { text: cutResult((result.content ?? []).map((part) => part.text ?? "").join("\n")), failed: result.isError === true };
}
