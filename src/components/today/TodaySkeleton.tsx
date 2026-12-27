import { KpiStripSkeleton, Skeleton } from "@/components/page/Skeletons";

export function TodaySkeleton() {
  return (
    <div className="mt-6 space-y-5">
      <KpiStripSkeleton cells={5} />
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <Skeleton className="h-96 rounded-2xl lg:col-span-8" />
        <Skeleton className="h-96 rounded-2xl lg:col-span-4" />
      </div>
    </div>
  );
}
