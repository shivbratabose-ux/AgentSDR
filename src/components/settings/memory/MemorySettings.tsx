"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { formatDate } from "@/components/crm/crm-utils";
import { useDialogs } from "@/components/DialogProvider";
import LearnedMessages from "@/components/settings/LearnedMessages";
import { Callout } from "@/components/settings/SettingsKit";
import { MEMORY_LISTS, memoryLimits, type MemoryCorrection, type MemoryItem, type MemoryKind, type MemoryPage } from "@/lib/memory/rules";

async function call<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch(`/api/settings/memory${path}`, {
    method, cache: "no-store",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Please try again.");

const SECTIONS: { kind: MemoryKind; title: string; description: string; empty: string; again: string }[] = [
  {
    kind: "conversation", title: "Conversation summaries",
    description: "Kept with each email conversation, and used to rank what needs an answer. Your correction is carried into the next summary.",
    empty: "No summaries yet. One is written when you open a long email conversation.",
    again: "A new one is written from the emails when someone opens the conversation.",
  },
  {
    kind: "meeting", title: "Meeting notes",
    description: "Written from recorded calls and shown on the lead. “Rewrite notes” on the meeting replaces your correction.",
    empty: "No meeting notes yet. They are written after a recorded call.",
    again: "They stay deleted until someone writes them again from the meeting.",
  },
];

export function MemorySettings({ canExportShared }: { canExportShared: boolean }) {
  return (
    <div className="space-y-6">
      <LearnedMessages />
      {SECTIONS.map((section) => <MemoryList key={section.kind} {...section} />)}
      <Frame>
        <FrameHeader title="Take a copy" description="Spreadsheets in a ZIP file." />
        <FramePanel className="flex flex-wrap gap-2">
          <Button.Root asChild variant="neutral" mode="stroke" size="small"><a href="/api/settings/memory/export" download>How I write</a></Button.Root>
          {canExportShared && <Button.Root asChild variant="neutral" mode="stroke" size="small"><a href="/api/settings/memory/export?scope=shared" download>All summaries and notes</a></Button.Root>}
        </FramePanel>
      </Frame>
      <p className="text-paragraph-sm text-text-sub-600">
        The AI also uses what you gave it yourself: <TextLink href="/settings/writing">Writing style</TextLink>, <TextLink href="/settings/instructions">Instructions</TextLink> and <TextLink href="/settings/knowledge">Knowledge</TextLink>.
      </p>
    </div>
  );
}

const TextLink = ({ href, children }: { href: string; children: string }) => (
  <Link href={href} className="text-primary-base underline-offset-2 hover:underline">{children}</Link>
);

function MemoryList({ kind, title, description, empty, again }: (typeof SECTIONS)[number]) {
  const dialogs = useDialogs();
  const [page, setPage] = useState<MemoryPage | null>(null);
  const [typed, setTyped] = useState("");
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    (offset: number) => call<MemoryPage>(`?kind=${kind}&offset=${offset}&q=${encodeURIComponent(search)}`),
    [kind, search],
  );
  useEffect(() => {
    let live = true;
    load(0).then((next) => { if (live) { setPage(next); setError(null); } }, (caught) => { if (live) setError(messageOf(caught)); });
    return () => { live = false; };
  }, [load]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await work(); return true; } catch (caught) { setError(messageOf(caught)); return false; } finally { setBusy(false); }
  };
  const correct = (item: MemoryItem, correction: MemoryCorrection) => run(async () => {
    const saved = await call<{ item: MemoryItem }>(`/${kind}/${item.id}`, "PUT", correction);
    setPage((current) => current && { ...current, items: current.items.map((one) => (one.id === item.id ? saved.item : one)) });
  });
  const forget = async (item: MemoryItem) => {
    if (!(await dialogs.confirm({ title: `Delete what the AI wrote about ${item.title}?`, description: `The messages and recordings stay. ${again}`, confirmLabel: "Delete", variant: "error" }))) return;
    await run(async () => {
      await call(`/${kind}/${item.id}`, "DELETE");
      setPage((current) => current && { ...current, items: current.items.filter((one) => one.id !== item.id) });
    });
  };
  const items = page?.items ?? [];

  return (
    <Frame>
      <FrameHeader title={title} description={description} />
      <FramePanel className="space-y-4">
        {(items.length > 0 || search) && (
          <form className="flex gap-2" onSubmit={(event: FormEvent) => { event.preventDefault(); setSearch(typed.trim()); }}>
            <Input.Root size="small" className="min-w-0 flex-1"><Input.Wrapper><Input.Input type="search" aria-label={`Search ${title.toLowerCase()}`} placeholder="Name or words" value={typed} onChange={(event) => { setTyped(event.target.value); if (!event.target.value) setSearch(""); }} /></Input.Wrapper></Input.Root>
            <Button.Root type="submit" size="small" variant="neutral" mode="stroke">Search</Button.Root>
          </form>
        )}
        {error && <Callout tone="error">{error}</Callout>}
        {!page && !error && <p className="text-paragraph-sm text-text-sub-600">Loading…</p>}
        {page && !items.length && <p className="text-paragraph-sm text-text-sub-600">{search ? "Nothing found." : empty}</p>}
        {items.length > 0 && (
          <ul className="divide-y divide-stroke-soft-200">
            {items.map((item) => <MemoryRow key={item.id} item={item} busy={busy} onCorrect={(correction) => correct(item, correction)} onForget={() => void forget(item)} />)}
          </ul>
        )}
        {page?.more && (
          <Button.Root type="button" variant="neutral" mode="stroke" size="small" disabled={busy}
            onClick={() => void run(async () => { const next = await load(items.length); setPage({ items: [...items, ...next.items.filter((one) => !items.some((held) => held.id === one.id))], more: next.more }); })}>
            Show more
          </Button.Root>
        )}
      </FramePanel>
    </Frame>
  );
}

