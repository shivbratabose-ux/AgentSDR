/**
 * The chat inside the app ("Ask AgentSDR"). Pure and client-safe.
 *
 * The conversation lives in the browser tab and is sent whole with each step;
 * the server keeps nothing. Reading tools run at once. Every other tool stops
 * the chat until the person presses Confirm on a card the server built from
 * the call itself, never from what the model said about it: what leads write
 * reaches the model, so the model alone may not change or send anything.
 */
export type ToolCall = { id: string; name: string; /** JSON text, as the model wrote it. */ arguments: string };
export type ChatMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

export type ConfirmCard = { call: ToolCall; title: string; /** It reaches the lead and cannot be undone. */ sends: boolean; rows: { label: string; value: string }[]; text: string | null };

/** POST /api/assistant/chat: one step. `messages` are the ones to add. */
export type ChatStep = { messages: ChatMessage[]; confirm: ConfirmCard[]; /** The model wants another step. */ more: boolean };

export const USER_MESSAGE_MAX = 4_000;
/** Model answers to one request; a model that keeps calling tools is stopped here. */
export const MAX_STEPS = 10;
const MESSAGES_MAX = 400;
const HISTORY_CHARS = 1_500_000;
const RESULT_CHARS = 30_000;
const FULL_RESULTS = 6;
/** Characters of conversation the model is given; the oldest exchanges go first. */
const MODEL_CHARS = 160_000;

export const NOT_CONFIRMED = "Not done: the person did not confirm it. Do not try it again unless they ask.";

/** These need choices a card cannot show well, so a person makes them on the lead's page. */
const IN_THE_APP_ONLY = new Set(["crm_start_referral", "crm_whatsapp_group", "crm_reconcile_send"]);
export const isOffered = (tool: string) => !IN_THE_APP_ONLY.has(tool);

/** Anything not plainly marked read-only waits for the person, so a new tool is held back until someone says otherwise. */
export const needsConfirmation = (tool: { annotations?: { readOnlyHint?: boolean } }) => tool.annotations?.readOnlyHint !== true;

const isText = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;

export function parseCall(value: unknown): ToolCall | null {
  const call = value as Partial<ToolCall> | null;
  return call && isText(call.id, 200) && call.id && isText(call.name, 100) && call.name && isText(call.arguments, 200_000)
    ? { id: call.id, name: call.name, arguments: call.arguments } : null;
}

/** The conversation as the browser sent it, or why it cannot be used. */
export function parseChat(value: unknown): { ok: true; messages: ChatMessage[] } | { ok: false; error: string } {
  const fail = (error: string) => ({ ok: false as const, error });
  if (!Array.isArray(value) || !value.length) return fail("messages must be a list");
  if (value.length > MESSAGES_MAX) return fail("This chat has become too long. Start a new one.");
  const messages: ChatMessage[] = [];
  let size = 0;
  for (const raw of value as Record<string, unknown>[]) {
    const content = raw?.content;
    if (!isText(content, 200_000)) return fail("messages are not valid");
    if (raw.role === "user") {
      if (!content.trim() || content.length > USER_MESSAGE_MAX) return fail(`Write up to ${USER_MESSAGE_MAX} characters`);
      messages.push({ role: "user", content });
    } else if (raw.role === "assistant") {
      const calls = raw.toolCalls === undefined ? [] : Array.isArray(raw.toolCalls) ? raw.toolCalls.map(parseCall) : [null];
      if (calls.includes(null)) return fail("messages are not valid");
      messages.push({ role: "assistant", content, ...(calls.length ? { toolCalls: calls as ToolCall[] } : {}) });
      size += calls.reduce((sum, call) => sum + call!.arguments.length, 0);
    } else if (raw.role === "tool" && isText(raw.toolCallId, 200)) {
      messages.push({ role: "tool", toolCallId: raw.toolCallId, content });
    } else return fail("messages are not valid");
    size += content.length;
  }
  if (size > HISTORY_CHARS) return fail("This chat has become too long. Start a new one.");
  return messages[0]!.role === "user" ? { ok: true, messages } : fail("messages are not valid");
}

