import { CrmLayout } from "@/components/crm/CrmLayout";
import { ApprovalsClient } from "@/components/crm/ApprovalsClient";

export const metadata = { title: "Approvals" };

export default function ApprovalsPage() {
  return <CrmLayout><ApprovalsClient /></CrmLayout>;
}
