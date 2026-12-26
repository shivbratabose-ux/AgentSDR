"use client";

import { useEffect, useRef, useState } from "react";
import { RiDeleteBinLine, RiFileList3Line, RiPencilLine, RiSaveLine } from "@remixicon/react";
import * as Modal from "@/components/alignui/modal";
import { CrmCard, fieldClass, primaryButtonClass, secondaryButtonClass, Select, SelectOption, subtleButtonClass } from "@/components/crm/CrmLayout";
import { crmFetch, errorMessage } from "@/components/crm/crm-utils";
import { useDialogs } from "@/components/DialogProvider";
import { Callout } from "@/components/settings/SettingsKit";
import type { WritingChannel } from "@/lib/writing/style";
import { MAX_TEMPLATE_BODY, MAX_TEMPLATE_NAME, MAX_TEMPLATE_SUBJECT, TEMPLATE_FIELDS, TEMPLATE_LINKS, type TemplateInput, type WritingTemplate, type WritingTemplatesResponse } from "@/lib/writing/templates";
import { cn } from "@/utils/cn";

const ANY = "any";
const CHANNEL_LABELS: Record<WritingChannel, string> = { email: "Email", linkedin: "LinkedIn", whatsapp: "WhatsApp" };
type Editing = { id: string | null; canUnshare: boolean; input: TemplateInput };

