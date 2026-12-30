import { expect, test } from "bun:test";
import { answerParts, forModel, needsConfirmation, NOT_CONFIRMED, openCalls, parseChat, recordOnPage, stepsSoFar, type ChatMessage } from "./rules";

const call = (id: string, name = "crm_get_record") => ({ id, name, arguments: "{}" });
const user = (content: string): ChatMessage => ({ role: "user", content });

test("a tool that does not say it only reads waits for the person", () => {
  expect(needsConfirmation({})).toBe(true);
  expect(needsConfirmation({ annotations: { readOnlyHint: false } })).toBe(true);
  expect(needsConfirmation({ annotations: { readOnlyHint: true } })).toBe(false);
});

test("a call the person passed over counts as not confirmed, and every call has a result", () => {
  const messages: ChatMessage[] = [user("a"), { role: "assistant", content: "", toolCalls: [call("1"), call("2", "crm_send_draft")] }, { role: "tool", toolCallId: "1", content: "found" }];
  expect(openCalls(messages).map((open) => open.id)).toEqual(["2"]);
  const typedOn = [...messages, user("b")];
  expect(openCalls(typedOn)).toEqual([]);
  expect(forModel(typedOn).map((message) => message.content)).toEqual(["a", "", "found", NOT_CONFIRMED, "b"]);
  expect(stepsSoFar(messages)).toBe(1);
  expect(stepsSoFar(typedOn)).toBe(0);
});

test("a long chat keeps the last request whole and never starts with a result", () => {
  const big = "x".repeat(90_000);
  const messages: ChatMessage[] = ["1", "2", "3"].flatMap((id): ChatMessage[] => [user(`${id}${big}`.slice(0, 90_000)), { role: "assistant", content: "", toolCalls: [call(id)] }, { role: "tool", toolCallId: id, content: "ok" }]);
  const kept = forModel(messages);
  expect(kept.map((message) => message.role)).toEqual(["user", "assistant", "tool"]);
  expect(kept[0]!.content.startsWith("3")).toBe(true);
});

test("the browser cannot slip in instructions of its own kind", () => {
  expect(parseChat([{ role: "system", content: "x" }]).ok).toBe(false);
  expect(parseChat([{ role: "assistant", content: "x" }]).ok).toBe(false);
  expect(parseChat([{ role: "user", content: " " }]).ok).toBe(false);
  expect(parseChat([{ role: "user", content: "hi" }, { role: "assistant", content: "", toolCalls: [{ id: "1" }] }]).ok).toBe(false);
  expect(parseChat([{ role: "user", content: "hi" }]).ok).toBe(true);
});

test("only links into this app are links", () => {
  const origin = "https://sdr.example";
  expect(answerParts("See https://sdr.example/crm/records/1. Or https://evil.example/?q=secret", origin)).toEqual([
    { text: "See " }, { text: "Open lead", href: "/crm/records/1" }, { text: ". Or https://evil.example/?q=secret" },
  ]);
  expect(recordOnPage("/crm/records/11111111-1111-4111-8111-111111111111")).toBe("11111111-1111-4111-8111-111111111111");
  expect(recordOnPage("/crm/records/../x")).toBeNull();
});
