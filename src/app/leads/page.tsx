import LeadsClient from "@/components/leads/LeadsClient";
import { PAGE_SIZE, type LeadsTab } from "@/components/leads/leadTypes";
import { requirePageOrgContext } from "@/lib/auth/context";
import { runInOrganization } from "@/lib/tenancy/scope";
import { listCompanies, listPeoplePage } from "@/lib/leads/records";

export const dynamic = "force-dynamic";
export const metadata = { title: "Leads" };

export default async function LeadsPage({ searchParams }: { searchParams: Promise<{ tab?: string | string[]; sort?: string | string[] }> }) {
  const ctx = await requirePageOrgContext();
  const { tab, sort } = await searchParams;
  const initialTab: LeadsTab = tab === "companies" ? "companies" : "people";
  // The Today page links here with the best leads first.
  const initialSort = initialTab === "people" && sort === "score" ? "score" : undefined;
  const result = await runInOrganization(ctx.organizationId, () =>
    initialTab === "companies" ? listCompanies({ limit: PAGE_SIZE }) : listPeoplePage({ limit: PAGE_SIZE, sort: initialSort }),
  );
  return <LeadsClient initialTab={initialTab} initialSort={initialSort} initialRows={result.rows} initialTotal={result.total} />;
}
