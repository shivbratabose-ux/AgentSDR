import { MemorySettings } from "@/components/settings/memory/MemorySettings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { can, requirePageOrgContext } from "@/lib/auth/context";

export const metadata = { title: "Memory" };
export const dynamic = "force-dynamic";

export default async function MemorySettingsPage() {
  const ctx = await requirePageOrgContext();
  return (
    <SettingsPage title="Memory" description="What the AI keeps between tasks. Correct it, delete it or take a copy.">
      <MemorySettings canExportShared={can(ctx, { organization: ["update"] })} />
    </SettingsPage>
  );
}
