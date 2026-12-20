"use client";
/* eslint-disable react-hooks/set-state-in-effect */

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { RiAddLine, RiDeleteBinLine, RiFocus3Line, RiPencilLine, RiRefreshLine } from "@remixicon/react";

import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Checkbox from "@/components/alignui/checkbox";
import * as Input from "@/components/alignui/input";
import * as Modal from "@/components/alignui/modal";
import * as Select from "@/components/alignui/select";
import * as Textarea from "@/components/alignui/textarea";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { EmptyState } from "@/components/page/EmptyState";
import { Callout, Field } from "@/components/settings/SettingsKit";
import {
  ICP_LIMITS,
  LEAD_TIERS,
  SENIORITY_LABELS,
  SENIORITY_LEVELS,
  type IcpConfig,
  type IcpFieldOption,
  type IcpMatchKind,
  type IcpResponse,
  type IcpRule,
  type ScoredLeadsResponse,
  type ScoringSummary,
  type Seniority,
} from "@/lib/scoring/icp";
import { cn } from "@/utils/cn";
import { ScoreBadge, TIER_LABEL } from "./ScoreBadge";

const MATCH_LABEL: Record<IcpMatchKind, string> = {
  any_of: "Contains any of",
  range: "Number between",
  seniority: "Seniority is",
};

const ENTITY_LABEL = { person: "Person", company: "Company" } as const;

async function scoringFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body) headers.set("Content-Type", "application/json");
  const response = await fetch(`/api/scoring${path}`, { ...init, headers });
  const body = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body as T;
}

function fieldKey(field: { entity: string; key: string }): string {
  return `${field.entity}:${field.key}`;
}

function matchSummary(rule: IcpRule): string {
  const m = rule.match;
  if (m.kind === "any_of") return `contains ${m.values.slice(0, 4).map((v) => `“${v}”`).join(", ")}${m.values.length > 4 ? ` +${m.values.length - 4}` : ""}`;
  if (m.kind === "range") {
    if (m.min !== null && m.max !== null) return `between ${m.min.toLocaleString()} and ${m.max.toLocaleString()}`;
    return m.min !== null ? `at least ${m.min.toLocaleString()}` : `at most ${m.max!.toLocaleString()}`;
  }
  return `is ${m.levels.map((l) => SENIORITY_LABELS[l]).join(", ")}`;
}

function newRuleId(): string {
  return `r${Math.random().toString(36).slice(2, 10)}`;
}

// ---------------------------------------------------------------------------
// Rule editor
// ---------------------------------------------------------------------------

