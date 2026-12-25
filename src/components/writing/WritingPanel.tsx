"use client";

import { useEffect, useRef, useState } from "react";
import { RiCheckLine, RiFileCopyLine, RiLoader4Line } from "@remixicon/react";
import { fieldClass, primaryButtonClass, secondaryButtonClass, Select, SelectOption } from "@/components/crm/CrmLayout";
import { crmFetch, errorMessage } from "@/components/crm/crm-utils";
import { Callout } from "@/components/settings/SettingsKit";
import { compareTexts, type DiffPart } from "@/lib/writing/compare";
import { isEmptyWritingProfile, WRITING_MODES, writingModeLabel, type WritingChannel, type WritingProfile } from "@/lib/writing/style";
import { changedFigures, MAX_REWRITE_BRIEF, REWRITE_OPTION_COUNT, REWRITE_TOOLS, type RewriteResponse, type RewriteTool, type RewriteVersion } from "@/lib/writing/tools";
import { cn } from "@/utils/cn";

const NO_MODE = "usual";

type Result = { tool: RewriteTool; source: string; versions: RewriteVersion[] };

/** The mode picker: the seven modes, or the person's (or lead owner's) usual style. */
export function WritingModeSelect({ value, onChange, usualLabel = "Usual style", className }: {
  value: string;
  onChange: (mode: string) => void;
  usualLabel?: string;
  className?: string;
}) {
  return (
    <Select label="Writing mode" value={value || NO_MODE} onChange={(next) => onChange(next === NO_MODE ? "" : next)} className={className}>
      <SelectOption value={NO_MODE}>{usualLabel}</SelectOption>
      {WRITING_MODES.map((mode) => <SelectOption key={mode.key} value={mode.key}>{mode.label}</SelectOption>)}
    </Select>
  );
}

/** One side of the comparison: its own words, with those the other side lacks marked. */
function ComparedText({ parts, side }: { parts: DiffPart[]; side: "before" | "after" }) {
  const marked = side === "before" ? "removed" : "added";
  return (
    <p className="whitespace-pre-wrap wrap-break-word text-paragraph-sm leading-6 text-text-strong-950">
      {parts.filter((part) => part.kind === "same" || part.kind === marked).map((part, index) => (
        part.kind === "same" || !part.text.trim()
          ? <span key={index}>{part.text}</span>
          : side === "before"
            ? <del key={index} className="rounded bg-error-lighter text-error-dark decoration-error-light">{part.text}</del>
            : <ins key={index} className="rounded bg-success-lighter text-success-dark no-underline">{part.text}</ins>
      ))}
    </p>
  );
}

/**
 * The rewrite tools with their results side by side with the current text.
 * Nothing changes until the person picks a version; `onUse` then puts it in
 * the editor it came from. Shown in a dialog by WritingTools and as a page by
 * the Writing Studio.
 */
