"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { RiDatabase2Line, RiLinkedinBoxFill, RiPlugLine, RiRefreshLine, RiSearchLine, RiStopCircleLine, RiUserAddLine } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Checkbox from "@/components/alignui/checkbox";
import * as Input from "@/components/alignui/input";
import * as Select from "@/components/alignui/select";
import * as Table from "@/components/alignui/table";
import { Frame, FrameFooter, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { PageContainer, PageHeader } from "@/components/page/PageHeader";
import { Callout, Field } from "@/components/settings/SettingsKit";
import {
  importBlocker,
  leadKey,
  leadName,
  MINING_FIELD_LABELS,
  MINING_FIELDS,
  MINING_LIMITS,
  type MinedLead,
  type MiningEvent,
  type MiningField,
  type MiningImportResult,
  type MiningStatus,
} from "@/lib/dataMining/contract";

const COUNTS = ["5", "10", "25", "50"];

/** What the address is worth, in words: "guessed" must never read like "verified". */
function EmailBadge({ lead }: { lead: MinedLead }) {
  if (!lead.email) return null;
  if (lead.emailTier === "bad") return <Badge.Root variant="lighter" color="red" size="small">Likely to bounce</Badge.Root>;
  if (lead.emailEvidence === "found") {
    return <Badge.Root variant="lighter" color={lead.emailTier === "safe" ? "green" : "orange"} size="small">{lead.emailTier === "safe" ? "Found" : "Found, risky"}</Badge.Root>;
  }
  return <Badge.Root variant="lighter" color="orange" size="small">{lead.emailEvidence === "pattern" ? "From a pattern" : "Guessed"}</Badge.Root>;
}

function via(lead: MinedLead, field: MiningField) {
  const provider = lead.filledBy[field];
  return provider ? <span className="text-paragraph-xs text-text-soft-400"> via {provider}</span> : null;
}

function plural(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Reads NDJSON lines from a response as they arrive. */
async function readEvents(response: Response, onEvent: (event: MiningEvent) => void) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line) as MiningEvent);
  }
}

async function errorFrom(response: Response): Promise<string> {
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  return body.error ?? `Request failed (${response.status})`;
}

