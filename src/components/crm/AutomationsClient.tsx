"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { RiAddLine, RiFlashlightLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import * as Switch from "@/components/alignui/switch";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { useDialogs } from "@/components/DialogProvider";
import { EmptyState } from "@/components/page/EmptyState";
import { PageHeader } from "@/components/page/PageHeader";
import { Callout, Field } from "@/components/settings/SettingsKit";
import {
  againAfterDays, AUTOMATION_LIMITS, describeScope, describeWhen, WEEKDAYS,
  type AutomationInput, type AutomationMatches, type AutomationRunView, type AutomationsResponse, type AutomationView,
} from "@/lib/automations/rules";
import { cn } from "@/utils/cn";
import { ErrorState, fieldClass, LoadingRows, Select, SelectOption } from "./CrmLayout";
import { crmFetch, errorMessage } from "./crm-utils";

const NEW: AutomationInput = {
  name: "Quiet leads", maxLeads: 25, schedule: { days: [1], at: "09:00" }, scope: { stageId: null, quietDays: 14, owner: "mine" }, action: { kind: "notify" },
};
const inputOf = ({ name, maxLeads, schedule, scope, action }: AutomationInput): AutomationInput => ({ name, maxLeads, schedule, scope, action });
const leads = (count: number) => `${count} ${count === 1 ? "lead" : "leads"}`;