export function WritingPanel({ text, subject = null, channel, recordId = null, tools, note, onUse }: {
  text: string;
  /** Only where the subject may be rewritten too; leave out for a reply, whose subject keeps the thread together. */
  subject?: string | null;
  channel: WritingChannel;
  recordId?: string | null;
  tools: readonly RewriteTool[];
  /** Something to know before using a version, e.g. that formatting is lost. */
  note?: string;
  onUse: (version: RewriteVersion) => void;
}) {
  const [mode, setMode] = useState("");
  const [several, setSeveral] = useState(false);
  const [brief, setBrief] = useState("");
  const [running, setRunning] = useState<RewriteTool | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [selected, setSelected] = useState(0);
  const [copied, setCopied] = useState(false);
  const [profile, setProfile] = useState<WritingProfile | null | undefined>(undefined);
  const generation = useRef(0);

  useEffect(() => {
    let live = true;
    crmFetch<{ profile: WritingProfile }>("/writing/profile")
      .then((data) => { if (live) setProfile(isEmptyWritingProfile(data.profile) ? null : data.profile); })
      .catch(() => undefined);
    return () => { live = false; generation.current += 1; };
  }, []);

  const run = async (tool: RewriteTool) => {
    const mine = ++generation.current;
    setRunning(tool);
    setError(null);
    setCopied(false);
    try {
      const { versions } = await crmFetch<RewriteResponse>("/writing/rewrite", {
        method: "POST",
        body: JSON.stringify({ tool, text, subject, channel, recordId, brief: brief.trim() || null, mode: mode || null, options: several ? REWRITE_OPTION_COUNT : 1 }),
      });
      if (mine !== generation.current) return;
      setResult({ tool, source: text, versions });
      setSelected(0);
    } catch (caught) {
      if (mine === generation.current) setError(errorMessage(caught));
    } finally {
      if (mine === generation.current) setRunning(null);
    }
  };

  const version = result?.versions[selected];
  const parts = result && version ? compareTexts(result.source, version.text) : [];
  const figures = result && version ? changedFigures(result.source, version.text) : null;
  const usual = profile?.defaultMode ? `My usual style (${writingModeLabel(profile.defaultMode)})` : profile ? "My usual style" : "No particular mode";

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-[14rem_minmax(0,1fr)]">
        <WritingModeSelect value={mode} onChange={setMode} usualLabel={usual} />
        <label className="block">
          <span className="mb-1.5 block text-label-xs text-text-sub-600">Anything specific? (optional)</span>
          <input className={cn(fieldClass, "h-9 py-0")} value={brief} maxLength={MAX_REWRITE_BRIEF} onChange={(event) => setBrief(event.target.value)} placeholder="e.g. mention we can visit their Mumbai office" />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {REWRITE_TOOLS.filter((tool) => tools.includes(tool.key)).map((tool) => (
          <button key={tool.key} type="button" title={tool.hint} disabled={Boolean(running) || !text.trim()} aria-busy={running === tool.key || undefined} className={secondaryButtonClass} onClick={() => void run(tool.key)}>
            {running === tool.key && <RiLoader4Line className="size-4 animate-spin" aria-hidden="true" />}{tool.label}
          </button>
        ))}
        <label className="flex items-center gap-2 text-paragraph-sm text-text-sub-600">
          <input type="checkbox" className="size-4 accent-primary-base" checked={several} onChange={(event) => setSeveral(event.target.checked)} />
          Give me {REWRITE_OPTION_COUNT} options
        </label>
      </div>
      <p className="text-paragraph-xs text-text-soft-400">
        {profile === null ? "You have no writing style saved yet: add one in Settings → Writing style. " : ""}
        Fix grammar keeps your wording, so mode and style do not apply to it.
      </p>

      {error && <Callout tone="error">{error}</Callout>}
      <div aria-live="polite" className="sr-only">{running ? "Writing" : result ? `${result.versions.length} version${result.versions.length === 1 ? "" : "s"} ready` : ""}</div>

      {result && version && (
        <div className={cn("space-y-3", running && "opacity-60")}>
          {result.versions.length > 1 && (
            <div role="group" aria-label="Versions" className="flex flex-wrap gap-1.5">
              {result.versions.map((item, index) => (
                <button key={index} type="button" aria-pressed={index === selected} onClick={() => { setSelected(index); setCopied(false); }} className={cn("rounded-full px-3 py-1.5 text-label-xs ring-1 ring-inset transition", index === selected ? "bg-primary-alpha-10 text-primary-base ring-primary-base" : "bg-bg-white-0 text-text-sub-600 ring-stroke-soft-200 hover:bg-bg-weak-50")}>
                  {index + 1}. {item.label}
                </button>
              ))}
            </div>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            <section aria-label="Your text" className="min-w-0 rounded-xl bg-bg-weak-50 p-3.5 ring-1 ring-inset ring-stroke-soft-200">
              <h3 className="mb-2 text-label-xs text-text-sub-600">Your text</h3>
              {subject && version.subject && <p className="mb-2 text-label-sm text-text-strong-950">{subject}</p>}
              <ComparedText parts={parts} side="before" />
            </section>
            <section aria-label="New version" className="min-w-0 rounded-xl bg-bg-white-0 p-3.5 ring-1 ring-inset ring-stroke-soft-200">
              <h3 className="mb-2 text-label-xs text-text-sub-600">New version: {version.label}</h3>
              {version.subject && <p className="mb-2 text-label-sm text-text-strong-950">{version.subject}</p>}
              <ComparedText parts={parts} side="after" />
            </section>
          </div>
          {figures && (figures.added.length > 0 || figures.removed.length > 0) && (
            <Callout tone="warning" title="Check the numbers">
              {[figures.removed.length > 0 && `Missing from the new version: ${figures.removed.join(", ")}.`, figures.added.length > 0 && `New in it: ${figures.added.join(", ")}.`].filter(Boolean).join(" ")}
            </Callout>
          )}
          {note && <p className="text-paragraph-xs text-text-sub-600">{note}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={Boolean(running)} className={primaryButtonClass} onClick={() => onUse(version)}><RiCheckLine className="size-4" aria-hidden="true" />Use this version</button>
            <button type="button" className={secondaryButtonClass} onClick={() => { void navigator.clipboard?.writeText(version.text).then(() => setCopied(true)); }}>
              <RiFileCopyLine className="size-4" aria-hidden="true" />{copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
