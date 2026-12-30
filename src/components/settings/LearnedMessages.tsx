"use client";

import { useEffect, useState } from "react";
import { RiDeleteBinLine, RiEditLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Switch from "@/components/alignui/switch";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { crmFetch, errorMessage, formatDate } from "@/components/crm/crm-utils";
import { useDialogs } from "@/components/DialogProvider";
import { Callout } from "@/components/settings/SettingsKit";
import { LEARNED_KIND_LABELS, MAX_LEARNED_LENGTH, MIN_LEARNED_LENGTH, type LearnedMessageView, type LearnedResponse } from "@/lib/writing/learning";

const CHANNEL_LABELS = { email: "Email", linkedin: "LinkedIn", whatsapp: "WhatsApp" } as const;
const SHOWN_AT_FIRST = 5;

/** What the AI learned from the person's own sent messages, with the switch and the way to forget it. Saves at once. */
export default function LearnedMessages() {
  const dialogs = useDialogs();
  const [data, setData] = useState<LearnedResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);

  useEffect(() => {
    let live = true;
    crmFetch<LearnedResponse>("/writing/learned")
      .then((response) => { if (live) setData(response); })
      .catch((caught) => { if (live) setError(errorMessage(caught)); });
    return () => { live = false; };
  }, []);

  const send = async (path: string, init: RequestInit) => {
    setBusy(true);
    setError(null);
    try { setData(await crmFetch<LearnedResponse>(`/writing/learned${path}`, init)); return true; }
    catch (caught) { setError(errorMessage(caught)); return false; }
    finally { setBusy(false); }
  };
  const forgetAll = async () => {
    const ok = await dialogs.confirm({ title: "Forget everything learned?", description: "The AI starts learning again from the next message you send, unless you switch learning off.", confirmLabel: "Forget all", variant: "error" });
    if (ok) await send("", { method: "DELETE" });
  };
  const messages = data?.messages ?? [];

  return (
    <Frame>
      <FrameHeader
        title="Learn from my messages"
        description="Keeps CRM messages you wrote, corrected or approved, so new drafts sound more like you. Known names, companies, links and numbers are removed first."
        actions={data && <Switch.Root aria-label="Learn from my messages" checked={data.enabled} disabled={busy} onCheckedChange={(enabled) => void send("", { method: "PUT", body: JSON.stringify({ enabled }) })} />}
      />
      <FramePanel className="space-y-4">
        {error && <Callout tone="error">{error}</Callout>}
        {!data && !error && <p className="text-paragraph-sm text-text-sub-600">Loading…</p>}
        {data && !data.enabled && <p className="text-paragraph-sm text-text-sub-600">Learning is off. Nothing new is kept{messages.length ? ", and what was learned before is not used" : ""}.</p>}
        {data?.enabled && !messages.length && <p className="text-paragraph-sm text-text-sub-600">Nothing learned yet. It starts with the next message you send from the CRM.</p>}
        {messages.length > 0 && (
          <>
            {data?.enabled && <p className="text-paragraph-xs text-text-sub-600">The AI looks at up to 3 recent ones for the same channel. They are sent to your AI provider. Remove any that still name someone or do not sound like you.</p>}
            <ul className="divide-y divide-stroke-soft-200">
              {(all ? messages : messages.slice(0, SHOWN_AT_FIRST)).map((message) => <LearnedRow key={message.id} message={message} busy={busy} onForget={() => void send(`/${message.id}`, { method: "DELETE" })} onCorrect={(body) => send(`/${message.id}`, { method: "PUT", body: JSON.stringify({ body }) })} />)}
            </ul>
            <div className="flex flex-wrap gap-2">
              {messages.length > SHOWN_AT_FIRST && <Button.Root type="button" variant="neutral" mode="stroke" size="small" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${messages.length}`}</Button.Root>}
              <Button.Root type="button" variant="neutral" mode="ghost" size="small" disabled={busy} onClick={() => void forgetAll()}>Forget all</Button.Root>
            </div>
          </>
        )}
      </FramePanel>
    </Frame>
  );
}

function LearnedRow({ message, busy, onForget, onCorrect }: {
  message: LearnedMessageView; busy: boolean; onForget: () => void; onCorrect: (body: string) => Promise<boolean>;
}) {
  const [text, setText] = useState<string | null>(null);
  const length = text?.trim().length ?? 0;
  return (
    <li className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1">
        <p className="text-paragraph-xs text-text-sub-600">{LEARNED_KIND_LABELS[message.kind]} · {CHANNEL_LABELS[message.channel]} · {formatDate(message.createdAt)}</p>
        {text === null ? <p className="mt-1 whitespace-pre-wrap wrap-break-word text-paragraph-sm leading-6 text-text-strong-950">{message.body}</p> : (
          <form className="mt-1 space-y-2" onSubmit={async (event) => { event.preventDefault(); if (await onCorrect(text)) setText(null); }}>
            <textarea aria-label="Correct this message" rows={6} maxLength={MAX_LEARNED_LENGTH} value={text} onChange={(event) => setText(event.target.value)}
              className="block w-full resize-y rounded-10 border border-stroke-soft-200 bg-bg-white-0 px-3 py-2 text-paragraph-sm leading-6 text-text-strong-950 focus:border-primary-base focus:outline-none" />
            <div className="flex flex-wrap items-center gap-2">
              <Button.Root type="submit" size="xsmall" disabled={busy || length < MIN_LEARNED_LENGTH}>Save</Button.Root>
              <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" onClick={() => setText(null)}>Cancel</Button.Root>
              {length < MIN_LEARNED_LENGTH && <span className="text-paragraph-xs text-text-sub-600">At least {MIN_LEARNED_LENGTH} characters</span>}
            </div>
          </form>
        )}
        {message.firstDraft && (
          <details className="mt-2">
            <summary className="cursor-pointer text-label-xs text-text-sub-600">What the AI had written</summary>
            <p className="mt-1 whitespace-pre-wrap wrap-break-word text-paragraph-sm leading-6 text-text-sub-600">{message.firstDraft}</p>
          </details>
        )}
      </div>
      <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" disabled={busy || text !== null} aria-label="Correct this message" onClick={() => setText(message.body)}><Button.Icon as={RiEditLine} /></Button.Root>
      <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" disabled={busy} aria-label="Forget this message" onClick={onForget}><Button.Icon as={RiDeleteBinLine} /></Button.Root>
    </li>
  );
}
