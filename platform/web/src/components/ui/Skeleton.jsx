export default function Skeleton({ lines = 3, className = "" }) {
  return (
    <div role="status" aria-busy="true" aria-live="polite" className={className}>
      <span className="sr-only">Loading</span>
      <div className="space-y-3">
        {Array.from({ length: lines }, (_, index) => (
          <div
            key={index}
            className={`skeleton h-4 ${index === lines - 1 ? "w-2/3" : "w-full"}`}
          />
        ))}
      </div>
    </div>
  );
}

/** Card-shaped placeholder matching the app's rounded card surfaces. */
export function SkeletonCard({ className = "" }) {
  return (
    <div
      role="status"
      aria-busy="true"
      aria-live="polite"
      className={`rounded-2xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800 ${className}`}
    >
      <span className="sr-only">Loading</span>
      <div aria-hidden className="space-y-3">
        <div className="skeleton h-4 w-1/3" />
        <div className="skeleton h-4 w-full" />
        <div className="skeleton h-4 w-2/3" />
      </div>
    </div>
  );
}

/** Stack of skeleton cards for list/feed screens (replaces bare "Loading…" text). */
export function SkeletonList({ rows = 3, className = "" }) {
  return (
    <div className={`space-y-3 ${className}`}>
      {Array.from({ length: rows }, (_, index) => (
        <SkeletonCard key={index} />
      ))}
    </div>
  );
}
