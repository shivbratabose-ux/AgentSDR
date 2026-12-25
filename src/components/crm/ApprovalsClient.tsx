"use client";
/* eslint-disable react-hooks/set-state-in-effect */

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { RiCheckLine, RiHistoryLine, RiShieldCheckLine, RiTimeLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { NAV_BADGES_CHANGED } from "@/components/nav/navConfig";
import { PageHeader } from "@/components/page/PageHeader";
import { PageTabs } from "@/components/page/PageTabs";
import { approvalNoteError, type ApprovalDecision, type ApprovalDecisionResponse, type ApprovalItem, type ApprovalsResponse } from "@/lib/crm/approvalRules";
import { cn } from "@/utils/cn";
import { ApprovalContentView } from "./ApprovalContentView";
import { dangerButtonClass, ErrorState, fieldClass, LoadingRows, primaryButtonClass, secondaryButtonClass } from "./CrmLayout";
import { crmFetch, errorMessage, formatDate, timeAgo } from "./crm-utils";

type View = "waiting" | "decided";
type Notice = { tone: "success" | "warning"; text: string };

export function approvalStatusLabel(item: Pick<ApprovalItem, "status" | "draftStatus">): { label: string; color: "green" | "orange" | "red" | "gray" | "blue" } {
  switch (item.status) {
    case "pending": return { label: "Waiting for approval", color: "orange" };
    case "approved":
      if (item.draftStatus === "sent") return { label: "Approved and sent", color: "green" };
      if (item.draftStatus === "delivery_uncertain") return { label: "Approved, delivery not confirmed", color: "orange" };
      return { label: "Approved, not sent", color: "orange" };
    case "rejected": return { label: "Rejected", color: "red" };
    case "changes_requested": return { label: "Changes requested", color: "blue" };
    case "cancelled": return { label: "Cancelled: changed since", color: "gray" };
  }
}

function resultNotice(name: string, result: ApprovalDecisionResponse): Notice {
  if (result.problem) {
    const done = { approve: result.sent ? "" : result.deliveryUnconfirmed ? "Approved, but delivery is not confirmed. Check whether it arrived before sending again: " : "Approved, but the message was not sent: ", reject: "Rejected, but the draft was not discarded: ", request_changes: "Changes requested, but the AI did not rewrite it: " }[result.decision];
    return { tone: "warning", text: `${name}: ${done}${result.problem}` };
  }
  if (result.decision === "approve") return { tone: "success", text: `Approved and sent to ${name}` };
  if (result.decision === "reject") return { tone: "success", text: `Rejected. Nothing was sent to ${name}` };
  return { tone: "success", text: result.rewritten ? `The AI rewrote the message to ${name}; the new version is waiting below` : `Sent back with your note. ${name}'s draft can be edited and requested again` };
}

/** The approval queue: what waits for a reviewer, and what was decided. */
export function ApprovalsClient() {
  const [view, setView] = useState<View>("waiting");
  const [data, setData] = useState<ApprovalsResponse | null>(null);
  const [loadedView, setLoadedView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setError(null);
    try {
      const next = await crmFetch(`/approvals?view=${view}`) as ApprovalsResponse;
      if (mine !== generation.current) return;
      setData(next);
      setLoadedView(view);
    } catch (cause) {
      if (mine === generation.current) setError(errorMessage(cause));
    }
  }, [view]);
  useEffect(() => { void load(); }, [load]);

  const afterDecision = (next: Notice) => {
    setNotice(next);
    void load();
    window.dispatchEvent(new Event(NAV_BADGES_CHANGED));
  };
  const policy = data?.policy;
  const ready = data && loadedView === view;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Approvals"
        description={policy?.canReview === false
          ? "Your messages to leads wait here until a reviewer approves them."
          : "Read each message as the lead will, then approve it, reject it or ask for changes. An approval covers only that exact text and recipient."}
      />
      {policy && !policy.required && (
        <p className="rounded-xl bg-bg-weak-50 px-4 py-3 text-paragraph-sm text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200">
          Approval is off: messages go out as soon as someone presses Send. An owner or admin can switch it on in <Link href="/settings/organization" className="text-text-strong-950 underline underline-offset-2">Settings → General</Link>.
        </p>
      )}
      <PageTabs<View>
        label="Approvals"
        value={view}
        onChange={(next) => { setView(next); setNotice(null); }}
        tabs={[
          { value: "waiting", label: "Waiting", icon: RiTimeLine, count: data?.pending },
          { value: "decided", label: "Decided", icon: RiHistoryLine },
        ]}
      />
      {notice && (
        <div role="status" className={cn("flex items-start gap-2 rounded-xl px-4 py-2.5 text-paragraph-sm ring-1 ring-inset", notice.tone === "success" ? "bg-success-lighter text-success-dark ring-success-light" : "bg-warning-lighter text-warning-dark ring-warning-light")}>
          <span className="min-w-0 flex-1">{notice.text}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-label-xs opacity-70 hover:opacity-100">Dismiss</button>
        </div>
      )}
      {error && <ErrorState message={error} onRetry={() => void load()} />}
      {!ready && !error && <Frame><FramePanel><LoadingRows /></FramePanel></Frame>}
      {ready && data.approvals.length === 0 && (
        <Frame><FramePanel>
          {view === "waiting"
            ? <EmptyState icon={RiShieldCheckLine} title="Nothing is waiting" description="Messages that need approval appear here." />
            : <EmptyState icon={RiHistoryLine} title="No decisions yet" description="Approved, rejected and returned messages are kept here." />}
        </FramePanel></Frame>
      )}
      {ready && data.approvals.map((item) => (
        <ApprovalCard
          key={item.id}
          item={item}
          canDecide={data.policy.canReview && item.status === "pending"}
          onDecided={(result) => afterDecision(resultNotice(item.person.name, result))}
          onFailed={(message) => afterDecision({ tone: "warning", text: `${item.person.name}: ${message}` })}
        />
      ))}
    </div>
  );
}

