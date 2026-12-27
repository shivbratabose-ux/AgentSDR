import { KpiStripSkeleton, Skeleton } from "@/components/page/Skeletons";

export function TodaySkeleton() {
  return (
    <div className="mt-6 space-y-5">
      <KpiStripSkeleton cells={5} />
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-5 lg:col-span-8">
          <Skeleton className="h-96 rounded-2xl" />
          <Skeleton className="h-64 rounded-2xl" />
        </div>
        <Skeleton className="h-96 rounded-2xl lg:col-span-4" />
      </div>
    </div>
  );
}
