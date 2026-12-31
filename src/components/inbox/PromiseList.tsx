"use client";

import { useId, useState } from "react";
import { RiAddLine, RiCheckLine, RiCloseLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { dayLabel, type PromiseView } from "@/lib/inbox/promises";
import { cn } from "@/utils/cn";

/** What either side said they would do, each with its date and "Add task". */
export default function PromiseList({ contactId, promises, onChange }: {
  contactId: string;
  promises: PromiseView[];
  onChange: (promises: PromiseView[]) => void;
}) {
  if (promises.length === 0) return null;
  return (
    <div>
      <p className="text-label-xs text-text-sub-600">Promises</p>
      <ul className="mt-1 space-y-2">
        {promises.map((promise) => <PromiseRow key={promise.id} contactId={contactId} promise={promise} onChange={onChange} />)}
      </ul>
    </div>
  );
}

const TASK_LABELS = { open: "Task added", done: "Task done", cancelled: null } as const;

function PromiseRow({ contactId, promise, onChange }: { contactId: string; promise: PromiseView; onChange: (promises: PromiseView[]) => void }) {
  const dateId = useId();
  /** The day being chosen for the task; null while the row is closed. */
  const [day, setDay] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(init: RequestInit) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch(`/api/outreach/inbox/leads/${contactId}/promises/${promise.id}`, { ...init, headers: { "Content-Type": "application/json" } });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not save that. Try again.");
      setDay(null);
      onChange(data.promises);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not save that. Try again.");
    } finally {
      setBusy(false);
    }
  }

  const label = promise.task && TASK_LABELS[promise.task];
  return (
    <li className="text-paragraph-sm">
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-text-strong-950 wrap-break-word">
            <span className="text-text-sub-600">{promise.who === "us" ? "You promised: " : "They promised: "}</span>{promise.what}
          </p>
          <p className="text-paragraph-xs text-text-sub-600">
            {promise.dateSaid
              ? <span className={cn(promise.overdue && "text-error-base")}>{promise.overdue ? "Was due" : "By"} {dayLabel(promise.date)}, said in the email</span>
              : <>No date in the email. Suggested: {dayLabel(promise.date)}</>}
          </p>
          {promise.quote && <p className="text-paragraph-xs text-text-soft-400 wrap-break-word">{dayLabel(promise.saidOn)}: “{promise.quote}”</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {label
            ? <span className="inline-flex items-center gap-1 px-1 text-paragraph-xs text-success-base"><RiCheckLine className="size-4" aria-hidden="true" />{label}</span>
            : day === null && (
              <Button.Root variant="neutral" mode="stroke" size="xxsmall" disabled={busy} onClick={() => setDay(promise.overdue ? "" : promise.date)}>
                <Button.Icon as={RiAddLine} />Add task
              </Button.Root>
            )}
          {day === null && (
            <Button.Root variant="neutral" mode="ghost" size="xxsmall" disabled={busy} aria-label={`Remove from the list: ${promise.what}`} title="Not a promise, or already settled" onClick={() => void send({ method: "DELETE" })}>
              <Button.Icon as={RiCloseLine} />
            </Button.Root>
          )}
        </div>
      </div>
      {day !== null && (
        <form className="mt-1.5 flex flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); void send({ method: "POST", body: JSON.stringify({ day }) }); }}>
          <label htmlFor={dateId} className="text-paragraph-xs text-text-sub-600">{promise.who === "us" ? "Do it by" : "Ask them on"}</label>
          <input id={dateId} type="date" required value={day} onChange={(event) => setDay(event.target.value)} className="h-8 rounded-lg border border-stroke-soft-200 bg-bg-white-0 px-2 text-paragraph-sm text-text-strong-950" />
          <Button.Root type="submit" variant="primary" mode="filled" size="xxsmall" disabled={busy || !day}>Add task</Button.Root>
          <Button.Root type="button" variant="neutral" mode="ghost" size="xxsmall" disabled={busy} onClick={() => { setDay(null); setError(null); }}>Cancel</Button.Root>
        </form>
      )}
      {error && <p role="alert" className="mt-1 text-paragraph-xs text-error-base">{error}</p>}
    </li>
  );
}
