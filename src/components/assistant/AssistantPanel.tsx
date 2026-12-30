"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { RiAlertLine, RiCheckLine, RiCloseLine, RiLoader4Line, RiSearchLine, RiSendPlane2Fill, RiStopFill } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Modal from "@/components/alignui/modal";
import { NAV_BADGES_CHANGED } from "@/components/nav/navConfig";
import { answerParts, NOT_CONFIRMED, recordOnPage, USER_MESSAGE_MAX, type ChatMessage, type ChatStep, type ConfirmCard } from "@/lib/assistant/rules";
import { cn } from "@/utils/cn";

const OPEN = "agentsdr:ask";
export const openAssistant = () => window.dispatchEvent(new Event(OPEN));

type Problem = { message: string; setUp: boolean };
type Outcome = { title: string; state: "done" | "failed" | "declined" };

async function post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/assistant/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  const data = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (!response.ok || !data) throw Object.assign(new Error(data?.error ?? "AgentSDR did not answer. Try again."), { code: data?.code });
  return data;
}
const problemOf = (error: unknown): Problem => ({ message: error instanceof Error ? error.message : String(error), setUp: (error as { code?: string }).code === "AI_NOT_CONNECTED" });

/**
 * The chat over any page (sidebar, or Ctrl/⌘ J). It lives in this tab only and
 * is gone when the page is loaded again; moving between pages keeps it. The
 * page drives the steps (src/lib/assistant), so it can show each one and stop.
 */
export function AssistantPanel() {
  const router = useRouter();
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [cards, setCards] = useState<ConfirmCard[]>([]);
  const [outcomes, setOutcomes] = useState<Record<string, Outcome>>({});
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  /** Asking the AI can be stopped; a confirmed change cannot. */
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const show = () => setOpen(true);
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "j") { event.preventDefault(); setOpen((value) => !value); }
    };
    window.addEventListener(OPEN, show);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener(OPEN, show); window.removeEventListener("keydown", onKey); };
  }, []);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [messages, cards, busy, problem, open]);

  /** Asks for steps until the model is done, a card needs an answer, or something fails. What is done so far is always kept. */
  async function go(from: ChatMessage[]) {
    const controller = new AbortController();
    abort.current = controller;
    setBusy(true);
    setAsking(true);
    setProblem(null);
    let all = from;
    try {
      for (let more = true; more;) {
        const step = await post<ChatStep>("chat", { messages: all, page: window.location.pathname }, controller.signal);
        all = [...all, ...step.messages];
        setMessages(all);
        setCards(step.confirm);
        more = step.more;
      }
    } catch (error) {
      if (!controller.signal.aborted) setProblem(problemOf(error));
    } finally {
      if (abort.current === controller) { abort.current = null; setBusy(false); setAsking(false); }
    }
  }

  function ask(question: string) {
    if (!question.trim() || busy) return;
    const next: ChatMessage[] = [...messages, { role: "user", content: question.trim() }];
    // Typing on instead of answering a card is a no.
    setOutcomes((current) => ({ ...current, ...Object.fromEntries(cards.map((card) => [card.call.id, { title: card.title, state: "declined" as const }])) }));
    setCards([]);
    setMessages(next);
    setText("");
    void go(next);
  }

  async function decide(card: ConfirmCard, yes: boolean) {
    if (busy) return;
    let message: ChatMessage = { role: "tool", toolCallId: card.call.id, content: NOT_CONFIRMED };
    let state: Outcome["state"] = "declined";
    if (yes) {
      setBusy(true);
      setProblem(null);
      try {
        const result = await post<{ message: ChatMessage; failed: boolean }>("confirm", { call: card.call });
        message = result.message;
        state = result.failed ? "failed" : "done";
      } catch (error) {
        setProblem({ ...problemOf(error), message: `${problemOf(error).message} Look at the lead before you confirm again: it may have gone through.` });
        setBusy(false);
        return;
      }
      window.dispatchEvent(new Event(NAV_BADGES_CHANGED));
      router.refresh();
    }
    const next = [...messages, message];
    const left = cards.filter((other) => other.call.id !== card.call.id);
    setOutcomes((current) => ({ ...current, [card.call.id]: { title: card.title, state } }));
    setMessages(next);
    setCards(left);
    if (left.length) setBusy(false); else void go(next);
  }

  function startOver() {
    abort.current?.abort();
    setMessages([]); setCards([]); setOutcomes({}); setProblem(null);
  }

  const ideas = [
    ...(recordOnPage(pathname) ? ["Where do things stand with this lead?"] : []),
    "What needs me today?", "Which interested leads are waiting for an answer?", "Add a task to call a lead tomorrow",
  ];

  return (
    <Modal.Root open={open} onOpenChange={setOpen}>
      <Modal.SideContent size="max-w-md">
        <Modal.Header>
          <Modal.Title>Ask AgentSDR</Modal.Title>
          <Modal.Description>It reads and works your CRM. Nothing is changed or sent until you confirm it.</Modal.Description>
          {messages.length > 0 && <button type="button" onClick={startOver} className="mt-1 text-label-xs text-primary-base hover:underline">New chat</button>}
        </Modal.Header>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5" aria-live="polite">
          {!messages.length && (
            <div className="space-y-2">
              {ideas.map((idea) => (
                <button key={idea} type="button" onClick={() => (idea.startsWith("Add") ? setText("Add a task to call … tomorrow") : ask(idea))} className="block w-full rounded-xl px-3 py-2.5 text-left text-paragraph-sm text-text-sub-600 outline-none ring-1 ring-inset ring-stroke-soft-200 transition hover:bg-bg-weak-50 hover:text-text-strong-950 focus-visible:ring-2 focus-visible:ring-primary-base">{idea}</button>
              ))}
              <p className="pt-1 text-paragraph-xs text-text-soft-400">The chat is not saved. It ends when you reload the page.</p>
            </div>
          )}
          {messages.map((message, index) => <Message key={index} message={message} outcomes={outcomes} waiting={cards} />)}
          {cards.map((card) => <Card key={card.call.id} card={card} busy={busy} onDecide={(yes) => void decide(card, yes)} />)}
          {busy && <p className="flex items-center gap-2 text-paragraph-sm text-text-soft-400"><RiLoader4Line className="size-4 animate-spin" aria-hidden="true" />Working…</p>}
          {problem && (
            <div role="alert" className="rounded-xl bg-error-lighter px-3 py-2.5 text-paragraph-sm text-error-dark">
              {problem.message}
              {problem.setUp
                ? <Link href="/settings/ai" onClick={() => setOpen(false)} className="mt-1 block text-label-sm underline">Open AI provider</Link>
                : !cards.length && <button type="button" onClick={() => void go(messages)} className="mt-1 block text-label-sm underline">Try again</button>}
            </div>
          )}
          <div ref={end} />
        </div>

        <form className="flex shrink-0 items-end gap-2 border-t border-stroke-soft-200 p-4" onSubmit={(event) => { event.preventDefault(); ask(text); }}>
          <textarea
            value={text} onChange={(event) => setText(event.target.value)} maxLength={USER_MESSAGE_MAX} rows={2} autoFocus aria-label="Your message" placeholder="Ask, or say what to do…"
            onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); ask(text); } }}
            className="min-w-0 flex-1 resize-none rounded-xl bg-bg-white-0 px-3 py-2 text-paragraph-sm text-text-strong-950 outline-none ring-1 ring-inset ring-stroke-soft-200 placeholder:text-text-soft-400 focus:ring-2 focus:ring-primary-base"
          />
          {asking
            ? <Button.Root type="button" variant="neutral" mode="stroke" size="small" aria-label="Stop" onClick={() => abort.current?.abort()}><Button.Icon as={RiStopFill} /></Button.Root>
            : <Button.Root type="submit" size="small" aria-label="Send" disabled={busy || !text.trim()}><Button.Icon as={RiSendPlane2Fill} /></Button.Root>}
        </form>
      </Modal.SideContent>
    </Modal.Root>
  );
}

