import AddMailboxButton from "@/components/outreach/AddMailboxButton";
import MailboxesPageClient from "@/components/outreach/MailboxesPageClient";
import { RequiresPlatform } from "@/components/settings/RequiresPlatform";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { connectedMailProviders } from "@/lib/outreach/mail";
import { listMailboxes } from "@/lib/outreach/mailboxes";
import { MAIL_PROVIDERS } from "@/lib/outreach/mailProvider";
import { channelRules } from "@/lib/channels/rules.server";

export const dynamic = "force-dynamic";

export const metadata = { title: "Email accounts" };

async function Mailboxes() {
  const ctx = await requirePageOrgContext();
  const [mailboxes, rules, providers] = await runInOrganization(ctx.organizationId, () => Promise.all([listMailboxes(), channelRules("email"), connectedMailProviders()]));
  return <MailboxesPageClient mailboxes={mailboxes} sendGapMinutes={rules.sendGapMinutes} providers={providers} />;
}

async function AddMailbox() {
  const ctx = await requirePageOrgContext();
  return <AddMailboxButton providers={await runInOrganization(ctx.organizationId, connectedMailProviders)} />;
}

export default function EmailAccountsPage() {
  return (
    <SettingsPage
      title="Email accounts"
      description="The mailboxes outreach campaigns send from."
      actions={
        <RequiresPlatform platform={MAIL_PROVIDERS} fallback={null}>
          <AddMailbox />
        </RequiresPlatform>
      }
    >
      <RequiresPlatform platform={MAIL_PROVIDERS}>
        <Mailboxes />
      </RequiresPlatform>
    </SettingsPage>
  );
}