function ApprovalCard({ item, canDecide, onDecided, onFailed }: {
  item: ApprovalItem;
  canDecide: boolean;
  onDecided: (result: ApprovalDecisionResponse) => void;
  /** Refused: often someone else decided or the message changed, so the card may be gone after the reload. */
  onFailed: (message: string) => void;
}) {
  /** Which decision is asking for its reason. */
  const [asking, setAsking] = useState<"reject" | "request_changes" | null>(null);
  const [note, setNote] = useState("");
  const [rewrite, setRewrite] = useState(item.canRewrite);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const state = approvalStatusLabel(item);

  const decide = async (decision: ApprovalDecision) => {
    const problem = approvalNoteError(decision, decision === "approve" ? null : note);
    if (problem) { setError(problem); return; }
    setBusy(true);
    setError(null);
    try {
      onDecided(await crmFetch(`/approvals/${item.id}/decision`, {
        method: "POST",
        body: JSON.stringify({ decision, ...(decision === "approve" ? {} : { note }), ...(decision === "request_changes" ? { rewrite } : {}) }),
      }) as ApprovalDecisionResponse);
    } catch (cause) {
      setBusy(false);
      onFailed(errorMessage(cause));
    }
  };

  return (
    <Frame>
      <FramePanel className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-label-md text-text-strong-950">
              <Link href={`/crm/records/${item.recordId}`} className="underline-offset-2 hover:underline">{item.person.name}</Link>
            </h2>
            <p className="text-paragraph-sm text-text-sub-600">{[item.person.title, item.person.company].filter(Boolean).join(" · ")}</p>
          </div>
          <div className="text-right">
            <Badge.Root variant="lighter" size="medium" color={state.color}>{state.label}</Badge.Root>
            <p className="mt-1 text-paragraph-xs text-text-soft-400" title={formatDate(item.requestedAt)}>Requested by {item.requestedBy}, {timeAgo(item.requestedAt)}</p>
          </div>
        </div>
        <div className={cn("grid gap-4", item.latestInbound && "lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]")}>
          {item.latestInbound && (
            <div className="min-w-0 rounded-xl bg-bg-weak-50 p-3.5 ring-1 ring-inset ring-stroke-soft-200">
              <p className="mb-2 text-label-sm text-text-sub-600">Their latest message{item.latestInbound.at ? `, ${formatDate(item.latestInbound.at)}` : ""}</p>
              <p className="max-h-72 overflow-y-auto whitespace-pre-wrap text-paragraph-sm leading-6 text-text-sub-600">{item.latestInbound.text}</p>
            </div>
          )}
          <ApprovalContentView content={item.content} />
        </div>
        {item.closesLead && <p className="text-paragraph-sm text-text-sub-600">The lead is closed once this is sent.</p>}
        {item.decidedBy && (
          <p className="text-paragraph-sm text-text-sub-600">
            Decided by {item.decidedBy}{item.decidedAt ? `, ${formatDate(item.decidedAt)}` : ""}{item.note ? <>: <span className="text-text-strong-950">{item.note}</span></> : null}
          </p>
        )}
        {error && <p role="alert" className="text-paragraph-sm text-error-base">{error}</p>}
        {canDecide && (asking ? (
          <div className="space-y-3">
            <label className="block">
              <span className="mb-1.5 block text-label-sm text-text-strong-950">{asking === "reject" ? "Why is it rejected?" : "What should change?"}</span>
              <textarea autoFocus className={cn(fieldClass, "min-h-20 resize-y")} value={note} onChange={(event) => setNote(event.target.value)} disabled={busy} />
            </label>
            {asking === "request_changes" && item.canRewrite && (
              <label className="flex items-center gap-2 text-paragraph-sm text-text-sub-600">
                <input type="checkbox" checked={rewrite} onChange={(event) => setRewrite(event.target.checked)} disabled={busy} />
                Have the AI rewrite it from this note and queue the new version
              </label>
            )}
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={busy || !note.trim()} className={asking === "reject" ? cn(dangerButtonClass, "h-9") : primaryButtonClass} onClick={() => void decide(asking)}>
                {busy ? "Saving…" : asking === "reject" ? "Reject and discard" : "Send back"}
              </button>
              <button type="button" disabled={busy} className={secondaryButtonClass} onClick={() => { setAsking(null); setError(null); }}>Cancel</button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={busy} aria-busy={busy || undefined} className={primaryButtonClass} onClick={() => void decide("approve")}>
              <RiCheckLine className="size-4" aria-hidden="true" />{busy ? "Sending…" : "Approve and send"}
            </button>
            <button type="button" disabled={busy} className={secondaryButtonClass} onClick={() => setAsking("request_changes")}>Request changes</button>
            <button type="button" disabled={busy} className={cn(dangerButtonClass, "h-9")} onClick={() => setAsking("reject")}>Reject</button>
          </div>
        ))}
      </FramePanel>
    </Frame>
  );
}