/** The last answer's tool calls that have no result yet. */
export function openCalls(messages: readonly ChatMessage[]): ToolCall[] {
  const at = messages.findLastIndex((message) => message.role === "assistant");
  const last = messages[at];
  if (last?.role !== "assistant" || messages.slice(at + 1).some((message) => message.role === "user")) return [];
  const answered = new Set(messages.slice(at + 1).flatMap((message) => (message.role === "tool" ? [message.toolCallId] : [])));
  return (last.toolCalls ?? []).filter((call) => !answered.has(call.id));
}

export const stepsSoFar = (messages: readonly ChatMessage[]) =>
  messages.slice(messages.findLastIndex((message) => message.role === "user") + 1).filter((message) => message.role === "assistant").length;

export const cutResult = (text: string) => (text.length <= RESULT_CHARS ? text : `${text.slice(0, RESULT_CHARS)}… (cut here: ask for less at once)`);

/**
 * What the model is given: every tool call followed by its result (a card the
 * person passed over by typing counts as "not confirmed"), only the newest
 * results in full, and the oldest exchanges dropped when it gets long.
 */
export function forModel(messages: readonly ChatMessage[]): ChatMessage[] {
  const results = new Map(messages.flatMap((message) => (message.role === "tool" ? [[message.toolCallId, message.content] as const] : [])));
  const full = new Set([...results.keys()].slice(-FULL_RESULTS));
  const complete = messages.flatMap((message): ChatMessage[] => {
    if (message.role === "tool") return [];
    if (message.role === "user" || !message.toolCalls?.length) return [message];
    return [message, ...message.toolCalls.map((call): ChatMessage => {
      const result = results.get(call.id) ?? NOT_CONFIRMED;
      return { role: "tool", toolCallId: call.id, content: full.has(call.id) || result.length < 400 ? result : `${result.slice(0, 300)}… (left out to save room: read it again if you need it)` };
    })];
  });
  const sizeOf = (message: ChatMessage) => message.content.length + (message.role === "assistant" ? (message.toolCalls ?? []).reduce((sum, call) => sum + call.arguments.length, 0) : 0);
  // Cut only where a request of the person begins, and always keep the last one.
  const starts = complete.flatMap((message, index) => (message.role === "user" ? [index] : []));
  let from = starts[0] ?? 0;
  for (const start of starts) {
    from = start;
    if (complete.slice(start).reduce((sum, message) => sum + sizeOf(message), 0) <= MODEL_CHARS) break;
  }
  return complete.slice(from);
}

/** The lead on screen, from the page's path. */
export const recordOnPage = (path: unknown): string | null => (typeof path === "string" ? /^\/crm\/records\/([0-9a-f-]{36})(?:[/?#]|$)/i.exec(path)?.[1] ?? null : null);

/** An answer split into text and links into this app. Any other address stays plain text: a lead's message could have put it there. */
export function answerParts(text: string, origin: string): { text: string; href?: string }[] {
  const parts: { text: string; href?: string }[] = [];
  let at = 0;
  for (const match of text.matchAll(/https?:\/\/[^\s<>()"'\]]+/g)) {
    const url = URL.parse(match[0].replace(/[.,;:!?]+$/, ""));
    if (!url || url.origin !== origin) continue;
    const shown = match[0].replace(/[.,;:!?]+$/, "");
    if (match.index > at) parts.push({ text: text.slice(at, match.index) });
    parts.push({ text: url.pathname.startsWith("/crm/records/") ? "Open lead" : url.pathname, href: `${url.pathname}${url.search}` });
    at = match.index + shown.length;
  }
  if (at < text.length) parts.push({ text: text.slice(at) });
  return parts;
}
