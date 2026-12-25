"use client";

import { waitedLabel, type Attention } from "@/lib/inbox/attention";
import { RowBadge } from "./shell/InboxShell";

/** "Overdue 30h" or "Needs reply", and "High priority" when it is; nothing for an email that needs no reply. */
export function AttentionBadges({ attention, waiting = false }: { attention: Attention | null | undefined; /** Name how long it waited instead of "Needs reply" (the folder already says that). */ waiting?: boolean }) {
  if (!attention?.needsReply) return null;
  const waited = waitedLabel(attention.waitingSince, new Date());
  const why = attention.reasons.length ? ` ${attention.reasons.join(" · ")}` : "";
  return (
    <>
      {attention.level === "high" && (
        <RowBadge tone="orange" dot={false} title={`High priority.${why}`}>
          High
        </RowBadge>
      )}
      {attention.overdue ? (
        <RowBadge tone="red" title={`Overdue: waiting ${waited} for an answer.${why}`}>{`Overdue ${waited}`}</RowBadge>
      ) : (
        <RowBadge tone={waiting ? "gray" : "blue"} dot={!waiting} title={`Waiting ${waited} for an answer.${why}`}>
          {waiting ? `Waiting ${waited}` : "Needs reply"}
        </RowBadge>
      )}
    </>
  );
}
