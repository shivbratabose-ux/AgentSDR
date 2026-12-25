import { SettingsPage } from "@/components/settings/SettingsPage";
import MeetingsSettings from "@/components/settings/MeetingsSettings";

export const metadata = { title: "Meetings & calls" };
export const dynamic = "force-dynamic";

export default function MeetingsSettingsPage() {
  return (
    <SettingsPage
      title="Meetings & calls"
      description="Connect your Google or Outlook calendar and Fathom so meetings and recorded calls reach the CRM by themselves. Each person connects their own."
    >
      <MeetingsSettings />
    </SettingsPage>
  );
}
