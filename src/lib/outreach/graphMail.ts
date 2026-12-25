/**
 * Sends and reads Microsoft 365 mail through Microsoft Graph, as the
 * organization's own Entra app (application permissions, no per-person
 * sign-in): the Microsoft counterpart of gmail.ts, with the same functions.
 *
 * Every request asks for immutable ids, so a message keeps its id from draft
 * to Sent Items and when someone files it in another folder.
 */
import { createHash } from "node:crypto";
import { requirePlatformCredentials } from "@/lib/platform/credentials";
import { GraphError, requestGraphToken, type GraphToken } from "@/lib/platform/microsoft";
import { currentOrganizationId } from "@/lib/tenancy/scope";
import {
  buildRawEmailMessage,
  SEND_ID_HEADER,
  type InboundMessage,
  type MailboxConnectionTest,
  type SendEmailParams,
  type SendEmailResult,
  type SentMessage,
} from "./gmail";
import {
  graphHeader,
  INBOX_OVERLAP_MS,
  matchSentMessage,
  parseInboxCursor,
  toInboundMessage,
  type GraphMessage,
} from "./graphRules";
import { EmailSendError } from "./sendErrors";

const GRAPH = "https://graph.microsoft.com/v1.0";
const REQUEST_TIMEOUT_MS = 30_000;
/** Messages handled per mailbox per run; the rest wait for the next one. */
const MAX_MESSAGES_PER_RUN = 100;

const tokens = new Map<string, GraphToken>();

async function accessToken(): Promise<{ key: string; value: string }> {
  const credentials = await requirePlatformCredentials("microsoft");
  // Keyed by the credentials too, so a new secret is used as soon as it is saved.
  const key = createHash("sha256")
    .update([currentOrganizationId(), credentials.tenantId, credentials.clientId, credentials.clientSecret].join("\n"))
    .digest("hex");
  const cached = tokens.get(key);
  if (cached && cached.expires > Date.now()) return { key, value: cached.value };
  const token = await requestGraphToken(credentials);
  tokens.set(key, token);
  return { key, value: token.value };
}

async function graph<T>(
  method: "GET" | "POST" | "DELETE",
  url: string,
  options: { mime?: Buffer; prefer?: string } = {},
): Promise<T> {
  // A next page's address comes from the answer; the token only ever goes to Graph.
  if (!url.startsWith(`${GRAPH}/`)) throw new Error("Microsoft Graph returned an address outside Graph");
  const token = await accessToken();
  const response = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token.value}`,
      Prefer: [`IdType="ImmutableId"`, options.prefer].filter(Boolean).join(", "),
      ...(options.mime ? { "Content-Type": "text/plain" } : {}),
    },
    body: options.mime?.toString("base64"),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.status === 401) tokens.delete(token.key);
  const text = await response.text();
  if (!response.ok) {
    let error: { code?: string; message?: string } | undefined;
    try {
      error = (JSON.parse(text) as { error?: typeof error }).error;
    } catch {
      // Not JSON: a gateway's own page.
    }
    throw new GraphError(response.status, error?.code || `http_${response.status}`, error?.message || `Microsoft answered ${response.status}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

const mailboxUrl = (address: string) => `${GRAPH}/users/${encodeURIComponent(address)}`;
const messageUrl = (address: string, id: string) => `${mailboxUrl(address)}/messages/${encodeURIComponent(id)}`;

function withQuery(url: string, query: Record<string, string>): string {
  return `${url}?${Object.entries(query).map(([key, value]) => `${key}=${encodeURIComponent(value)}`).join("&")}`;
}

async function listMessages(url: string, max: number): Promise<GraphMessage[]> {
  const messages: GraphMessage[] = [];
  let next: string | undefined = url;
  while (next && messages.length < max) {
    const page: { value: GraphMessage[]; "@odata.nextLink"?: string } = await graph("GET", next);
    messages.push(...page.value);
    next = page["@odata.nextLink"];
  }
  return messages;
}

