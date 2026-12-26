"use client";

import Link from "next/link";
import { useState } from "react";
import { RiArrowGoBackLine } from "@remixicon/react";
import { CrmCard, fieldClass, Select, SelectOption, secondaryButtonClass, subtleButtonClass } from "@/components/crm/CrmLayout";
import { PageHeader } from "@/components/page/PageHeader";
import type { WritingChannel } from "@/lib/writing/style";
import { cn } from "@/utils/cn";
import { TemplateLibrary } from "./TemplateLibrary";
import { WritingPanel } from "./WritingPanel";

const STUDIO_TOOLS = ["draft", "rewrite", "shorten", "expand", "grammar"] as const;
type Content = { subject: string; text: string };

/** Write, rewrite and compare a message that belongs to no lead yet. Nothing typed here is stored unless it is saved as a template. */
export function WritingStudio() {
  const [channel, setChannel] = useState<WritingChannel>("email");
  const [content, setContent] = useState<Content>({ subject: "", text: "" });
  const [previous, setPrevious] = useState<Content | null>(null);
  return (
    <>
      <PageHeader
        title="Writing Studio"
        description="Turn notes into a message, or rewrite one and compare the versions. Nothing is sent from here: copy the text, or save it as a template to use again."
        actions={<Link href="/settings/writing" className={secondaryButtonClass}>My writing style</Link>}
      />
      <CrmCard className="mt-6 space-y-4 p-4 sm:p-5">
        <div className="grid gap-3 sm:grid-cols-[14rem_minmax(0,1fr)]">
          <Select label="Channel" value={channel} onChange={(value) => setChannel(value as WritingChannel)}>
            <SelectOption value="email">Email</SelectOption>
            <SelectOption value="linkedin">LinkedIn</SelectOption>
            <SelectOption value="whatsapp">WhatsApp</SelectOption>
          </Select>
          {channel === "email" && (
            <label className="block">
              <span className="mb-1.5 block text-label-xs text-text-sub-600">Subject (optional)</span>
              <input className={cn(fieldClass, "h-9 py-0")} value={content.subject} maxLength={998} onChange={(event) => setContent({ ...content, subject: event.target.value })} />
            </label>
          )}
        </div>
        <label className="block">
          <span className="mb-1.5 block text-label-xs text-text-sub-600">Your message or notes</span>
          <textarea className={cn(fieldClass, "min-h-44 resize-y leading-6")} value={content.text} maxLength={20_000} onChange={(event) => setContent({ ...content, text: event.target.value })} placeholder="Paste a message to improve, or write rough notes and choose Write from notes." />
        </label>
        {previous && (
          <button type="button" className={subtleButtonClass} onClick={() => { setContent(previous); setPrevious(null); }}>
            <RiArrowGoBackLine className="size-4" aria-hidden="true" />Back to my previous text
          </button>
        )}
        <WritingPanel
          text={content.text}
          subject={channel === "email" ? content.subject.trim() || null : null}
          channel={channel}
          tools={STUDIO_TOOLS}
          onUse={(version) => {
            setPrevious(content);
            setContent({ subject: version.subject ?? content.subject, text: version.text });
          }}
        />
      </CrmCard>
      <TemplateLibrary
        current={{ channel, ...content }}
        onUse={(template) => {
          if (template.channel) setChannel(template.channel);
          if (content.text.trim()) setPrevious(content);
          setContent({ subject: template.subject ?? "", text: template.body });
          window.scrollTo({ top: 0, behavior: "smooth" });
        }}
      />
    </>
  );
}
