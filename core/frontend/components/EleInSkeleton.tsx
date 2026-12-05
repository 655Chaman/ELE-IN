import { Skeleton } from "./Skeleton"

export function PageHeaderSkeleton() {
  return (
    <div className="mb-6 space-y-2.5" aria-busy="true">
      <Skeleton className="h-8 w-52 rounded-lg" />
      <Skeleton className="h-4 w-80 max-w-full rounded" />
    </div>
  )
}

export function CardSkeleton() {
  return (
    <div className="p-4 rounded-xl border border-border bg-card" aria-busy="true">
      <div className="flex items-center gap-4">
        <Skeleton className="size-10 rounded-full shrink-0" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-32 rounded" />
          <Skeleton className="h-3 w-48 max-w-full rounded" />
        </div>
      </div>
    </div>
  )
}

export function TableSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="border border-border rounded-xl overflow-hidden bg-card" aria-busy="true">
      <div className="bg-muted/60 h-11 border-b border-border px-4 flex items-center gap-4">
        <Skeleton className="size-4 rounded bg-foreground/10 dark:bg-foreground/10 shrink-0" />
        <Skeleton className="w-28 h-3.5 rounded bg-foreground/10 dark:bg-foreground/10" />
        <Skeleton className="w-24 h-3.5 rounded bg-foreground/10 dark:bg-foreground/10 hidden sm:block" />
        <Skeleton className="w-32 h-3.5 rounded bg-foreground/10 dark:bg-foreground/10 hidden md:block" />
        <Skeleton className="w-20 h-3.5 rounded bg-foreground/10 dark:bg-foreground/10 hidden lg:block" />
        <Skeleton className="ml-auto w-16 h-3.5 rounded bg-foreground/10 dark:bg-foreground/10" />
      </div>

      <div className="divide-y divide-border/70">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 px-4 py-3.5 h-14">
            <Skeleton className="size-4 rounded shrink-0" />
            <div className="flex items-center gap-2.5 min-w-0 w-36">
              <Skeleton className="size-7 rounded-full shrink-0" />
              <div className="space-y-1.5 w-full">
                <Skeleton className="h-3 w-20 rounded" />
                <Skeleton className="h-2.5 w-24 rounded" />
              </div>
            </div>
            <Skeleton className="w-24 h-3 rounded hidden sm:block" />
            <Skeleton className="w-32 h-3 rounded hidden md:block" />
            <Skeleton className="w-20 h-5 rounded-md hidden lg:block" />
            <div className="ml-auto flex items-center gap-2">
              <Skeleton className="size-6 rounded" />
              <Skeleton className="size-6 rounded" />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}
