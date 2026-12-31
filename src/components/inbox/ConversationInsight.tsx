"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { RiCheckLine, RiRefreshLine, RiSparkling2Line } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import type { ThreadAttention } from "@/lib/inbox/attention.server";
import { worthSummarizing, type ThreadSummary } from "@/lib/inbox/threadSummary";
import { AttentionBadges } from "./AttentionBadges";
import type { ThreadMessage } from "./EmailThread";
import PromiseList from "./PromiseList";

type SummaryState = "idle" | "working" | "failed" | "not_connected";

/** Without an AI key every conversation would fail the same way, so none asks by itself until a click succeeds. */
let aiNotConnected = false;

/**
 * What the open conversation is about and whether it waits for you: its AI
 * summary, its reply flags with the reasons, and "No reply needed".
 *
 * A summary is written by itself when it is missing or a newer email arrived,
 * and only for conversations long enough to be worth it; otherwise on request.
 * It stays above the messages, which open scrolled to the newest one.
 * Mount it with a key of the conversation and its newest message.
 */
export default function ConversationInsight({
  contactId,
  messages,
  summary: stored,
  attention,
  onAttention,
}: {
  contactId: string;
  messages: ThreadMessage[];
  summary: ThreadSummary | null;
  attention: ThreadAttention | null;
  onAttention: (contactId: string, attention: ThreadAttention | null) => void;
}) {
  const [summary, setSummary] = useState(stored);
  const [state, setState] = useState<SummaryState>("idle");
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState<string | null>(null);
  const started = useRef(false);
  // The newest handler, and none once this conversation is closed: a slow
  // answer must not touch the folder opened since.
  const report = useRef<typeof onAttention | null>(null);
  useEffect(() => {
    report.current = onAttention;
    return () => { report.current = null; };
  }, [onAttention]);

  const summarize = useCallback(async (again: boolean) => {
    setState("working");
    try {
      const response = await fetch(`/api/outreach/inbox/leads/${contactId}/summary`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ again }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        aiNotConnected = data?.code === "AI_NOT_CONNECTED";
        setState(aiNotConnected ? "not_connected" : "failed");
        return;
      }
      aiNotConnected = false;
      setSummary(data.summary);
      setState("idle");
      report.current?.(contactId, data.attention);
    } catch {
      setState("failed");
    }
  }, [contactId]);

  const newest = messages[messages.length - 1];
  const wanted = (!stored || stored.stale) && newest?.direction === "inbound" && !attention?.automated && worthSummarizing(messages);
  useEffect(() => {
    if (!wanted || started.current) return;
    started.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- shows why there is no summary, or starts writing one
    if (aiNotConnected) setState("not_connected");
    else void summarize(false);
  }, [wanted, summarize]);

  async function mark(noReplyNeeded: boolean) {
    if (!attention) return;
    setMarking(true);
    setMarkError(null);
    try {
      const response = await fetch(`/api/outreach/inbox/leads/${contactId}/no-reply-needed`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId: attention.messageId, noReplyNeeded }),
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      report.current?.(contactId, data.attention);
    } catch {
      setMarkError("Could not save that. Try again.");
    } finally {
      setMarking(false);
    }
  }

  if (messages.length === 0) return null;
  const working = state === "working";
  const flagged = attention?.needsReply || attention?.handled;

  return (
    <section aria-label="Conversation summary" className="max-h-[35%] shrink-0 overflow-y-auto border-b border-stroke-soft-200 bg-bg-weak-50">
      <div className="mx-auto w-full max-w-3xl px-4 py-2.5 sm:px-6">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
          <span className="inline-flex items-center gap-1.5 text-label-sm text-text-strong-950">
            <RiSparkling2Line className="size-4 text-primary-base" aria-hidden="true" />
            Summary
          </span>
          <AttentionBadges attention={attention} />
          {attention?.handled && <span className="text-paragraph-xs text-text-sub-600">Marked: no reply needed</span>}
          <span className="flex-1" />
          {flagged && (
            <Button.Root variant="neutral" mode="stroke" size="xxsmall" disabled={marking} onClick={() => void mark(!attention.handled)}>
              {!attention.handled && <Button.Icon as={RiCheckLine} />}
              {attention.handled ? "Undo" : "No reply needed"}
            </Button.Root>
          )}
          {/* Also while there is no AI key: the key is saved in a dialog over this page, and a click then finds it. */}
          <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={working} onClick={() => void summarize(Boolean(summary))}>
            {summary && <Button.Icon as={RiRefreshLine} />}
            {summary ? "Refresh" : "Summarize"}
          </Button.Root>
        </div>
        <div aria-live="polite">
          {summary && (
            <div className="mt-2 space-y-2">
              <p className="text-paragraph-sm text-text-strong-950 wrap-break-word">{summary.summary}</p>
              {summary.openPoints.length > 0 && (
                <div>
                  <p className="text-label-xs text-text-sub-600">Still open</p>
                  <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-paragraph-sm text-text-sub-600">
                    {summary.openPoints.map((point, index) => <li key={index} className="wrap-break-word">{point}</li>)}
                  </ul>
                </div>
              )}
              {summary.promises
                ? <PromiseList contactId={contactId} promises={summary.promises} onChange={(promises) => setSummary((current) => current && { ...current, promises })} />
                : !working && <p className="text-paragraph-xs text-text-sub-600">Promises were not looked for yet. Refresh to find them.</p>}
            </div>
          )}
          {working && <p className="mt-2 text-paragraph-xs text-text-sub-600">{summary ? "Updating the summary…" : "Reading the conversation…"}</p>}
          {!working && summary?.stale && <p className="mt-2 text-paragraph-xs text-text-sub-600">Written before the newest message.</p>}
          {state === "failed" && <p className="mt-2 text-paragraph-xs text-error-base">The AI could not summarize this conversation. Try again.</p>}
          {state === "not_connected" && (
            <p className="mt-2 text-paragraph-xs text-text-sub-600">
              Summaries need the AI, which is not set up yet. An owner or admin can connect it in <Link href="/settings/ai" className="text-primary-base hover:underline">AI provider</Link>.
            </p>
          )}
          {markError && <p className="mt-2 text-paragraph-xs text-error-base">{markError}</p>}
        </div>
        {attention?.needsReply && attention.reasons.length > 0 && (
          <p className="mt-2 text-paragraph-xs text-text-soft-400">Priority: {attention.reasons.join(" · ")}</p>
        )}
      </div>
    </section>
  );
}
