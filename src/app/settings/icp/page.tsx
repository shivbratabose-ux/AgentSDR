import IcpSettings from "@/components/scoring/IcpSettings";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { requirePageOrgContext } from "@/lib/auth/context";

export const metadata = { title: "Ideal customer profile" };
export const dynamic = "force-dynamic";

/** ICP and lead scoring settings, loaded client-side from /api/scoring/icp. */
export default async function IcpSettingsPage() {
  await requirePageOrgContext();

  return (
    <SettingsPage
      title="Ideal customer profile"
      description="Who you sell to. Every lead gets a 0–100 score and a tier from how well they fit and how engaged they are — shown on People."
    >
      <IcpSettings />
    </SettingsPage>
  );
}
