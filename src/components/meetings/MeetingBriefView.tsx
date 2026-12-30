"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { crmFetch, errorMessage, formatDate } from "@/components/crm/crm-utils";
import type { MeetingBrief } from "@/lib/meetings/briefRules";

/** What to know before a meeting, read when the panel opens; every part links to where it comes from. */
export function MeetingBriefView({ recordId, startAt }: { recordId: string; startAt: string }) {
  const [brief, setBrief] = useState<MeetingBrief | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    crmFetch<MeetingBrief>(`/records/${recordId}/brief?before=${encodeURIComponent(startAt)}`)
      .then((next) => { if (live) { setBrief(next); setError(null); } }, (caught) => { if (live) setError(errorMessage(caught)); });
    return () => { live = false; };
  }, [recordId, startAt]);

  if (error) return <p role="alert" className="text-paragraph-xs text-error-base">{error}</p>;
  if (!brief) return <div aria-busy="true" className="h-32 animate-pulse rounded-xl bg-bg-weak-50" />;
  return (
    <div className="space-y-4 rounded-xl bg-bg-weak-50 p-4 text-paragraph-sm ring-1 ring-inset ring-stroke-soft-200">
      <div>
        <p className="text-label-sm text-text-strong-950">Suggested agenda</p>
        <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-text-strong-950">{brief.agenda.map((line) => <li key={line} className="wrap-break-word">{line}</li>)}</ol>
      </div>
      {brief.sections.map((section) => (
        <div key={section.title}>
          <p className="text-label-sm text-text-strong-950">{section.title}</p>
          <ul className="mt-1 space-y-0.5 text-text-sub-600">{section.lines.map((line, index) => <li key={index} className="wrap-break-word">{line}</li>)}</ul>
          <p className="mt-0.5 text-paragraph-xs text-text-soft-400">
            From: <Link href={section.source.href} className="underline underline-offset-2 hover:text-text-sub-600">{section.source.label}</Link>{section.source.at && `, ${formatDate(section.source.at)}`}
          </p>
        </div>
      ))}
      {brief.links.length > 0 && (
        <p className="text-paragraph-xs text-text-sub-600">
          Read before you go: {brief.links.map((link, index) => <span key={link.href}>{index > 0 && ", "}<a href={link.href} target="_blank" rel="noreferrer" className="text-primary-base hover:underline">{link.label}</a></span>)}. AgentSDR has not read these.
        </p>
      )}
    </div>
  );
}
