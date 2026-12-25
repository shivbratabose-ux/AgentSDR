import Link from "next/link";
import type { ReactNode } from "react";
import { RiPlugLine } from "@remixicon/react";

import * as Button from "@/components/alignui/button";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { DocsLink } from "@/components/page/DocsLink";
import { EmptyState } from "@/components/page/EmptyState";
import { getPlatformIntegration, PLATFORM_SETTINGS_HREF, type PlatformKey } from "@/lib/platform/catalog";
import { requirePageOrgContext } from "@/lib/auth/context";
import { isPlatformConnected } from "@/lib/platform/credentials";
import { runInOrganization } from "@/lib/tenancy/scope";

/**
 * Renders `children` while the platform integration is connected, otherwise a
 * "Connect X" prompt linking to the integration's Connection page in Settings
 * (`settingsHref` overrides it, e.g. WhatsApp's for Unipile) and to our guide
 * for it (`guideHref` overrides the catalog's, where the channel matters).
 * Given several platforms, any one of them is enough (email runs on Google
 * Workspace or Microsoft 365) and the prompt names them all.
 * Reads the database, so the page using it must be dynamic. Resolves the
 * page's organization itself, so callers need no scope.
 */
export async function RequiresPlatform({
  platform,
  children,
  fallback,
  settingsHref,
  guideHref,
  className,
}: {
  platform: PlatformKey | readonly PlatformKey[];
  settingsHref?: string;
  guideHref?: string;
  children: ReactNode;
  /** Replaces the Connect prompt — `null` to render nothing (e.g. for a header action). */
  fallback?: ReactNode;
  /** Wraps the Connect prompt only, e.g. in the page padding a layout leaves to its pages. */
  className?: string;
}) {
  const ctx = await requirePageOrgContext();
  const connected = await runInOrganization(ctx.organizationId, () => Promise.all([platform].flat().map((key) => isPlatformConnected(key))));
  if (connected.some(Boolean)) return <>{children}</>;
  if (fallback !== undefined) return <>{fallback}</>;
  const prompt = <PlatformConnectPrompt platform={platform} settingsHref={settingsHref} guideHref={guideHref} />;
  return className ? <div className={className}>{prompt}</div> : prompt;
}

/** The "Connect X to use this" card on its own, with Connect and "How to connect". No database access. */
export function PlatformConnectPrompt({
  platform,
  settingsHref,
  guideHref,
}: {
  platform: PlatformKey | readonly PlatformKey[];
  settingsHref?: string;
  guideHref?: string;
}) {
  const platforms = [platform].flat();
  const integration = getPlatformIntegration(platforms[0]!);
  const name = platforms.map((key) => getPlatformIntegration(key)?.name).filter(Boolean).join(" or ") || "this integration";
  const guide = guideHref ?? integration?.guideUrl;

  return (
    <Frame className="mx-auto max-w-2xl">
      <FramePanel>
        <EmptyState
          icon={RiPlugLine}
          title={`Connect ${name} to use this`}
          description={
            integration
              ? `${name} powers ${integration.enables.join(" and ").toLowerCase()}. Add its credentials once and this unlocks.`
              : undefined
          }
          action={
            <div className="flex flex-wrap items-center justify-center gap-2">
              <Button.Root asChild variant="primary" mode="filled" size="small">
                <Link href={settingsHref ?? PLATFORM_SETTINGS_HREF[platforms[0]!]}>Connect {name}</Link>
              </Button.Root>
              {guide && <DocsLink href={guide} />}
            </div>
          }
        />
      </FramePanel>
    </Frame>
  );
}
