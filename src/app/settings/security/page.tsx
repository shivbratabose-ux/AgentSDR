import { DeleteAccount } from "@/components/settings/DeleteAccount";
import { SecuritySettings } from "@/components/settings/SecuritySettings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { requirePageOrgContext } from "@/lib/auth/context";
import { twoFactorStatus } from "@/lib/auth/twoFactor.server";
import { accountDeletionBlockers } from "@/lib/privacy/account.server";
import { BLOCKER_LABELS } from "@/lib/privacy/rules";

export const metadata = { title: "Security" };
export const dynamic = "force-dynamic";

export default async function SecuritySettingsPage() {
  const ctx = await requirePageOrgContext();
  const [status, blockers] = await Promise.all([twoFactorStatus(ctx.userId), accountDeletionBlockers(ctx.userId)]);
  return (
    <SettingsPage title="Security" description="How you sign in. This is your own account; each person sets up theirs." width="narrow">
      <div className="flex flex-col gap-6">
        <SecuritySettings initial={status} />
        <DeleteAccount
          email={ctx.userEmail}
          hasPassword={status.hasPassword}
          blockers={blockers.map((blocker) => BLOCKER_LABELS[blocker.reason](blocker.organizationName))}
        />
      </div>
    </SettingsPage>
  );
}
