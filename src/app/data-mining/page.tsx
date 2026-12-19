import { DataMiningClient } from "@/components/dataMining/DataMiningClient";
import { requirePageOrgContext } from "@/lib/auth/context";
import { miningStatus } from "@/lib/dataMining/openleads.server";

export const dynamic = "force-dynamic";
export const metadata = { title: "Data mining" };

export default async function DataMiningPage() {
  await requirePageOrgContext();
  return <DataMiningClient initialStatus={await miningStatus()} />;
}
