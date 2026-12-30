import { AutomationsClient } from "@/components/crm/AutomationsClient";
import { CrmLayout } from "@/components/crm/CrmLayout";

export const metadata = { title: "Automations" };

export default async function AutomationsPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const { show } = await searchParams;
  return <CrmLayout><AutomationsClient show={typeof show === "string" ? show : null} /></CrmLayout>;
}