function RuleModal({ rule, fields, onClose, onSave }: {
  rule: IcpRule | null;
  fields: IcpFieldOption[];
  onClose: () => void;
  onSave: (rule: IcpRule) => void;
}) {
  const titleField = fields.find((f) => f.entity === "person" && f.key === "title") ?? fields[0];
  const [label, setLabel] = useState(rule?.label ?? "");
  const [field, setField] = useState(rule ? fieldKey(rule.field) : titleField ? fieldKey(titleField) : "");
  const [kind, setKind] = useState<IcpMatchKind>(rule?.match.kind ?? "any_of");
  const [values, setValues] = useState(rule?.match.kind === "any_of" ? rule.match.values.join("\n") : "");
  const [min, setMin] = useState(rule?.match.kind === "range" && rule.match.min !== null ? String(rule.match.min) : "");
  const [max, setMax] = useState(rule?.match.kind === "range" && rule.match.max !== null ? String(rule.match.max) : "");
  const [levels, setLevels] = useState<Seniority[]>(rule?.match.kind === "seniority" ? rule.match.levels : ["c_level", "vp", "head", "director"]);
  const [weight, setWeight] = useState(String(rule?.weight || 20));
  const [exclude, setExclude] = useState(rule?.exclude ?? false);
  const [error, setError] = useState("");

  function submit() {
    const [entity, key] = field.split(":") as ["person" | "company", string];
    if (!label.trim()) return setError("Give the rule a name.");
    if (!key) return setError("Pick a column.");
    let match: IcpRule["match"];
    if (kind === "any_of") {
      const list = values.split(/[\n,]/).map((v) => v.trim()).filter(Boolean);
      if (!list.length) return setError("Add at least one value.");
      match = { kind, values: list };
    } else if (kind === "range") {
      const lo = min.trim() === "" ? null : Number(min);
      const hi = max.trim() === "" ? null : Number(max);
      if ((lo !== null && !Number.isFinite(lo)) || (hi !== null && !Number.isFinite(hi))) return setError("Minimum and maximum must be numbers.");
      if (lo === null && hi === null) return setError("Set a minimum, a maximum or both.");
      match = { kind, min: lo, max: hi };
    } else {
      if (!levels.length) return setError("Pick at least one seniority.");
      match = { kind, levels };
    }
    const w = Number(weight);
    if (!exclude && (!Number.isFinite(w) || w < 1 || w > 100)) return setError("Weight must be between 1 and 100.");
    onSave({ id: rule?.id ?? newRuleId(), label: label.trim(), field: { entity, key }, match, weight: exclude ? 0 : Math.round(w), exclude });
  }

  return (
    <Modal.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
      <Modal.Content size="max-w-xl">
        <Modal.Header icon={RiFocus3Line}>
          <Modal.Title>{rule ? `Edit ${rule.label}` : "Add an ICP rule"}</Modal.Title>
          <Modal.Description>A rule reads one column of the person or their company.</Modal.Description>
        </Modal.Header>
        <Modal.Body className="space-y-4">
          {error && <Callout tone="error">{error}</Callout>}
          <Field label="Name" htmlFor="icp-rule-name">
            <Input.Root size="small">
              <Input.Wrapper><Input.Input id="icp-rule-name" value={label} maxLength={ICP_LIMITS.labelLength} placeholder="e.g. SaaS company" autoFocus onChange={(e) => setLabel(e.target.value)} /></Input.Wrapper>
            </Input.Root>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Column">
              <Select.Root size="small" value={field} onValueChange={setField}>
                <Select.Trigger aria-label="Column"><Select.Value placeholder="Pick a column" /></Select.Trigger>
                <Select.Content>
                  {fields.map((f) => (
                    <Select.Item key={fieldKey(f)} value={fieldKey(f)}>{ENTITY_LABEL[f.entity]} · {f.name}</Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            </Field>
            <Field label="Match">
              <Select.Root size="small" value={kind} onValueChange={(value) => setKind(value as IcpMatchKind)}>
                <Select.Trigger aria-label="Match"><Select.Value /></Select.Trigger>
                <Select.Content>
                  {(Object.keys(MATCH_LABEL) as IcpMatchKind[]).map((k) => <Select.Item key={k} value={k}>{MATCH_LABEL[k]}</Select.Item>)}
                </Select.Content>
              </Select.Root>
            </Field>
          </div>

          {kind === "any_of" && (
            <Field label="Values" description="One per line. Matches when the column contains any of them, ignoring case.">
              <Textarea.Root simple rows={4} value={values} onChange={(e) => setValues(e.target.value)} placeholder={"software\nsaas\ninformation technology"} />
            </Field>
          )}
          {kind === "range" && (
            <div className="grid grid-cols-2 gap-3">
              <Field label="Minimum" optional>
                <Input.Root size="small"><Input.Wrapper><Input.Input inputMode="decimal" value={min} onChange={(e) => setMin(e.target.value)} placeholder="50" /></Input.Wrapper></Input.Root>
              </Field>
              <Field label="Maximum" optional>
                <Input.Root size="small"><Input.Wrapper><Input.Input inputMode="decimal" value={max} onChange={(e) => setMax(e.target.value)} placeholder="1000" /></Input.Wrapper></Input.Root>
              </Field>
              <p className="col-span-2 text-paragraph-xs text-text-sub-600">Reads numbers like 250, “51-200” (midpoint), “10k” or “$5M”.</p>
            </div>
          )}
          {kind === "seniority" && (
            <Field label="Seniority" description="Read from the column, normally Job Title.">
              <div className="grid grid-cols-2 gap-2">
                {SENIORITY_LEVELS.map((level) => (
                  <label key={level} className="flex items-center gap-2 text-paragraph-sm text-text-strong-950">
                    <Checkbox.Root
                      checked={levels.includes(level)}
                      onCheckedChange={(value) => setLevels((current) => value === true ? [...current, level] : current.filter((l) => l !== level))}
                    />
                    {SENIORITY_LABELS[level]}
                  </label>
                ))}
              </div>
            </Field>
          )}

          <label className="flex items-center gap-2 text-paragraph-sm text-text-strong-950">
            <Checkbox.Root checked={exclude} onCheckedChange={(value) => setExclude(value === true)} />
            Exclude leads that match (competitors, existing vendors, wrong market)
          </label>
          {!exclude && (
            <Field label="Weight" description="How much this rule counts, 1–100. Fit is the weighted share of rules matched.">
              <Input.Root size="small"><Input.Wrapper><Input.Input inputMode="numeric" value={weight} onChange={(e) => setWeight(e.target.value)} /></Input.Wrapper></Input.Root>
            </Field>
          )}
        </Modal.Body>
        <Modal.Footer>
          <Button.Root type="button" variant="neutral" mode="stroke" size="small" onClick={onClose}>Cancel</Button.Root>
          <Button.Root type="button" variant="primary" mode="filled" size="small" onClick={submit}>{rule ? "Done" : "Add rule"}</Button.Root>
        </Modal.Footer>
      </Modal.Content>
    </Modal.Root>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

function NumberField({ label, description, value, onChange }: { label: string; description?: string; value: string; onChange: (value: string) => void }) {
  return (
    <Field label={label} description={description}>
      <Input.Root size="small"><Input.Wrapper><Input.Input inputMode="numeric" value={value} onChange={(e) => onChange(e.target.value)} /></Input.Wrapper></Input.Root>
    </Field>
  );
}

export default function IcpSettings() {
  const [icp, setIcp] = useState<IcpResponse | null>(null);
  const [rules, setRules] = useState<IcpRule[]>([]);
  const [intentShare, setIntentShare] = useState("35");
  const [halfLife, setHalfLife] = useState("21");
  const [tiers, setTiers] = useState({ a: "75", b: "55", c: "35" });
  const [dirty, setDirty] = useState(false);
  const [editor, setEditor] = useState<{ rule: IcpRule | null } | null>(null);
  const [busy, setBusy] = useState<"save" | "recompute" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [top, setTop] = useState<ScoredLeadsResponse | null>(null);

  const fieldName = useMemo(() => {
    const names = new Map((icp?.fields ?? []).map((f) => [fieldKey(f), `${ENTITY_LABEL[f.entity]} · ${f.name}`]));
    return (field: IcpRule["field"]) => names.get(fieldKey(field)) ?? `${ENTITY_LABEL[field.entity]} · ${field.key} (removed column)`;
  }, [icp]);

  const apply = useCallback((response: IcpResponse) => {
    setIcp(response);
    setRules(response.config.rules);
    setIntentShare(String(Math.round(response.config.intentShare * 100)));
    setHalfLife(String(response.config.intentHalfLifeDays));
    setTiers({ a: String(response.config.tiers.a), b: String(response.config.tiers.b), c: String(response.config.tiers.c) });
    setDirty(false);
  }, []);

  const loadTop = useCallback(async () => {
    try {
      setTop(await scoringFetch<ScoredLeadsResponse>("/leads?limit=10"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        apply(await scoringFetch<IcpResponse>("/icp"));
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    })();
    void loadTop();
  }, [apply, loadTop]);

  function change<T>(setter: (value: T) => void) {
    return (value: T) => { setter(value); setDirty(true); setNotice(""); };
  }

  function summaryText(summary: ScoringSummary): string {
    const parts = LEAD_TIERS.filter((t) => summary.byTier[t]).map((t) => `${summary.byTier[t]} ${t === "X" ? "excluded" : `in tier ${t}`}`);
    return `Scored ${summary.scored} ${summary.scored === 1 ? "lead" : "leads"}${parts.length ? `: ${parts.join(", ")}` : ""}.`;
  }

  async function save() {
    setBusy("save");
    setError("");
    setNotice("");
    try {
      const config: IcpConfig = {
        rules,
        intentShare: Number(intentShare) / 100,
        intentHalfLifeDays: Number(halfLife),
        tiers: { a: Number(tiers.a), b: Number(tiers.b), c: Number(tiers.c) },
      };
      const response = await scoringFetch<IcpResponse & { summary: ScoringSummary }>("/icp", { method: "PUT", body: JSON.stringify({ config }) });
      apply(response);
      setNotice(`Saved. ${summaryText(response.summary)}`);
      await loadTop();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function recompute() {
    setBusy("recompute");
    setError("");
    setNotice("");
    try {
      const { summary } = await scoringFetch<{ summary: ScoringSummary }>("/recompute", { method: "POST" });
      setNotice(summaryText(summary));
      await loadTop();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  }

  const scoring = rules.filter((r) => !r.exclude);
  const totalWeight = scoring.reduce((sum, r) => sum + r.weight, 0);

  return (
    <div className="space-y-5">
      {error && <Callout tone="error">{error}</Callout>}
      {notice && <Callout tone="success">{notice}</Callout>}

      <Frame>
        <header className="flex items-center justify-between gap-3 px-4 pb-3 pt-3">
          <div className="min-w-0">
            <h3 className="text-label-sm text-text-strong-950">Rules</h3>
            <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
              Fit is the weighted share of rules a lead matches. An empty column earns half credit.
            </p>
          </div>
          <Button.Root variant="neutral" mode="stroke" size="small" disabled={!icp} onClick={() => setEditor({ rule: null })}>
            <Button.Icon as={RiAddLine} />Add rule
          </Button.Root>
        </header>
        <FramePanel className="p-0 sm:p-0">
          {icp === null ? (
            <p className="px-4 py-6 text-paragraph-sm text-text-sub-600">Loading…</p>
          ) : rules.length ? (
            <ul className="divide-y divide-stroke-soft-200">
              {rules.map((rule) => (
                <li key={rule.id} className="flex items-center gap-3 px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-label-sm text-text-strong-950">{rule.label}</span>
                      {rule.exclude
                        ? <Badge.Root variant="lighter" color="red" size="small">Excludes</Badge.Root>
                        : <Badge.Root variant="lighter" color="gray" size="small" className="tabular-nums">{totalWeight ? Math.round((100 * rule.weight) / totalWeight) : 0}% of fit</Badge.Root>}
                    </div>
                    <p className="mt-0.5 truncate text-paragraph-xs text-text-sub-600">{fieldName(rule.field)} {matchSummary(rule)}</p>
                  </div>
                  <Button.Root variant="neutral" mode="ghost" size="xsmall" aria-label={`Edit ${rule.label}`} onClick={() => setEditor({ rule })}><Button.Icon as={RiPencilLine} /></Button.Root>
                  <Button.Root variant="neutral" mode="ghost" size="xsmall" aria-label={`Remove ${rule.label}`} onClick={() => change(setRules)(rules.filter((r) => r.id !== rule.id))}><Button.Icon as={RiDeleteBinLine} /></Button.Root>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState icon={RiFocus3Line} title="No rules yet" description="Add rules for the industries, company sizes, countries and job titles you sell to. Without rules every lead gets a neutral fit of 50." />
          )}
        </FramePanel>
      </Frame>

      <Frame>
        <header className="px-4 pb-3 pt-3">
          <h3 className="text-label-sm text-text-strong-950">Scoring</h3>
          <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
            Intent comes from what leads did: replies, CRM category, meetings and colleagues replying. It fades with the half-life.
          </p>
        </header>
        <FramePanel className="grid grid-cols-2 gap-4 sm:grid-cols-5">
          <NumberField label="Intent share %" description={`0–${ICP_LIMITS.intentShareMax * 100}`} value={intentShare} onChange={change(setIntentShare)} />
          <NumberField label="Half-life (days)" value={halfLife} onChange={change(setHalfLife)} />
          <NumberField label="Tier A from" value={tiers.a} onChange={change((v: string) => setTiers((t) => ({ ...t, a: v })))} />
          <NumberField label="Tier B from" value={tiers.b} onChange={change((v: string) => setTiers((t) => ({ ...t, b: v })))} />
          <NumberField label="Tier C from" value={tiers.c} onChange={change((v: string) => setTiers((t) => ({ ...t, c: v })))} />
        </FramePanel>
      </Frame>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {dirty && <span className="mr-auto text-paragraph-xs text-text-sub-600">Unsaved changes</span>}
        <Button.Root variant="neutral" mode="stroke" size="small" disabled={busy !== null || dirty} onClick={() => void recompute()}>
          <Button.Icon as={RiRefreshLine} />{busy === "recompute" ? "Scoring…" : "Rescore now"}
        </Button.Root>
        <Button.Root variant="primary" mode="filled" size="small" disabled={busy !== null || !icp} onClick={() => void save()}>
          {busy === "save" ? "Saving and scoring…" : "Save and rescore"}
        </Button.Root>
      </div>

      <Frame>
        <header className="flex items-center justify-between gap-3 px-4 pb-3 pt-3">
          <div className="min-w-0">
            <h3 className="text-label-sm text-text-strong-950">Top leads</h3>
            <p className="mt-0.5 text-paragraph-xs text-text-sub-600">
              {top?.computedAt ? `Scored ${new Date(top.computedAt).toLocaleString()}. ` : "Not scored yet. "}
              {top ? LEAD_TIERS.filter((t) => top.byTier[t]).map((t) => `${t === "X" ? "Excluded" : t}: ${top.byTier[t]}`).join(" · ") : ""}
            </p>
          </div>
          <Link href="/leads" className="text-label-xs text-text-sub-600 hover:text-text-strong-950">Open People →</Link>
        </header>
        <FramePanel className="p-0 sm:p-0">
          {top?.leads.length ? (
            <ul className="divide-y divide-stroke-soft-200">
              {top.leads.map((lead) => (
                <li key={lead.personId} className="flex items-start gap-3 px-4 py-3">
                  <ScoreBadge tier={lead.tier} score={lead.score} size="small" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-label-sm text-text-strong-950">
                      {lead.name || lead.email || "Unnamed person"}
                      <span className="text-paragraph-sm text-text-sub-600">{[lead.title, lead.companyName || lead.companyDomain].filter(Boolean).length ? ` · ${[lead.title, lead.companyName || lead.companyDomain].filter(Boolean).join(" at ")}` : ""}</span>
                    </p>
                    <p className="mt-0.5 text-paragraph-xs text-text-sub-600 tabular-nums">Fit {lead.fit} · Intent {lead.intent}</p>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {lead.reasons.slice(0, 6).map((reason, index) => (
                        <span
                          key={index}
                          title={reason.detail}
                          className={cn(
                            "rounded px-1.5 py-0.5 text-paragraph-xs",
                            reason.kind === "fit" && "bg-success-lighter text-success-dark",
                            reason.kind === "intent" && (reason.points < 0 ? "bg-error-lighter text-error-dark" : "bg-information-lighter text-information-dark"),
                            reason.kind === "fit_miss" && "bg-bg-weak-50 text-text-soft-400 line-through",
                            reason.kind === "fit_unknown" && "bg-bg-weak-50 text-text-sub-600",
                            reason.kind === "exclusion" && "bg-error-lighter text-error-dark",
                          )}
                        >
                          {reason.kind === "exclusion" ? `Excluded: ${reason.label}` : reason.label}
                          {reason.points ? ` ${reason.points > 0 ? "+" : ""}${reason.points}` : ""}
                        </span>
                      ))}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-4 py-6 text-paragraph-sm text-text-sub-600">
              {top ? "No scored leads yet. Leads are scored when you import them, and new or changed leads within 5 minutes." : "Loading…"}
            </p>
          )}
        </FramePanel>
      </Frame>
      <p className="text-paragraph-xs text-text-soft-400">{LEAD_TIERS.map((t) => TIER_LABEL[t]).join(" · ")}</p>

      {editor && icp && (
        <RuleModal
          rule={editor.rule}
          fields={icp.fields}
          onClose={() => setEditor(null)}
          onSave={(rule) => {
            change(setRules)(editor.rule ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule]);
            setEditor(null);
          }}
        />
      )}
    </div>
  );
}