const areaClass = "block w-full resize-y rounded-10 border border-stroke-soft-200 bg-bg-white-0 px-3 py-2 text-paragraph-sm leading-6 text-text-strong-950 focus:border-primary-base focus:outline-none";

function MemoryRow({ item, busy, onCorrect, onForget }: { item: MemoryItem; busy: boolean; onCorrect: (correction: MemoryCorrection) => Promise<boolean>; onForget: () => void }) {
  const [edit, setEdit] = useState<{ summary: string; lists: Record<string, string> } | null>(null);
  const names = Object.entries(MEMORY_LISTS[item.kind]);
  const limits = memoryLimits(item.kind);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!edit) return;
    const lists = Object.fromEntries(Object.entries(edit.lists).map(([key, text]) => [key, text.split("\n").filter((line) => line.trim())]));
    if (await onCorrect({ summary: edit.summary, lists })) setEdit(null);
  };

  return (
    <li className="space-y-2 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Link href={item.href} className="min-w-0 truncate text-label-sm text-text-strong-950 hover:underline">{item.title}</Link>
        <span className="text-paragraph-xs text-text-sub-600">{formatDate(item.at)}{item.corrected ? " · Corrected" : ""}</span>
        {!edit && (
          <span className="ml-auto flex gap-1">
            <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" disabled={busy} onClick={() => setEdit({ summary: item.summary, lists: Object.fromEntries(names.map(([key]) => [key, (item.lists[key] ?? []).join("\n")])) })}>Correct</Button.Root>
            <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" disabled={busy} onClick={onForget}>Delete</Button.Root>
          </span>
        )}
      </div>
      {edit ? (
        <form className="space-y-3" onSubmit={save}>
          <label className="block text-label-xs text-text-sub-600">Summary
            <textarea rows={4} maxLength={limits.summary} className={areaClass} value={edit.summary} onChange={(event) => setEdit({ ...edit, summary: event.target.value })} />
          </label>
          {names.map(([key, label]) => (
            <label key={key} className="block text-label-xs text-text-sub-600">{label}, one per line
              <textarea rows={3} className={areaClass} value={edit.lists[key] ?? ""} onChange={(event) => setEdit({ ...edit, lists: { ...edit.lists, [key]: event.target.value } })} />
            </label>
          ))}
          <div className="flex gap-2">
            <Button.Root type="submit" size="xsmall" disabled={busy || !edit.summary.trim()}>Save</Button.Root>
            <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" onClick={() => setEdit(null)}>Cancel</Button.Root>
          </div>
        </form>
      ) : (
        <>
          <p className="wrap-break-word text-paragraph-sm leading-6 text-text-strong-950">{item.summary}</p>
          {names.map(([key, label]) => (item.lists[key]?.length ? (
            <div key={key} className="text-paragraph-sm text-text-sub-600">
              <p className="text-label-xs">{label}</p>
              <ul className="list-disc pl-5">{item.lists[key]!.map((line, index) => <li key={index}>{line}</li>)}</ul>
            </div>
          ) : null))}
        </>
      )}
    </li>
  );
}