function Message({ message, outcomes, waiting }: { message: ChatMessage; outcomes: Record<string, Outcome>; waiting: ConfirmCard[] }) {
  if (message.role === "tool") return null;
  if (message.role === "user") return <p className="ml-8 whitespace-pre-wrap wrap-break-word rounded-xl bg-bg-weak-50 px-3 py-2 text-paragraph-sm text-text-strong-950">{message.content}</p>;
  const calls = message.toolCalls ?? [];
  const looked = calls.filter((call) => !outcomes[call.id] && !waiting.some((card) => card.call.id === call.id)).length;
  return (
    <div className="space-y-1.5">
      {message.content && (
        <p className="whitespace-pre-wrap wrap-break-word text-paragraph-sm text-text-strong-950">
          {answerParts(message.content, window.location.origin).map((part, index) => (part.href ? <Link key={index} href={part.href} className="text-primary-base hover:underline">{part.text}</Link> : part.text))}
        </p>
      )}
      {looked > 0 && <p className="flex items-center gap-1.5 text-paragraph-xs text-text-soft-400"><RiSearchLine className="size-3.5" aria-hidden="true" />Looked in the CRM</p>}
      {calls.map((call) => outcomes[call.id]).filter(Boolean).map((outcome, index) => {
        const Icon = { done: RiCheckLine, failed: RiAlertLine, declined: RiCloseLine }[outcome.state];
        return (
          <p key={index} className={cn("flex items-center gap-1.5 text-label-xs", { done: "text-success-dark", failed: "text-error-dark", declined: "text-text-soft-400" }[outcome.state])}>
            <Icon className="size-3.5" aria-hidden="true" />{outcome.title}: {{ done: "you confirmed", failed: "you confirmed, but it was refused", declined: "not done" }[outcome.state]}
          </p>
        );
      })}
    </div>
  );
}

function Card({ card, busy, onDecide }: { card: ConfirmCard; busy: boolean; onDecide: (yes: boolean) => void }) {
  return (
    <section aria-label={card.title} className="space-y-3 rounded-xl p-4 ring-1 ring-inset ring-stroke-sub-300">
      <p className="text-label-sm text-text-strong-950">{card.title}</p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-paragraph-sm">
        {card.rows.map((row, index) => (
          <div key={index} className="contents"><dt className="text-text-soft-400">{row.label}</dt><dd className="min-w-0 wrap-break-word text-text-strong-950">{row.value}</dd></div>
        ))}
      </dl>
      {card.text && <p className="max-h-72 overflow-y-auto whitespace-pre-wrap wrap-break-word rounded-lg bg-bg-weak-50 p-3 text-paragraph-sm text-text-strong-950">{card.text}</p>}
      {card.sends && <p className="text-paragraph-xs text-text-sub-600">This goes to the lead and cannot be undone. If your organization approves messages first, it waits for that.</p>}
      <div className="flex gap-2">
        <Button.Root type="button" size="xsmall" disabled={busy} onClick={() => onDecide(true)}>{card.sends ? "Confirm and send" : "Confirm"}</Button.Root>
        <Button.Root type="button" variant="neutral" mode="stroke" size="xsmall" disabled={busy} onClick={() => onDecide(false)}>Don&apos;t do it</Button.Root>
      </div>
    </section>
  );
}