/**
 * On a draft: where its latest approval request stands, with the reviewer's
 * note. Nothing for a draft that was never requested, or that a reviewer sent
 * straight away. `version` re-reads it after the draft changes.
 */
export function DraftApprovalNotice({ draftId, version }: { draftId: string; version: string }) {
  const [item, setItem] = useState<ApprovalItem | null>(null);
  useEffect(() => {
    let live = true;
    crmFetch(`/approvals?draftId=${draftId}`)
      .then((body) => { if (live) setItem((body as ApprovalsResponse).approvals[0] ?? null); })
      .catch(() => { if (live) setItem(null); });
    return () => { live = false; };
  }, [draftId, version]);
  if (!item || item.draftId !== draftId || item.draftStatus === "sent") return null;
  const text = {
    pending: `Waiting for approval, requested by ${item.requestedBy} ${timeAgo(item.requestedAt)}. Editing the draft cancels the request.`,
    approved: item.draftStatus === "awaiting_review"
      ? `Approved by ${item.decidedBy}, not sent yet. Send it as it is; any change needs a new approval.`
      : item.draftStatus === "failed"
        ? `Approved by ${item.decidedBy}, but sending failed.`
        : `Approved by ${item.decidedBy}, but delivery is not confirmed. Check whether it arrived before sending again.`,
    rejected: `Rejected by ${item.decidedBy}: ${item.note}`,
    changes_requested: `${item.decidedBy} asked for changes: ${item.note}`,
    cancelled: "The message changed after approval was requested. Send it again to ask for a new one.",
  }[item.status];
  const urgent = item.status === "rejected" || item.status === "changes_requested";
  return (
    <p role="status" className={cn("rounded-lg px-3 py-2.5 text-paragraph-sm ring-1 ring-inset", urgent ? "bg-warning-lighter text-warning-dark ring-warning-light" : "bg-information-lighter text-information-dark ring-information-light")}>
      {text}
    </p>
  );
}