/** People's own automations: a list, and a form to make or change one. */
export function AutomationsClient({ show }: { show: string | null }) {
  const dialogs = useDialogs();
  const [data, setData] = useState<AutomationsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<{ id: string | null; input: AutomationInput } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try { setData(await crmFetch<AutomationsResponse>("/automations")); setError(null); }
    catch (caught) { setError(errorMessage(caught)); }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the first load
  useEffect(() => { void load(); }, [load]);

  const act = async (path: string, init: RequestInit) => {
    setBusy(true);
    setError(null);
    try { await crmFetch(path, init); await load(); return true; }
    catch (caught) { setError(errorMessage(caught)); return false; }
    finally { setBusy(false); }
  };
  const remove = async (item: AutomationView) => {
    if (await dialogs.confirm({ title: `Delete “${item.name}”?`, description: "It stops, and its history goes. Tasks it added stay.", confirmLabel: "Delete", variant: "error" })) {
      await act(`/automations/${item.id}`, { method: "DELETE" });
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader title="Automations" description="Have your leads checked at set times, then be told or get tasks. They never write to a lead."
        actions={!form && data && <Button.Root size="small" onClick={() => setForm({ id: null, input: NEW })}><Button.Icon as={RiAddLine} />New automation</Button.Root>} />
      {error && (data ? <Callout tone="error">{error}</Callout> : <ErrorState message={error} onRetry={() => void load()} />)}
      {form && data && (
        <AutomationForm key={form.id ?? "new"} start={form.input} isNew={!form.id} data={data} busy={busy} onCancel={() => setForm(null)}
          onSave={async (input) => {
            if (await act(form.id ? `/automations/${form.id}` : "/automations", { method: form.id ? "PUT" : "POST", body: JSON.stringify(input) })) setForm(null);
          }} />
      )}
      {!data && !error && <LoadingRows />}
      {data && !data.items.length && !form && (
        <EmptyState icon={RiFlashlightLine} title="No automations yet" description="For example: every Monday at 09:00, find my leads nobody has contacted for 14 days, and give me a task to call them." />
      )}
      {data?.items.map((item) => (
        <AutomationCard key={item.id} item={item} data={data} busy={busy} open={item.id === show}
          onSwitch={(enabled) => void act(`/automations/${item.id}`, { method: "PATCH", body: JSON.stringify({ enabled }) })}
          onRun={() => void act(`/automations/${item.id}/run`, { method: "POST" })}
          onEdit={() => setForm({ id: item.id, input: inputOf(item) })}
          onDelete={() => void remove(item)} />
      ))}
    </div>
  );
}

function runText(run: AutomationRunView, isTask: boolean): string {
  if (run.status === "running") return "Running";
  if (run.status === "failed") return run.error ?? "Failed";
  if (!run.found) return "Nothing found";
  if (!isTask) return `Found ${leads(run.found)}`;
  return `${run.done} ${run.done === 1 ? "task" : "tasks"} added${run.found > run.done ? `, ${leads(run.found)} found` : ""}`;
}

function AutomationCard({ item, data, busy, open, onSwitch, onRun, onEdit, onDelete }: {
  item: AutomationView; data: AutomationsResponse; busy: boolean; open: boolean;
  onSwitch: (on: boolean) => void; onRun: () => void; onEdit: () => void; onDelete: () => void;
}) {
  const [found, setFound] = useState<AutomationMatches | null>(null);
  const [error, setError] = useState<string | null>(null);
  const look = useCallback(async () => {
    try { setFound(await crmFetch<AutomationMatches>(`/automations/${item.id}/leads`)); setError(null); }
    catch (caught) { setError(errorMessage(caught)); }
  }, [item.id]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- opened from its notice
  useEffect(() => { if (open) void look(); }, [open, look]);
  const stage = data.stages.find((one) => one.id === item.scope.stageId)?.label ?? null;
  const { action } = item;
  const when = (at: string | Date) => new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: data.timeZone }).format(new Date(at));

  return (
    <Frame>
      <FrameHeader title={item.name} description={`${describeWhen(item.schedule)}: ${describeScope(item.scope, stage, item.owner.name)}`}
        actions={<Switch.Root aria-label={`${item.name} is on`} checked={item.enabled} disabled={busy} onCheckedChange={onSwitch} />} />
      <FramePanel className="space-y-4">
        <p className="text-paragraph-sm text-text-sub-600">
          {action.kind === "notify" ? `Tells ${item.owner.name}.` : `Adds the task “${action.title}”, ${action.dueInDays ? `due after ${action.dueInDays} ${action.dueInDays === 1 ? "day" : "days"}` : "due the same day"}, for ${action.assignTo === "me" ? item.owner.name : "each lead's owner"}.`}
          {" "}{item.nextAt ? `Next: ${when(item.nextAt)}.` : "It is off."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button.Root variant="neutral" mode="stroke" size="xsmall" disabled={busy} onClick={onRun}>Run now</Button.Root>
          <Button.Root variant="neutral" mode="stroke" size="xsmall" disabled={busy} onClick={() => (found ? setFound(null) : void look())}>{found ? "Hide leads" : "Show leads it finds"}</Button.Root>
          <Button.Root variant="neutral" mode="ghost" size="xsmall" disabled={busy} onClick={onEdit}>Edit</Button.Root>
          <Button.Root variant="neutral" mode="ghost" size="xsmall" disabled={busy} onClick={onDelete}>Delete</Button.Root>
        </div>
        {error && <Callout tone="error">{error}</Callout>}
        {found && <Matches found={found} />}
        {item.runs.length > 0 && (
          <ul aria-label="Latest runs" className="space-y-1 border-t border-stroke-soft-200 pt-3 text-paragraph-xs text-text-sub-600">
            {item.runs.map((run) => (
              <li key={run.id} className={cn("flex flex-wrap gap-x-2", run.status === "failed" && "text-error-base")}>
                <span>{when(run.at)}{run.manual ? " (by hand)" : ""}</span><span>{runText(run, action.kind === "task")}</span>
              </li>
            ))}
          </ul>
        )}
      </FramePanel>
    </Frame>
  );
}

function Matches({ found }: { found: AutomationMatches }) {
  if (!found.total) return <p className="text-paragraph-sm text-text-sub-600">No lead fits right now.</p>;
  return (
    <div className="text-paragraph-sm">
      <p className="text-text-sub-600">{leads(found.total)} right now:</p>
      <ul className="mt-1 space-y-1">
        {found.items.map((lead) => (
          <li key={lead.id} className="truncate"><Link href={lead.href} className="text-text-strong-950 hover:underline">{lead.name}</Link>{lead.company && <span className="text-text-sub-600"> · {lead.company}</span>}</li>
        ))}
      </ul>
      {found.total > found.items.length && <p className="mt-1 text-text-sub-600">And {found.total - found.items.length} more.</p>}
    </div>
  );
}

function AutomationForm({ start, isNew, data, busy, onSave, onCancel }: {
  start: AutomationInput; isNew: boolean; data: AutomationsResponse; busy: boolean; onSave: (input: AutomationInput) => Promise<void>; onCancel: () => void;
}) {
  const [input, setInput] = useState(start);
  const [found, setFound] = useState<AutomationMatches | null>(null);
  const [error, setError] = useState<string | null>(null);
  const change = (part: Partial<AutomationInput>) => { setInput({ ...input, ...part }); setFound(null); };
  const { schedule, scope, action } = input;
  const number = (value: string) => (value === "" ? 0 : Number(value));
  const check = async () => {
    try { setFound(await crmFetch<AutomationMatches>("/automations/check", { method: "POST", body: JSON.stringify(input) })); setError(null); }
    catch (caught) { setError(errorMessage(caught)); }
  };

  return (
    <Frame>
      <FrameHeader title={isNew ? "New automation" : "Edit automation"} description={`Times are in your organization's time zone, ${data.timeZone}.`} />
      <FramePanel>
        <form className="space-y-6" onSubmit={(event: FormEvent) => { event.preventDefault(); void onSave(input); }}>
          <Field label="Name" htmlFor="automation-name">
            <input id="automation-name" required maxLength={AUTOMATION_LIMITS.name} className={fieldClass} value={input.name} onChange={(event) => change({ name: event.target.value })} />
          </Field>

          <fieldset className="space-y-3">
            <legend className="text-label-sm text-text-strong-950">When</legend>
            <div className="flex flex-wrap gap-2">
              {WEEKDAYS.map((label, index) => {
                const on = schedule.days.includes(index + 1);
                return (
                  <button key={label} type="button" aria-pressed={on} aria-label={label}
                    onClick={() => change({ schedule: { ...schedule, days: on ? schedule.days.filter((day) => day !== index + 1) : [...schedule.days, index + 1].sort((a, b) => a - b) } })}
                    className={cn("h-9 rounded-lg px-3 text-label-sm ring-1 ring-inset transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary-base", on ? "bg-primary-alpha-10 text-primary-base ring-primary-base" : "text-text-sub-600 ring-stroke-soft-200 hover:bg-bg-weak-50")}>
                    {label.slice(0, 3)}
                  </button>
                );
              })}
              <input type="time" required aria-label="Time" className={cn(fieldClass, "w-32")} value={schedule.at} onChange={(event) => change({ schedule: { ...schedule, at: event.target.value } })} />
            </div>
          </fieldset>

          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="Whose leads"><Select ariaLabel="Whose leads" value={scope.owner} onChange={(owner) => change({ scope: { ...scope, owner: owner as typeof scope.owner } })}>
              <SelectOption value="mine">Mine</SelectOption><SelectOption value="nobody">Without an owner</SelectOption><SelectOption value="anyone">Everyone&apos;s</SelectOption>
            </Select></Field>
            <Field label="In stage"><Select ariaLabel="In stage" value={scope.stageId ?? "any"} onChange={(stageId) => change({ scope: { ...scope, stageId: stageId === "any" ? null : stageId } })}>
              <SelectOption value="any">Every stage</SelectOption>
              {data.stages.map((stage) => <SelectOption key={stage.id} value={stage.id}>{stage.label}</SelectOption>)}
            </Select></Field>
            <Field label="Days without contact" htmlFor="automation-quiet" description="0 finds them however recent.">
              <input id="automation-quiet" type="number" min={0} max={AUTOMATION_LIMITS.quietDays} className={fieldClass} value={scope.quietDays} onChange={(event) => change({ scope: { ...scope, quietDays: number(event.target.value) } })} />
            </Field>
          </div>

          <div className="space-y-4">
            <Field label="Then"><Select ariaLabel="Then" value={action.kind} onChange={(kind) => change({ action: kind === "task" ? { kind: "task", title: "Call them", dueInDays: 0, assignTo: "me" } : { kind: "notify" } })}>
              <SelectOption value="notify">Tell me how many there are</SelectOption><SelectOption value="task">Add a task to each lead</SelectOption>
            </Select></Field>
            {action.kind === "task" && <>
              <Field label="Task" htmlFor="automation-task" description={`A lead gets it again after ${againAfterDays(scope)} days at the earliest, and never while the last one is open.`}>
                <input id="automation-task" required maxLength={AUTOMATION_LIMITS.title} className={fieldClass} value={action.title} onChange={(event) => change({ action: { ...action, title: event.target.value } })} />
              </Field>
              <div className="grid gap-4 sm:grid-cols-3">
                <Field label="For"><Select ariaLabel="For" value={action.assignTo} onChange={(assignTo) => change({ action: { ...action, assignTo: assignTo as typeof action.assignTo } })}>
                  <SelectOption value="me">Me</SelectOption><SelectOption value="lead_owner">The lead&apos;s owner</SelectOption>
                </Select></Field>
                <Field label="Due after days" htmlFor="automation-due"><input id="automation-due" type="number" min={0} max={AUTOMATION_LIMITS.dueInDays} className={fieldClass} value={action.dueInDays} onChange={(event) => change({ action: { ...action, dueInDays: number(event.target.value) } })} /></Field>
                <Field label="At most each time" htmlFor="automation-max"><input id="automation-max" type="number" min={1} max={AUTOMATION_LIMITS.maxLeads} className={fieldClass} value={input.maxLeads} onChange={(event) => change({ maxLeads: number(event.target.value) })} /></Field>
              </div>
            </>}
          </div>

          {error && <Callout tone="error">{error}</Callout>}
          {found && <Matches found={found} />}
          <div className="flex flex-wrap gap-2">
            <Button.Root type="submit" size="small" disabled={busy || !schedule.days.length}>Save</Button.Root>
            {/* It is checked as the signed-in person; an admin editing a colleague's sees that one's leads on its card. */}
            {(isNew || scope.owner !== "mine") && <Button.Root type="button" variant="neutral" mode="stroke" size="small" disabled={busy || !schedule.days.length} onClick={() => void check()}>Check which leads fit</Button.Root>}
            <Button.Root type="button" variant="neutral" mode="ghost" size="small" onClick={onCancel}>Cancel</Button.Root>
          </div>
        </form>
      </FramePanel>
    </Frame>
  );
}
