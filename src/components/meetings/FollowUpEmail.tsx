"use client";

import Link from "next/link";
import { useId, useState } from "react";
import { RiLoader4Line, RiMailLine } from "@remixicon/react";
import * as Button from "@/components/alignui/button";
import { FOLLOW_UP_MENTION_MAX, type FollowUpEmailResult } from "@/lib/meetings/followUpEmail";
import { logPath } from "./meetingLog";
import { postFollowUpEmail } from "./meetingLogApi";

/**
 * "Draft follow-up email" on a meeting that took place. The AI writes it as a
 * draft on the lead, where a person reviews and sends it.
 */
export function FollowUpEmail({ entryId, leadName, needsMention }: {
  entryId: string;
  leadName: string;
  /** Nothing is known about what was said, so the person has to say. */
  needsMention: boolean;
}) {
  const mentionId = useId();
  const mailboxId = useId();
  const [open, setOpen] = useState(false);
  const [mention, setMention] = useState("");
  const [choices, setChoices] = useState<string[] | null>(null);
  const [mailbox, setMailbox] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Exclude<FollowUpEmailResult, { status: "choose_mailbox" }> | null>(null);

  async function write() {
    setBusy(true);
    setError(null);
    try {
      const result = await postFollowUpEmail(logPath(entryId, "/follow-up-email"), { mention: mention.trim() || null, mailbox: mailbox || null });
      if (result.status === "choose_mailbox") {
        setChoices(result.mailboxes);
        setMailbox(result.mailboxes[0] ?? "");
      } else setDone(result);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The email could not be written. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl bg-bg-weak-50 p-3 ring-1 ring-inset ring-stroke-soft-200">
        <p className="min-w-0 flex-1 basis-56 text-paragraph-sm text-text-sub-600">
          {done.status === "written"
            ? "The email is written and waits for your review. Nothing was sent."
            : "This lead already has a message written or on its way, so no second one was started. Review that one first."}
        </p>
        <Button.Root asChild variant="primary" mode="lighter" size="xsmall"><Link href={`/crm/records/${done.recordId}`}>{done.status === "written" ? "Review the email" : "Open lead"}</Link></Button.Root>
      </div>
    );
  }
  if (!open) {
    return <Button.Root type="button" variant="neutral" mode="stroke" size="xsmall" onClick={() => setOpen(true)}><Button.Icon as={RiMailLine} />Draft follow-up email</Button.Root>;
  }
  return (
    <form className="space-y-3 rounded-xl bg-bg-weak-50 p-3 ring-1 ring-inset ring-stroke-soft-200" onSubmit={(event) => { event.preventDefault(); void write(); }}>
      <div className="space-y-1">
        <label htmlFor={mentionId} className="text-label-sm text-text-strong-950">{needsMention ? "What was agreed?" : "Anything to mention? (optional)"}</label>
        <p className="text-paragraph-xs text-text-sub-600">
          {needsMention ? "There are no notes of this meeting, so the email is written from what you say here." : `The email to ${leadName} is written from the meeting's notes.`} You review it before it is sent.
        </p>
        <textarea
          id={mentionId} rows={3} value={mention} maxLength={FOLLOW_UP_MENTION_MAX} required={needsMention} disabled={busy} onChange={(event) => setMention(event.target.value)}
          placeholder="For example: we send the price list this week, they check with their finance team"
          className="w-full rounded-lg border border-stroke-soft-200 bg-bg-white-0 px-3 py-2 text-paragraph-sm text-text-strong-950 placeholder:text-text-soft-400"
        />
      </div>
      {choices && (
        <div className="space-y-1">
          <label htmlFor={mailboxId} className="text-label-sm text-text-strong-950">Send from</label>
          <p className="text-paragraph-xs text-text-sub-600">Nobody has emailed {leadName} from a connected mailbox yet. Choose one.</p>
          <select id={mailboxId} value={mailbox} disabled={busy} onChange={(event) => setMailbox(event.target.value)} className="h-9 w-full rounded-lg border border-stroke-soft-200 bg-bg-white-0 px-2 text-paragraph-sm text-text-strong-950">
            {choices.map((address) => <option key={address} value={address}>{address}</option>)}
          </select>
        </div>
      )}
      {error && <p role="alert" className="text-paragraph-xs text-error-base">{error}</p>}
      <div className="flex items-center gap-2">
        <Button.Root type="submit" variant="primary" mode="filled" size="xsmall" disabled={busy || (needsMention && !mention.trim())}>
          {busy && <Button.Icon as={RiLoader4Line} className="animate-spin" />}{busy ? "Writing…" : "Write the draft"}
        </Button.Root>
        <Button.Root type="button" variant="neutral" mode="ghost" size="xsmall" disabled={busy} onClick={() => { setOpen(false); setError(null); }}>Cancel</Button.Root>
      </div>
    </form>
  );
}
