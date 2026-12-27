import { PageContainer } from "@/components/page/PageHeader";
import { PageHeaderSkeleton } from "@/components/page/Skeletons";
import { TodaySkeleton } from "@/components/today/TodaySkeleton";

export default function Loading() {
  return (
    <PageContainer>
      <div aria-busy="true" aria-label="Loading today's work">
        <PageHeaderSkeleton />
        <TodaySkeleton />
      </div>
    </PageContainer>
  );
}
