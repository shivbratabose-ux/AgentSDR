import NotificationSettings from "@/components/settings/NotificationSettings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { requirePageOrgContext } from "@/lib/auth/context";

export const metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

export default async function NotificationSettingsPage() {
  await requirePageOrgContext();
  return (
    <SettingsPage title="Notifications" description="What AgentSDR tells you about. Each person has their own.">
      <NotificationSettings />
    </SettingsPage>
  );
}