/** Reads the inbox folder as the app: proves the mailbox exists and the app may open it, without sending anything. */
export async function testMailboxConnection(emailAddress: string): Promise<MailboxConnectionTest> {
  try {
    await graph("GET", withQuery(`${mailboxUrl(emailAddress)}/mailFolders/inbox`, { $select: "id" }));
    return { ok: true, profileEmail: emailAddress, historyId: new Date().toISOString() };
  } catch (error) {
    if (error instanceof GraphError && error.status === 404) {
      return { ok: false, error: `Microsoft 365 has no mailbox for ${emailAddress}. Use the address the person signs in with, and check it has an Exchange Online licence (${error.code})` };
    }
    if (error instanceof GraphError && error.status === 403) {
      return { ok: false, error: `The app may not open ${emailAddress}. Check its Mail.ReadWrite and Mail.Send permissions, and that this mailbox is in the app's scope; a new permission can take up to two hours (${error.code})` };
    }
    if (error instanceof GraphError && error.code.startsWith("sign_in_failed")) return { ok: false, error: error.detail };
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Sends one email as `from`: a draft first, then sent, so its id is known
 * before anything can go out. The In-Reply-To/References headers thread it;
 * a given `threadId` is kept as the thread's id, since Exchange may put the
 * message in a conversation of its own.
 */
export async function sendEmail(params: SendEmailParams): Promise<SendEmailResult> {
  const { from } = params;
  let mime: Buffer;
  try {
    mime = await buildRawEmailMessage(params);
  } catch (error) {
    throw new EmailSendError("prepare", error);
  }

  // Until the send request itself, nothing can have gone out.
  let draft: GraphMessage;
  try {
    draft = await graph<GraphMessage>("POST", `${mailboxUrl(from)}/messages`, { mime });
  } catch (error) {
    throw new EmailSendError("auth", error);
  }

  try {
    await graph("POST", `${messageUrl(from, draft.id)}/send`);
  } catch (error) {
    const refused = error instanceof GraphError && error.status < 500 && error.status !== 408;
    if (refused) {
      await deleteDraft(from, draft.id);
      throw new EmailSendError("send", error);
    }
    // No answer, or Exchange failed while handling it: it may have gone out.
    // The status is left off, because an answer reads as "not sent".
    throw new EmailSendError("send", error instanceof GraphError ? new Error(error.message) : error);
  }

  // The message is out: nothing here may throw.
  let sent = draft;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    try {
      sent = await graph<GraphMessage>("GET", withQuery(messageUrl(from, draft.id), { $select: "id,isDraft,conversationId,internetMessageId" }));
      if (!sent.isDraft) break;
    } catch (error) {
      if (attempt === 2) console.error("[outreach/graphMail] could not read a sent message back:", error);
    }
  }
  return {
    id: draft.id,
    messageId: sent.internetMessageId ?? draft.internetMessageId ?? null,
    threadId: params.threadId ?? sent.conversationId ?? draft.conversationId ?? null,
  };
}

async function deleteDraft(from: string, id: string): Promise<void> {
  try {
    await graph("DELETE", messageUrl(from, id));
  } catch (error) {
    console.error(`[outreach/graphMail] an unsent draft stays in ${from}'s Drafts:`, error);
  }
}

/** A send takes seconds; look this long after it was claimed. */
const SENT_SEARCH_WINDOW_MS = 30 * 60 * 1000;

/**
 * Looks for the message an unsettled send stands for (sendReconcile.ts) in
 * Sent Items. Not there: it never went out, and a draft of it left behind is
 * removed, only when it carries our own id. Throws when Microsoft cannot be asked.
 */
export async function findSentMessage(
  from: string,
  search: { to: string; subject: string | null; sendId: string; after: Date },
): Promise<SentMessage | null> {
  const start = new Date(search.after.getTime() - 2 * 60 * 1000).toISOString();
  const end = new Date(search.after.getTime() + SENT_SEARCH_WINDOW_MS).toISOString();
  const select = "id,isDraft,subject,toRecipients,sentDateTime,conversationId,internetMessageId,internetMessageHeaders";
  const sent = await listMessages(withQuery(`${mailboxUrl(from)}/mailFolders/sentitems/messages`, {
    $filter: `sentDateTime ge ${start} and sentDateTime le ${end}`,
    $select: select,
    $top: "50",
  }), 1000);
  const found = matchSentMessage(sent, search, SEND_ID_HEADER);
  if (found) return found;

  try {
    const drafts = await listMessages(withQuery(`${mailboxUrl(from)}/mailFolders/drafts/messages`, {
      $filter: `createdDateTime ge ${start} and createdDateTime le ${end}`,
      $select: select,
      $top: "50",
    }), 200);
    for (const draft of drafts) {
      if (graphHeader(draft, SEND_ID_HEADER) === search.sendId) await deleteDraft(from, draft.id);
    }
  } catch (error) {
    console.error(`[outreach/graphMail] could not look for a leftover draft in ${from}:`, error);
  }
  return null;
}

/**
 * Inbox messages received since `cursor` (with a short overlap), oldest
 * first, without the ones `alreadyHandled` knows. `newHistoryId` is where the
 * next read starts. A message deleted before it could be read is skipped; any
 * other failure throws, so the cursor stays and nothing is lost.
 */
export async function fetchNewInboundMessages(
  emailAddress: string,
  cursor: string,
  alreadyHandled: (ids: string[], since: Date) => Promise<Set<string>> = async () => new Set(),
): Promise<{ messages: InboundMessage[]; newHistoryId: string | null }> {
  const position = parseInboxCursor(cursor);
  if (!position) throw new Error(`"${cursor}" is not a Microsoft mailbox position`);
  const since = new Date(position.getTime() - INBOX_OVERLAP_MS);
  const listed = await listMessages(withQuery(`${mailboxUrl(emailAddress)}/mailFolders/inbox/messages`, {
    $filter: `receivedDateTime ge ${since.toISOString()}`,
    $orderby: "receivedDateTime asc",
    $select: "id,isDraft,receivedDateTime",
    $top: "100",
  }), 2000);
  const handled = await alreadyHandled(listed.map((message) => message.id), since);
  const fresh = listed.filter((message) => !message.isDraft && !handled.has(message.id)).slice(0, MAX_MESSAGES_PER_RUN);

  const messages: InboundMessage[] = [];
  let newest = position;
  for (const { id, receivedDateTime } of fresh) {
    try {
      const message = await graph<GraphMessage>("GET", withQuery(messageUrl(emailAddress, id), {
        $select: "id,subject,from,toRecipients,ccRecipients,replyTo,receivedDateTime,conversationId,internetMessageId,internetMessageHeaders,body",
      }), { prefer: 'outlook.body-content-type="text"' });
      messages.push(toInboundMessage(message));
    } catch (error) {
      if (!(error instanceof GraphError && error.status === 404)) throw error;
      console.warn(`[outreach/graphMail] message ${id} was deleted before it could be read; skipped`);
    }
    const received = receivedDateTime ? new Date(receivedDateTime) : null;
    if (received && received > newest) newest = received;
  }
  return { messages, newHistoryId: newest.toISOString() };
}