export function DataMiningClient({ initialStatus }: { initialStatus: MiningStatus }) {
  const [status, setStatus] = useState(initialStatus);
  const [checking, setChecking] = useState(false);
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(String(MINING_LIMITS.defaultCount));
  const [fields, setFields] = useState<MiningField[]>(["email"]);
  const [requireFields, setRequireFields] = useState(false);
  const [paidFill, setPaidFill] = useState(false);
  const [phase, setPhase] = useState<string | null>(null);
  const [leads, setLeads] = useState<MinedLead[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);
  const [imported, setImported] = useState<MiningImportResult | null>(null);
  const [error, setError] = useState("");
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);

  const searching = phase !== null;
  const canPay = status.paidFillAllowed && status.paidProviders.length > 0;
  const importable = (leads ?? []).filter((lead) => !importBlocker(lead));
  const allPicked = importable.length > 0 && importable.every((lead) => picked.has(leadKey(lead)));

  async function recheck() {
    setChecking(true);
    try {
      const response = await fetch("/api/data-mining/status");
      if (response.ok) setStatus((await response.json()) as MiningStatus);
      else setError(await errorFrom(response));
    } catch {
      setError("AgentSDR is not answering. Try again in a moment.");
    } finally {
      setChecking(false);
    }
  }

  async function search(event: React.FormEvent) {
    event.preventDefault();
    if (!query.trim()) return setError("Say who you are looking for.");
    const controller = new AbortController();
    abort.current = controller;
    setError("");
    setImported(null);
    setLeads([]);
    setPicked(new Set());
    setPhase("Starting the search…");
    try {
      const response = await fetch("/api/data-mining/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, count: Number(count), fields, requireFields, paidFill: paidFill && canPay }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(await errorFrom(response));
      await readEvents(response, (item) => {
        if (item.type === "phase") setPhase(item.message);
        else if (item.type === "lead") setLeads((current) => [...(current ?? []), item.lead]);
        // Nothing is ticked: a good address says nothing about whether the company fits.
        else if (item.type === "done") setLeads(item.leads);
        else setError(item.message);
      });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "The search failed");
    } finally {
      setPhase(null);
    }
  }

  async function importPicked() {
    setImporting(true);
    setError("");
    try {
      const response = await fetch("/api/data-mining/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leads: importable.filter((lead) => picked.has(leadKey(lead))) }),
      });
      if (!response.ok) throw new Error(await errorFrom(response));
      setImported((await response.json()) as MiningImportResult);
      setPicked(new Set());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The import failed");
    } finally {
      setImporting(false);
    }
  }

  function toggle(key: string, on: boolean) {
    setPicked((current) => {
      const next = new Set(current);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  return (
    <PageContainer>
      <PageHeader title="Data mining" description="Find new leads in free public sources, check how each email was found, and add the ones you want to People." />

      {error && <Callout tone="error" className="mt-5">{error}</Callout>}
      {imported && (
        <Callout tone={imported.created ? "success" : "info"} className="mt-5" title={`${plural(imported.created, "person", "people")} added`} action={<Link href="/leads" className="text-label-sm hover:underline">Open Leads</Link>}>
          {imported.existing > 0 && <p>{imported.existing} already in People and left unchanged.</p>}
          {imported.skipped.map((row) => <p key={`${row.identity}:${row.error}`}>{row.identity}: {row.error}</p>)}
        </Callout>
      )}

      {status.state !== "ready" ? (
        <Frame className="mt-5">
          <FramePanel>
            <EmptyState
              icon={RiPlugLine}
              title={status.state === "not_configured" ? "OpenLeads is not connected" : "OpenLeads is not answering"}
              description={status.state === "not_configured"
                ? "Data mining uses OpenLeads, a separate program. Start it, set OPENLEADS_URL on the AgentSDR server, then restart AgentSDR."
                : "AgentSDR knows where OpenLeads should be, but nothing answers there. Start it and check again."}
              action={<Button.Root variant="neutral" mode="stroke" size="small" disabled={checking} onClick={() => void recheck()}><Button.Icon as={RiRefreshLine} />{checking ? "Checking…" : "Check again"}</Button.Root>}
            />
          </FramePanel>
        </Frame>
      ) : (
        <>
          <Frame className="mt-5">
            <FramePanel>
              <form onSubmit={(event) => void search(event)} className="space-y-4">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                  <Field label="Who are you looking for?" htmlFor="mining-query" className="flex-1">
                    <Input.Root size="small">
                      <Input.Wrapper>
                        <Input.Icon as={RiSearchLine} />
                        <Input.Input id="mining-query" value={query} maxLength={MINING_LIMITS.queryLength} placeholder="e.g. logistics companies in Mumbai" onChange={(event) => setQuery(event.target.value)} />
                      </Input.Wrapper>
                    </Input.Root>
                  </Field>
                  <Field label="Leads" className="sm:w-24">
                    <Select.Root size="small" value={count} onValueChange={setCount}>
                      <Select.Trigger aria-label="Number of leads"><Select.Value /></Select.Trigger>
                      <Select.Content>{COUNTS.map((n) => <Select.Item key={n} value={n}>{n}</Select.Item>)}</Select.Content>
                    </Select.Root>
                  </Field>
                  {searching
                    ? <Button.Root type="button" variant="neutral" mode="stroke" size="small" onClick={() => abort.current?.abort()}><Button.Icon as={RiStopCircleLine} />Stop</Button.Root>
                    : <Button.Root type="submit" variant="primary" mode="filled" size="small"><Button.Icon as={RiSearchLine} />Find leads</Button.Root>}
                </div>
                <fieldset className="flex flex-wrap items-center gap-x-5 gap-y-2 text-paragraph-sm text-text-strong-950">
                  <legend className="sr-only">Contact details you need</legend>
                  <span className="text-text-sub-600" aria-hidden="true">Details needed</span>
                  {MINING_FIELDS.map((field) => (
                    <label key={field} className="flex items-center gap-2">
                      <Checkbox.Root checked={fields.includes(field)} onCheckedChange={(on) => setFields((current) => MINING_FIELDS.filter((f) => (f === field ? on === true : current.includes(f))))} />
                      {MINING_FIELD_LABELS[field]}
                    </label>
                  ))}
                </fieldset>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-paragraph-sm text-text-strong-950">
                  <label className="flex items-center gap-2">
                    <Checkbox.Root checked={requireFields && fields.length > 0} disabled={!fields.length} onCheckedChange={(on) => setRequireFields(on === true)} />
                    Only leads with all of them
                  </label>
                  {canPay && (
                    <label className="flex items-center gap-2">
                      <Checkbox.Root checked={paidFill && fields.length > 0} disabled={!fields.length} onCheckedChange={(on) => setPaidFill(on === true)} />
                      Fill gaps from {status.paidProviders.join(" and ")} (uses paid credits)
                    </label>
                  )}
                </div>
              </form>
            </FramePanel>
          </Frame>

          <Frame className="mt-5">
            <FrameHeader
              title="Results"
              description={<span aria-live="polite">{searching ? phase : leads ? `${plural(leads.length, "lead")} found` : "Nothing searched yet"}</span>}
              actions={!searching && importable.length > 0 && (
                <Button.Root variant="primary" mode="filled" size="small" disabled={importing || !picked.size} onClick={() => void importPicked()}>
                  <Button.Icon as={RiUserAddLine} />{importing ? "Adding…" : `Add ${picked.size} to People`}
                </Button.Root>
              )}
            />
            <FramePanel className={leads?.length ? "overflow-x-auto p-0 sm:p-0" : undefined}>
              {leads?.length ? (
                <Table.Root className="min-w-[860px]">
                  <Table.Header>
                    <Table.Row>
                      <Table.Head className="w-10"><Checkbox.Root aria-label="Select all leads" checked={allPicked} disabled={searching || !importable.length} onCheckedChange={(on) => setPicked(on === true ? new Set(importable.map(leadKey)) : new Set())} /></Table.Head>
                      <Table.Head>Name</Table.Head>
                      <Table.Head>Company</Table.Head>
                      <Table.Head>Email</Table.Head>
                      <Table.Head>Phone</Table.Head>
                      <Table.Head>Source</Table.Head>
                    </Table.Row>
                  </Table.Header>
                  <Table.Body>
                    {leads.map((lead, index) => {
                      const key = leadKey(lead);
                      const blocker = importBlocker(lead);
                      const name = leadName(lead) || (lead.contactType === "company" ? "Company inbox" : "Unnamed");
                      return (
                        <Table.Row key={`${key}:${index}`}>
                          <Table.Cell><Checkbox.Root aria-label={`Select ${name}${lead.companyName ? ` at ${lead.companyName}` : ""}`} checked={picked.has(key)} disabled={searching || blocker !== null} onCheckedChange={(on) => toggle(key, on === true)} /></Table.Cell>
                          <Table.Cell>
                            <div className="flex items-center gap-1.5 text-label-sm text-text-strong-950">
                              {name}
                              {lead.linkedinUrl && <a href={lead.linkedinUrl} target="_blank" rel="noopener noreferrer" aria-label={`${name} on LinkedIn`}><RiLinkedinBoxFill className="size-4 text-text-sub-600" /></a>}
                            </div>
                            {lead.title && <div className="text-paragraph-xs text-text-sub-600">{lead.title}{via(lead, "title")}</div>}
                            {blocker && <div className="text-paragraph-xs text-text-sub-600">{blocker}</div>}
                          </Table.Cell>
                          <Table.Cell>
                            <div className="text-paragraph-sm text-text-strong-950">{lead.website ? <a href={lead.website} target="_blank" rel="noopener noreferrer" className="hover:underline">{lead.companyName || new URL(lead.website).hostname}</a> : lead.companyName || "–"}</div>
                            {lead.location && <div className="text-paragraph-xs text-text-sub-600">{lead.location}</div>}
                          </Table.Cell>
                          <Table.Cell>
                            {lead.email ? <div className="flex flex-col items-start gap-1 text-paragraph-sm text-text-strong-950"><span>{lead.email}{via(lead, "email")}</span><EmailBadge lead={lead} /></div> : "–"}
                          </Table.Cell>
                          <Table.Cell className="whitespace-nowrap text-paragraph-sm text-text-strong-950">{lead.phone || "–"}{via(lead, "phone")}</Table.Cell>
                          <Table.Cell className="text-paragraph-sm text-text-sub-600">{lead.source || "–"}</Table.Cell>
                        </Table.Row>
                      );
                    })}
                  </Table.Body>
                </Table.Root>
              ) : (
                <EmptyState
                  icon={RiDatabase2Line}
                  title={searching ? "Searching public sources…" : leads ? "No leads found" : "Describe who you want to reach"}
                  description={searching ? "This can take up to two minutes. Leads appear as they are found." : leads ? "Try a broader description, a nearby city, or fewer required details." : "Name a kind of business or role and a place. Nothing is added to People until you choose it."}
                />
              )}
            </FramePanel>
            <FrameFooter>Free sources can return companies that do not fit, so check each one. The email label is about the address only. Adding a lead does not contact them.</FrameFooter>
          </Frame>
        </>
      )}
    </PageContainer>
  );
}
