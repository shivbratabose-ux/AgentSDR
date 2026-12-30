import { expect, test } from "bun:test";
import { completeToolChat, type ToolChatRuntime } from "./toolChat";

function scripted(replies: unknown[]) {
  const requests: Record<string, unknown>[] = [];
  const runtime: ToolChatRuntime = async () => ({
    selection: { provider: "x", modelId: "x/y" }, provider: {},
    client: { chat: { completions: { create: async (request: never) => { requests.push(request); const reply = replies.shift(); if (reply instanceof Error) throw reply; return reply; } } } },
  });
  return { runtime, requests };
}
const ask = { system: "s", messages: [{ role: "user" as const, content: "hi" }], tools: [{ name: "look", inputSchema: {} }], timeoutMs: 1, maxOutputTokens: 100 };
const reply = (message: object, finish_reason = "stop") => ({ choices: [{ finish_reason, message }] });
const calls = [{ id: "c1", type: "function", function: { name: "look", arguments: "{}" } }];

test("text and calls come back, and earlier calls go out paired with their results", async () => {
  const { runtime, requests } = scripted([reply({ content: "ok", tool_calls: calls })]);
  const messages = [...ask.messages, { role: "assistant" as const, content: "", toolCalls: [{ id: "c0", name: "look", arguments: "{}" }] }, { role: "tool" as const, toolCallId: "c0", content: "r" }];
  expect(await completeToolChat({ ...ask, messages }, runtime)).toEqual({ content: "ok", toolCalls: [{ id: "c1", name: "look", arguments: "{}" }] });
  expect(requests[0]!.messages).toMatchObject([{ role: "system" }, { role: "user" }, { role: "assistant", content: null, tool_calls: [{ id: "c0" }] }, { role: "tool", tool_call_id: "c0" }]);
});

test("a call cut off half-way is never handed on; it is asked again with more room", async () => {
  const { runtime, requests } = scripted([reply({ tool_calls: calls }, "length"), reply({ content: "done" })]);
  expect((await completeToolChat(ask, runtime)).content).toBe("done");
  expect(requests.map((request) => request.max_tokens)).toEqual([100, 200]);
});

test("an error in place of an answer is an error, and a refused request is not repeated", async () => {
  await expect(completeToolChat(ask, scripted([{ error: { message: "no credit" } }, { error: { message: "no credit" } }]).runtime)).rejects.toThrow("no credit");
  const refused = scripted([Object.assign(new Error("bad"), { status: 400 })]);
  await expect(completeToolChat(ask, refused.runtime)).rejects.toThrow("bad");
  expect(refused.requests).toHaveLength(1);
});
