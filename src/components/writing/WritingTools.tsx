"use client";

import { useState } from "react";
import { RiArrowGoBackLine, RiQuillPenLine } from "@remixicon/react";
import * as Modal from "@/components/alignui/modal";
import { subtleButtonClass } from "@/components/crm/CrmLayout";
import type { WritingChannel } from "@/lib/writing/style";
import { cn } from "@/utils/cn";
import { TemplatePicker } from "./TemplatePicker";
import { WritingPanel } from "./WritingPanel";

const EDITOR_TOOLS = ["rewrite", "shorten", "expand", "grammar"] as const;

/**
 * "Templates" and "Writing tools" beside a message editor, with Undo after
 * either put a text in. It only ever changes the text in the editor: saving, sending and
 * approval stay with the editor's own buttons.
 */
export function WritingTools({ text, onApply, channel, recordId = null, note, linksFilledIn = true, disabled, className }: {
  text: string;
  onApply: (text: string) => void;
  channel: WritingChannel;
  recordId?: string | null;
  note?: string;
  /** False where a message can go out as typed, without the CRM's send filling in {{booking_link}}. */
  linksFilledIn?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [change, setChange] = useState<{ before: string; after: string } | null>(null);
  const canUndo = change !== null && text.trim() === change.after.trim();
  return (
    // The dialog is portaled, but React still bubbles its events up this tree:
    // a click would open the row's record, and Escape would close the inline
    // editor with the person's text in it. (Not a check on `open`: the dialog
    // has already closed itself by the time the key gets here.)
    <div className="contents" onClick={(event) => event.stopPropagation()} onKeyDown={(event) => { if (!event.currentTarget.contains(event.target as Node)) event.stopPropagation(); }}>
      <TemplatePicker
        channel={channel}
        recordId={recordId}
        linksFilledIn={linksFilledIn}
        replaces={Boolean(text.trim())}
        disabled={disabled}
        className={className}
        onInsert={(next) => {
          setChange({ before: text, after: next });
          onApply(next);
        }}
      />
      <button type="button" disabled={disabled || !text.trim()} className={cn(subtleButtonClass, "whitespace-nowrap", className)} onClick={() => setOpen(true)}>
        <RiQuillPenLine className="size-4" aria-hidden="true" />Writing tools
      </button>
      {canUndo && (
        <button type="button" disabled={disabled} className={cn(subtleButtonClass, "whitespace-nowrap", className)} onClick={() => { onApply(change.before); setChange(null); }}>
          <RiArrowGoBackLine className="size-4" aria-hidden="true" />Undo
        </button>
      )}
      <Modal.Root open={open} onOpenChange={setOpen}>
        <Modal.Content size="max-w-4xl">
          <Modal.Header icon={RiQuillPenLine}>
            <Modal.Title>Writing tools</Modal.Title>
            <Modal.Description>Compare a new version with your text before using it. Nothing is saved or sent from here.</Modal.Description>
          </Modal.Header>
          <Modal.Body>
            <WritingPanel
              text={text}
              channel={channel}
              recordId={recordId}
              tools={EDITOR_TOOLS}
              note={note}
              onUse={(version) => {
                setChange({ before: text, after: version.text });
                onApply(version.text);
                setOpen(false);
              }}
            />
          </Modal.Body>
        </Modal.Content>
      </Modal.Root>
    </div>
  );
}
