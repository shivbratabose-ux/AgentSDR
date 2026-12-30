import { PrivacySettings } from "@/components/settings/privacy/PrivacySettings";
import { Callout } from "@/components/settings/SettingsKit";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { twoFactorStatus } from "@/lib/auth/twoFactor.server";
import { privacyOverview } from "@/lib/privacy/requests.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Data and privacy" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const allowed = can(ctx, { organization: ["update"] });
  return (
    <SettingsPage title="Data and privacy" description="Copy, erase and tidy up what your organization keeps about people." width="narrow">
      {allowed ? (
        <PrivacySettings
          initial={await runInOrganization(ctx.organizationId, () => privacyOverview(ctx))}
          organizationName={ctx.organizationName}
          isOwner={ctx.roles.includes("owner")}
          hasPassword={(await twoFactorStatus(ctx.userId)).hasPassword}
        />
      ) : (
        <Callout>Only owners and admins can see this page. If someone asks you to erase their data, pass the request to one of them.</Callout>
      )}
    </SettingsPage>
  );
}
