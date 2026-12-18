import * as Badge from "@/components/alignui/badge";
import type { LeadTier } from "@/lib/scoring/icp";

const TIER_COLOR: Record<LeadTier, "green" | "blue" | "orange" | "gray" | "red"> = {
  A: "green",
  B: "blue",
  C: "orange",
  D: "gray",
  X: "red",
};

export const TIER_LABEL: Record<LeadTier, string> = {
  A: "Tier A — best fit and engaged",
  B: "Tier B — good fit",
  C: "Tier C — partial fit",
  D: "Tier D — poor fit",
  X: "Excluded by an ICP rule",
};

/** "A · 82": the lead's tier and score. */
export function ScoreBadge({ tier, score, size = "medium" }: { tier: LeadTier; score: number; size?: "small" | "medium" }) {
  return (
    <Badge.Root variant="lighter" color={TIER_COLOR[tier]} size={size} title={TIER_LABEL[tier]} className="tabular-nums">
      {tier === "X" ? "Excluded" : `${tier} · ${score}`}
    </Badge.Root>
  );
}
