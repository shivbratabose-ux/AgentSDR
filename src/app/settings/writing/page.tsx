import { SettingsPage } from "@/components/settings/SettingsPage";
import WritingStyleSettings from "@/components/settings/WritingStyleSettings";
import { requirePageOrgContext } from "@/lib/auth/context";

export const metadata = { title: "Writing style" };
export const dynamic = "force-dynamic";

export default async function WritingStyleSettingsPage() {
  await requirePageOrgContext();
  return (
    <SettingsPage title="Writing style" description="How you write, so that messages the AI prepares for you sound like you. Each person has their own.">
      <WritingStyleSettings />
    </SettingsPage>
  );
}
