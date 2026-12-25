"use client";

import { useMemo } from "react";
import type { ApprovalContent } from "@/lib/crm/approvalRules";
import { formatDate } from "./crm-utils";

const CHANNEL_LABELS: Record<ApprovalContent["channel"], string> = { email: "Email", linkedin: "LinkedIn", whatsapp: "WhatsApp" };

const MEETING_VERBS: Record<string, string> = { book: "Books a meeting", reschedule: "Moves the meeting", cancel: "Cancels the meeting" };

/** Where the links in an HTML email really go, whatever their text says. */
function linkTargets(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return [...new Set([...doc.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")!.trim()).filter(Boolean))];
}

/** Exactly what goes out and to whom: every address, and the formatted email as the lead's mail app shows it. */
export function ApprovalContentView({ content }: { content: ApprovalContent }) {
  const html = content.channel === "email" ? content.bodyHtml : null;
  const links = useMemo(() => (html ? linkTargets(html) : []), [html]);
  const rows: [string, string][] = [
    ["Channel", CHANNEL_LABELS[content.channel]],
    ["From", content.accountRef],
    ["To", content.toEmail ?? content.toPhone ?? (content.threadId ? "Their existing chat" : "No address")],
    ...(content.cc.length ? [["Cc", content.cc.join(", ")] as [string, string]] : []),
    ...(content.bcc.length ? [["Bcc", content.bcc.join(", ")] as [string, string]] : []),
    ...(content.subject ? [["Subject", content.subject] as [string, string]] : []),
    ...(content.meeting ? [["Calendar", `${MEETING_VERBS[content.meeting.action] ?? content.meeting.action}${content.meeting.startAt ? ` on ${formatDate(content.meeting.startAt)}` : ""}`] as [string, string]] : []),
  ];
  return (
    <div className="overflow-hidden rounded-xl ring-1 ring-inset ring-stroke-soft-200">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 bg-bg-weak-50 px-3.5 py-3 text-paragraph-sm">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-text-soft-400">{label}</dt>
            <dd className="break-words text-text-strong-950">{value}</dd>
          </div>
        ))}
      </dl>
      {html
        // No scripts, forms or navigation: an empty sandbox only draws it.
        ? <iframe title="The email as it will be sent" sandbox="" referrerPolicy="no-referrer" srcDoc={html} className="h-72 w-full border-t border-stroke-soft-200 bg-static-white" />
        : <p className="max-h-96 overflow-y-auto whitespace-pre-wrap border-t border-stroke-soft-200 px-3.5 py-3 text-paragraph-sm leading-6 text-text-strong-950">{content.bodyText}</p>}
      {html && (
        <div className="space-y-2 border-t border-stroke-soft-200 px-3.5 py-2.5 text-paragraph-xs text-text-sub-600">
          {links.length > 0 && <p className="break-all">Links go to: {links.join(" · ")}</p>}
          <details><summary className="cursor-pointer">Plain-text version</summary><p className="mt-2 whitespace-pre-wrap text-text-strong-950">{content.bodyText}</p></details>
        </div>
      )}
    </div>
  );
}
