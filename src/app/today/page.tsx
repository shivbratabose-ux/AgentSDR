import { PageContainer } from "@/components/page/PageHeader";
import { TodayClient } from "@/components/today/TodayClient";

export const metadata = { title: "Today" };

export default function TodayPage() {
  return <PageContainer><TodayClient /></PageContainer>;
}
