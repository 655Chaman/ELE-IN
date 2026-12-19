import { cn } from "@/lib/utils"

export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("motion-safe:animate-pulse rounded-md bg-muted dark:bg-muted/70", className)}
      {...props}
      aria-busy="true"
      aria-label="Loading..."
    />
  )
}

export function PipelineCardSkeleton() {
  return (
    <div className="rounded-xl border border-border bg-card p-6 flex flex-col h-full pointer-events-none shadow-2xs" aria-busy="true">
      <div className="flex justify-between items-start mb-4">
        <div>
          <Skeleton className="h-7 w-48 mb-2.5" />
          <Skeleton className="h-4 w-64 mb-1.5" />
          <Skeleton className="h-4 w-52" />
        </div>
        <Skeleton className="h-6 w-20 rounded-full" />
      </div>

      <div className="grid grid-cols-2 gap-4 mb-6 pt-4 border-t border-border mt-2">
        <div>
          <Skeleton className="h-3 w-20 mb-2" />
          <Skeleton className="h-9 w-16" />
        </div>
        <div>
          <Skeleton className="h-3 w-20 mb-2" />
          <Skeleton className="h-9 w-16" />
        </div>
      </div>

      <div className="mt-auto space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Skeleton className="h-11 w-full rounded-lg" />
          <Skeleton className="h-11 w-full rounded-lg" />
        </div>
        <div className="grid grid-cols-2 gap-3 pt-2">
          <Skeleton className="h-6 w-24 mx-auto" />
          <Skeleton className="h-6 w-24 mx-auto" />
        </div>
      </div>
    </div>
  )
}
