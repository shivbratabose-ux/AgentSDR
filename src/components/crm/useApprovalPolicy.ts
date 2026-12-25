"use client";

import { useEffect, useState } from "react";
import { SENT_FOR_APPROVAL, type ApprovalPolicy } from "@/lib/crm/approvalRules";
import { asObject, crmFetch } from "./crm-utils";

const TTL_MS = 60_000;
let cached: { at: number; policy: Promise<ApprovalPolicy> } | null = null;

function load(): Promise<ApprovalPolicy> {
  if (!cached || Date.now() - cached.at > TTL_MS) {
    const policy = crmFetch("/approvals/policy") as Promise<ApprovalPolicy>;
    cached = { at: Date.now(), policy };
    policy.catch(() => { cached = null; });
  }
  return cached.policy;
}

/**
 * True when this person's Send goes to a reviewer instead of the lead. Only
 * words the buttons: the server decides at every send, so a stale answer here
 * mislabels a button for a minute and never lets anything out.
 */
export function useSendNeedsApproval(): boolean {
  const [needed, setNeeded] = useState(false);
  useEffect(() => {
    let live = true;
    load().then((policy) => { if (live) setNeeded(policy.required && !policy.canReview); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  return needed;
}

/** What to tell the person after a send call: the usual text, or that it now waits for a reviewer. */
export function sendNotice(result: unknown, success: string): string {
  return asObject(asObject(result).approval).id ? SENT_FOR_APPROVAL : success;
}
