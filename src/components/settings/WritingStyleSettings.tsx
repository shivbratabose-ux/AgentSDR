"use client";

import { useEffect, useState } from "react";
import { RiAddLine, RiDeleteBinLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { Frame, FrameHeader, FramePanel } from "@/components/analytics/kit/Frame";
import { fieldClass, Select, SelectOption } from "@/components/crm/CrmLayout";
import { crmFetch, errorMessage } from "@/components/crm/crm-utils";
import LearnedMessages from "@/components/settings/LearnedMessages";
import { Callout, Field } from "@/components/settings/SettingsKit";
import {
  EMPTY_WRITING_PROFILE, MAX_WRITING_EXAMPLE_LENGTH, MAX_WRITING_EXAMPLES, WRITING_FORMALITIES, WRITING_LENGTHS, WRITING_MODES, WRITING_TEXT_LIMITS,
  type WritingProfile,
} from "@/lib/writing/style";
import { cn } from "@/utils/cn";

const NONE = "none";
const TEXT_FIELDS: { field: keyof typeof WRITING_TEXT_LIMITS; label: string; description: string; placeholder: string; rows: number }[] = [
  { field: "tone", label: "Tone", description: "How you want to come across.", placeholder: "Warm and direct. Confident, never pushy.", rows: 2 },
  { field: "sentenceStructure", label: "Sentences", description: "How you build them.", placeholder: "Short sentences. One idea each. Questions at the end.", rows: 2 },
  { field: "vocabulary", label: "Words", description: "Words you use, and words you avoid.", placeholder: "Say “shipment”, not “consignment”. Avoid “synergy” and “touch base”.", rows: 3 },
  { field: "greeting", label: "Greeting", description: "Email and LinkedIn only.", placeholder: "Hi [first name],", rows: 1 },
  { field: "signOff", label: "Closing phrase", description: "Without your name: it is added from the account the message goes out from.", placeholder: "Best regards,", rows: 1 },
];

/** The signed-in person's own writing profile. Loaded and saved whole. */
export default function WritingStyleSettings() {
  const [profile, setProfile] = useState<WritingProfile | null>(null);
  const [saved, setSaved] = useState("");
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  useEffect(() => {
    crmFetch<{ profile: WritingProfile }>("/writing/profile")
      .then((data) => { setProfile(data.profile); setSaved(JSON.stringify(data.profile)); })
      .catch((error) => setLoadError(errorMessage(error)));
  }, []);

  if (loadError) return <Callout tone="error" title="Your writing style could not be loaded">{loadError}</Callout>;
  if (!profile) return <p className="text-paragraph-sm text-text-sub-600">Loading…</p>;

  const change = (patch: Partial<WritingProfile>) => { setProfile({ ...profile, ...patch }); setNotice(null); };
  const dirty = JSON.stringify(profile) !== saved;
  const save = async (next: WritingProfile) => {
    setSaving(true);
    setNotice(null);
    try {
      const data = await crmFetch<{ profile: WritingProfile }>("/writing/profile", { method: "PUT", body: JSON.stringify(next) });
      setProfile(data.profile);
      setSaved(JSON.stringify(data.profile));
      setNotice({ tone: "success", text: "Saved. New drafts and rewrites use it." });
    } catch (error) {
      setNotice({ tone: "error", text: errorMessage(error) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <Callout title="Where it is used">
        AI drafts follow the style of the lead&apos;s owner. When nobody owns the lead, a rewrite you ask for follows yours. The writing tools always follow yours. Your organization&apos;s AI instructions come first where the two differ.
      </Callout>

      <Frame>
        <FrameHeader title="Style" description="Leave anything blank to let the AI decide." />
        <FramePanel className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-3">
            <Select label="Usual mode" value={profile.defaultMode ?? NONE} onChange={(value) => change({ defaultMode: WRITING_MODES.find((item) => item.key === value)?.key ?? null })}>
              <SelectOption value={NONE}>No particular mode</SelectOption>
              {WRITING_MODES.map((item) => <SelectOption key={item.key} value={item.key}>{item.label}</SelectOption>)}
            </Select>
            <Select label="Formality" value={profile.formality ?? NONE} onChange={(value) => change({ formality: WRITING_FORMALITIES.find((item) => item.key === value)?.key ?? null })}>
              <SelectOption value={NONE}>Not set</SelectOption>
              {WRITING_FORMALITIES.map((item) => <SelectOption key={item.key} value={item.key}>{item.label}</SelectOption>)}
            </Select>
            <Select label="Length" value={profile.length ?? NONE} onChange={(value) => change({ length: WRITING_LENGTHS.find((item) => item.key === value)?.key ?? null })}>
              <SelectOption value={NONE}>Not set</SelectOption>
              {WRITING_LENGTHS.map((item) => <SelectOption key={item.key} value={item.key}>{item.label}</SelectOption>)}
            </Select>
          </div>
          {profile.defaultMode && <p className="text-paragraph-xs text-text-sub-600">{WRITING_MODES.find((item) => item.key === profile.defaultMode)?.hint}. You can pick another mode for any message.</p>}
          {TEXT_FIELDS.map(({ field, label, description, placeholder, rows }) => (
            <Field key={field} label={label} htmlFor={`writing-${field}`} description={description}>
              {rows === 1
                ? <input id={`writing-${field}`} className={fieldClass} value={profile[field] ?? ""} maxLength={WRITING_TEXT_LIMITS[field]} placeholder={placeholder} onChange={(event) => change({ [field]: event.target.value || null })} />
                : <textarea id={`writing-${field}`} rows={rows} className={cn(fieldClass, "resize-y leading-6")} value={profile[field] ?? ""} maxLength={WRITING_TEXT_LIMITS[field]} placeholder={placeholder} onChange={(event) => change({ [field]: event.target.value || null })} />}
            </Field>
          ))}
        </FramePanel>
      </Frame>

      <Frame>
        <FrameHeader title="Messages you like" description={`Up to ${MAX_WRITING_EXAMPLES} messages you wrote. The AI copies how they sound, not what they say. They are sent to your AI provider, so remove private details first.`} />
        <FramePanel className="space-y-4">
          {profile.examples.map((example, index) => (
            <div key={index} className="flex items-start gap-2">
              <textarea aria-label={`Example ${index + 1}`} rows={5} className={cn(fieldClass, "resize-y leading-6")} value={example} maxLength={MAX_WRITING_EXAMPLE_LENGTH} onChange={(event) => change({ examples: profile.examples.map((item, at) => (at === index ? event.target.value : item)) })} />
              <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" aria-label={`Remove example ${index + 1}`} onClick={() => change({ examples: profile.examples.filter((_, at) => at !== index) })}><Button.Icon as={RiDeleteBinLine} /></Button.Root>
            </div>
          ))}
          {profile.examples.length < MAX_WRITING_EXAMPLES && (
            <Button.Root type="button" variant="neutral" mode="stroke" size="small" onClick={() => change({ examples: [...profile.examples, ""] })}><Button.Icon as={RiAddLine} />Add an example</Button.Root>
          )}
        </FramePanel>
      </Frame>

      {notice && <Callout tone={notice.tone}>{notice.text}</Callout>}
      <div className="flex flex-wrap gap-2">
        <Button.Root type="button" variant="primary" mode="filled" size="small" disabled={!dirty || saving} onClick={() => void save(profile)}>{saving ? "Saving…" : "Save"}</Button.Root>
        {saved !== JSON.stringify(EMPTY_WRITING_PROFILE) && <Button.Root type="button" variant="neutral" mode="ghost" size="small" disabled={saving} onClick={() => change(EMPTY_WRITING_PROFILE)}>Clear all</Button.Root>}
      </div>

      <LearnedMessages />
    </div>
  );
}
