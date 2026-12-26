"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { RiFileList3Line } from "@remixicon/react";
import * as Modal from "@/components/alignui/modal";
import { fieldClass, primaryButtonClass, secondaryButtonClass, subtleButtonClass } from "@/components/crm/CrmLayout";
import { crmFetch, errorMessage } from "@/components/crm/crm-utils";
import { Callout } from "@/components/settings/SettingsKit";
import type { WritingChannel } from "@/lib/writing/style";
import { fillTemplate, TEMPLATE_FIELDS, templateFieldsIn, templateHasLink, type TemplateValues, type WritingTemplate, type WritingTemplatesResponse } from "@/lib/writing/templates";
import { cn } from "@/utils/cn";

/**
 * "Templates" beside a message editor: pick a saved message, see it with the
 * lead's name and company filled in, and put it in the editor. What we do not
 * know has to be typed first, so no "{{first_name}}" lands in a message.
 */
export function TemplatePicker({ channel, recordId, linksFilledIn, replaces, onInsert, disabled, className }: {
  channel: WritingChannel;
  recordId: string | null;
  /** False where a message is sent as typed, so {{booking_link}} would not become a link. */
  linksFilledIn: boolean;
  /** The editor already has text, which the template replaces. */
  replaces: boolean;
  onInsert: (text: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" disabled={disabled} className={cn(subtleButtonClass, "whitespace-nowrap", className)} onClick={() => setOpen(true)}>
        <RiFileList3Line className="size-4" aria-hidden="true" />Templates
      </button>
      <Modal.Root open={open} onOpenChange={setOpen}>
        <Modal.Content size="max-w-3xl">
          <Modal.Header icon={RiFileList3Line}>
            <Modal.Title>Templates</Modal.Title>
            <Modal.Description>Pick a saved message to start from. You can change it before anything is sent.</Modal.Description>
          </Modal.Header>
          <Modal.Body>
            {open && <Picker channel={channel} recordId={recordId} linksFilledIn={linksFilledIn} replaces={replaces} onInsert={(text) => { onInsert(text); setOpen(false); }} />}
          </Modal.Body>
        </Modal.Content>
      </Modal.Root>
    </>
  );
}

function Picker({ channel, recordId, linksFilledIn, replaces, onInsert }: {
  channel: WritingChannel;
  recordId: string | null;
  linksFilledIn: boolean;
  replaces: boolean;
  onInsert: (text: string) => void;
}) {
  const [data, setData] = useState<WritingTemplatesResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [typed, setTyped] = useState<TemplateValues>({});

  useEffect(() => {
    let live = true;
    crmFetch<WritingTemplatesResponse>(`/writing/templates${recordId ? `?recordId=${encodeURIComponent(recordId)}` : ""}`)
      .then((response) => { if (live) setData(response); })
      .catch((caught) => { if (live) setError(errorMessage(caught)); });
    return () => { live = false; };
  }, [recordId]);

  if (error) return <Callout tone="error" title="Your templates could not be loaded">{error}</Callout>;
  if (!data) return <p className="text-paragraph-sm text-text-sub-600">Loading…</p>;
  const templates = data.templates.filter((template) => template.channel === null || template.channel === channel);
  if (!templates.length) {
    return <p className="text-paragraph-sm text-text-sub-600">No templates for this channel yet. Write one in the <Link href="/crm/writing" className="text-primary-base hover:underline">Writing Studio</Link> and choose Save as template.</p>;
  }

  const selected: WritingTemplate | undefined = templates.find((template) => template.id === selectedId) ?? templates[0];
  const unknown = templateFieldsIn(selected!.body).filter((field) => !data.values[field]?.trim());
  const text = fillTemplate(selected!.body, { ...data.values, ...Object.fromEntries(unknown.map((field) => [field, typed[field] ?? null])) });
  const linkProblem = !linksFilledIn && templateHasLink(selected!.body);
  const ready = templateFieldsIn(text).length === 0 && !linkProblem;

  return (
    <div className="grid gap-4 md:grid-cols-[14rem_minmax(0,1fr)]">
      <div role="group" aria-label="Templates" className="flex max-h-72 flex-col gap-1 overflow-y-auto">
        {templates.map((template) => (
          <button key={template.id} type="button" aria-pressed={template === selected} onClick={() => setSelectedId(template.id)} className={cn("rounded-lg px-3 py-2 text-left ring-1 ring-inset transition", template === selected ? "bg-primary-alpha-10 ring-primary-base" : "ring-transparent hover:bg-bg-weak-50")}>
            <span className="block truncate text-label-sm text-text-strong-950">{template.name}</span>
            <span className="block text-paragraph-xs text-text-sub-600">{template.shared ? (template.mine ? "Yours, shared" : "Shared") : "Yours"}</span>
          </button>
        ))}
      </div>
      <div className="min-w-0 space-y-3">
        {unknown.map((field) => {
          const label = TEMPLATE_FIELDS.find((item) => item.key === field)!.label;
          return (
            <label key={field} className="block">
              <span className="mb-1.5 block text-label-xs text-text-sub-600">{label} (not known for this lead)</span>
              <input className={cn(fieldClass, "h-9 py-0")} value={typed[field] ?? ""} maxLength={200} onChange={(event) => setTyped({ ...typed, [field]: event.target.value })} />
            </label>
          );
        })}
        <section aria-label="Message" className="max-h-72 overflow-y-auto rounded-xl bg-bg-weak-50 p-3.5 ring-1 ring-inset ring-stroke-soft-200">
          <p className="whitespace-pre-wrap wrap-break-word text-paragraph-sm leading-6 text-text-strong-950">{text}</p>
        </section>
        {linkProblem && <Callout tone="warning">Messages here are sent exactly as typed, so the link in this template would not be filled in. Use it from the lead&apos;s page instead.</Callout>}
        {replaces && !linkProblem && <p className="text-paragraph-xs text-text-sub-600">This replaces the text in your message box. Undo brings it back.</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" disabled={!ready} className={primaryButtonClass} onClick={() => onInsert(text)}>Use this template</button>
          <Link href="/crm/writing" className={secondaryButtonClass}>Manage templates</Link>
        </div>
      </div>
    </div>
  );
}
