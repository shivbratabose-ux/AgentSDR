import { BackupStatusLine } from "@/components/backups/BackupWarning";
import { ChannelRulesForm } from "@/components/settings/ChannelRulesForm";
import { OrgGeneral } from "@/components/settings/organization/OrgGeneral";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";
import { backupHealthFor } from "@/lib/backups/status.server";
import { channelRulesForSettings } from "@/lib/channels/rules.server";
import { runInOrganization } from "@/lib/tenancy/scope";

export const metadata = { title: "Organization" };
export const dynamic = "force-dynamic";

export default async function Page() {
  const ctx = await requirePageOrgContext();
  const { values } = await runInOrganization(ctx.organizationId, () => channelRulesForSettings("general"));
  const backups = await backupHealthFor(ctx);
  return (
    <SettingsPage title="Organization" description="Your organization's name, URL and your role in it." width="narrow">
      <div className="flex flex-col gap-8">
        <OrgGeneral />
        <section className="flex flex-col gap-3" aria-labelledby="org-defaults">
          <div>
            <h3 id="org-defaults" className="text-label-md text-text-strong-950">Defaults</h3>
            <p className="mt-1 text-paragraph-sm text-text-sub-600">Used across every channel.</p>
          </div>
          <ChannelRulesForm channel="general" initialValues={values} canEdit={can(ctx, { integrations: ["manage"] })} />
        </section>
        {backups && (
          <section className="flex flex-col gap-1" aria-labelledby="org-backups">
            <h3 id="org-backups" className="text-label-md text-text-strong-950">Backups</h3>
            <BackupStatusLine health={backups} />
          </section>
        )}
      </div>
    </SettingsPage>
  );
}