/** The Studio's saved messages: use, change, share and delete them, and save the text being written as a new one. */
export function TemplateLibrary({ current, onUse }: {
  /** What is in the Studio now, offered as a new template. */
  current: { channel: WritingChannel; subject: string; text: string };
  onUse: (template: WritingTemplate) => void;
}) {
  const dialogs = useDialogs();
  const [templates, setTemplates] = useState<WritingTemplate[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);

  useEffect(() => {
    let live = true;
    crmFetch<WritingTemplatesResponse>("/writing/templates")
      .then((data) => { if (live) setTemplates(data.templates); })
      .catch((caught) => { if (live) setError(errorMessage(caught)); });
    return () => { live = false; };
  }, []);

  const saved = (template: WritingTemplate) => {
    setTemplates((list) => [...(list ?? []).filter((item) => item.id !== template.id), template].sort((a, b) => a.name.localeCompare(b.name)));
    setEditing(null);
    setError(null);
    setNotice(`“${template.name}” saved.`);
  };
  const remove = async (template: WritingTemplate) => {
    const ok = await dialogs.confirm({
      title: `Delete “${template.name}”?`,
      description: template.shared ? "Everyone in your organization loses this template. Messages already written from it stay as they are." : "Messages already written from it stay as they are.",
      confirmLabel: "Delete",
      variant: "error",
    });
    if (!ok) return;
    try {
      await crmFetch(`/writing/templates/${template.id}`, { method: "DELETE" });
      setTemplates((list) => (list ?? []).filter((item) => item.id !== template.id));
      setError(null);
      setNotice(`“${template.name}” deleted.`);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  return (
    <CrmCard className="mt-6 space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-60">
          <h2 className="text-label-md text-text-strong-950">Templates</h2>
          <p className="mt-0.5 text-paragraph-xs text-text-sub-600">Messages you use again. Pick one from Templates beside any message box, with the lead&apos;s name filled in.</p>
        </div>
        <button type="button" disabled={!current.text.trim()} title={current.text.trim() ? undefined : "Write a message above first"} className={secondaryButtonClass} onClick={() => setEditing({ id: null, canUnshare: true, input: { name: "", channel: current.channel, subject: current.channel === "email" ? current.subject.trim() || null : null, body: current.text.trim(), shared: false } })}>
          <RiSaveLine className="size-4" aria-hidden="true" />Save as template
        </button>
      </div>
      {error && <Callout tone="error">{error}</Callout>}
      <div aria-live="polite">{notice && !error && <p className="text-paragraph-xs text-text-sub-600">{notice}</p>}</div>
      {!templates && !error && <p className="text-paragraph-sm text-text-sub-600">Loading…</p>}
      {templates?.length === 0 && <p className="text-paragraph-sm text-text-sub-600">No templates yet. Write a message above, then choose Save as template.</p>}
      {Boolean(templates?.length) && (
        <ul className="divide-y divide-stroke-soft-200">
          {templates!.map((template) => (
            <li key={template.id} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 flex-1 basis-60">
                <p className="truncate text-label-sm text-text-strong-950">{template.name}</p>
                <p className="line-clamp-1 text-paragraph-xs text-text-sub-600">
                  {template.channel ? CHANNEL_LABELS[template.channel] : "Any channel"} · {template.shared ? (template.mine ? "Shared by you" : "Shared") : "Only you"} · {template.body}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button type="button" className={secondaryButtonClass} aria-label={`Use ${template.name}`} onClick={() => onUse(template)}>Use</button>
                {template.canEdit && <>
                  <button type="button" className={subtleButtonClass} aria-label={`Edit ${template.name}`} onClick={() => setEditing({ id: template.id, canUnshare: template.mine, input: { name: template.name, channel: template.channel, subject: template.subject, body: template.body, shared: template.shared } })}><RiPencilLine className="size-4" aria-hidden="true" /></button>
                  <button type="button" className={subtleButtonClass} aria-label={`Delete ${template.name}`} onClick={() => void remove(template)}><RiDeleteBinLine className="size-4" aria-hidden="true" /></button>
                </>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Modal.Root open={editing !== null} onOpenChange={(open) => { if (!open) setEditing(null); }}>
        <Modal.Content size="max-w-2xl">
          <Modal.Header icon={RiFileList3Line}>
            <Modal.Title>{editing?.id ? "Edit template" : "Save as template"}</Modal.Title>
            <Modal.Description>Replace the customer&apos;s name and company with the fields below, so they are filled in for each lead.</Modal.Description>
          </Modal.Header>
          <Modal.Body>{editing && <TemplateForm key={editing.id ?? "new"} editing={editing} onSaved={saved} onCancel={() => setEditing(null)} />}</Modal.Body>
        </Modal.Content>
      </Modal.Root>
    </CrmCard>
  );
}

function TemplateForm({ editing, onSaved, onCancel }: { editing: Editing; onSaved: (template: WritingTemplate) => void; onCancel: () => void }) {
  const [input, setInput] = useState(editing.input);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const change = (patch: Partial<TemplateInput>) => { setInput({ ...input, ...patch }); setError(null); };

  const insert = (key: string) => {
    const box = bodyRef.current;
    const token = `{{${key}}}`;
    const start = box?.selectionStart ?? input.body.length;
    const end = box?.selectionEnd ?? start;
    change({ body: input.body.slice(0, start) + token + input.body.slice(end) });
    requestAnimationFrame(() => { box?.focus(); box?.setSelectionRange(start + token.length, start + token.length); });
  };
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const { template } = await crmFetch<{ template: WritingTemplate }>(`/writing/templates${editing.id ? `/${editing.id}` : ""}`, { method: editing.id ? "PUT" : "POST", body: JSON.stringify(input) });
      onSaved(template);
    } catch (caught) {
      setError(errorMessage(caught));
      setSaving(false);
    }
  };

  return (
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <label className="block">
          <span className="mb-1.5 block text-label-xs text-text-sub-600">Name</span>
          <input autoFocus className={cn(fieldClass, "h-9 py-0")} value={input.name} maxLength={MAX_TEMPLATE_NAME} placeholder="e.g. First reply to a forwarder" onChange={(event) => change({ name: event.target.value })} />
        </label>
        <Select label="Channel" value={input.channel ?? ANY} onChange={(value) => change({ channel: value === ANY ? null : value as WritingChannel })}>
          <SelectOption value={ANY}>Any channel</SelectOption>
          {Object.entries(CHANNEL_LABELS).map(([key, label]) => <SelectOption key={key} value={key}>{label}</SelectOption>)}
        </Select>
      </div>
      {(input.channel === null || input.channel === "email") && (
        <label className="block">
          <span className="mb-1.5 block text-label-xs text-text-sub-600">Subject (optional, used in the Writing Studio; a reply keeps its own)</span>
          <input className={cn(fieldClass, "h-9 py-0")} value={input.subject ?? ""} maxLength={MAX_TEMPLATE_SUBJECT} onChange={(event) => change({ subject: event.target.value || null })} />
        </label>
      )}
      <div>
        <label htmlFor="template-body" className="mb-1.5 block text-label-xs text-text-sub-600">Message</label>
        <textarea id="template-body" ref={bodyRef} className={cn(fieldClass, "min-h-44 resize-y leading-6")} value={input.body} maxLength={MAX_TEMPLATE_BODY} onChange={(event) => change({ body: event.target.value })} />
        <div role="group" aria-label="Insert a field" className="mt-2 flex flex-wrap gap-1.5">
          {[...TEMPLATE_FIELDS, ...TEMPLATE_LINKS].map((field) => (
            <button key={field.key} type="button" className="rounded-full bg-bg-white-0 px-2.5 py-1 text-label-xs text-text-sub-600 ring-1 ring-inset ring-stroke-soft-200 hover:bg-bg-weak-50" onClick={() => insert(field.key)}>+ {field.label}</button>
          ))}
        </div>
      </div>
      <label className="flex items-start gap-2 text-paragraph-sm text-text-sub-600">
        <input type="checkbox" className="mt-0.5 size-4 accent-primary-base" checked={input.shared} disabled={!editing.canUnshare} onChange={(event) => change({ shared: event.target.checked })} />
        Share with everyone in the organization. They can use it; only you, an owner or an admin can change it.
      </label>
      {error && <Callout tone="error">{error}</Callout>}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={saving || !input.name.trim() || !input.body.trim()} className={primaryButtonClass}>{saving ? "Saving…" : "Save template"}</button>
        <button type="button" className={secondaryButtonClass} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
