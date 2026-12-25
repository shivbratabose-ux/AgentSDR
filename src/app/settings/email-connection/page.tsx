import { ConnectionSettingsPage } from "@/components/settings/ChannelSettingsPages";

export const metadata = { title: "Email connection" };
export const dynamic = "force-dynamic";

export default function Page() {
  return (
    <ConnectionSettingsPage
      platforms={[{ platform: "google" }, { platform: "microsoft" }]}
      title="Email connection"
      description="What sends and reads mail for the mailboxes in Email → Mailboxes. Connect Google Workspace, Microsoft 365, or both."
    />
  );
}
