import { CrmLayout } from "@/components/crm/CrmLayout";
import { WritingStudio } from "@/components/writing/WritingStudio";

export const metadata = { title: "Writing Studio" };

export default function WritingStudioPage() {
  return <CrmLayout><WritingStudio /></CrmLayout>;
}
