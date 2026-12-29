import { SecuritySettings } from "@/components/settings/SecuritySettings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { requirePageOrgContext } from "@/lib/auth/context";
import { twoFactorStatus } from "@/lib/auth/twoFactor.server";

export const metadata = { title: "Security" };
export const dynamic = "force-dynamic";

export default async function SecuritySettingsPage() {
  const ctx = await requirePageOrgContext();
  return (
    <SettingsPage title="Security" description="How you sign in. This is your own account; each person sets up theirs." width="narrow">
      <SecuritySettings initial={await twoFactorStatus(ctx.userId)} />
    </SettingsPage>
  );
}
