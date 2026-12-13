import useOnlineStatus from "../../hooks/useOnlineStatus";
import { offlineBannerModel } from "../../utils/networkStatus";

export const OFFLINE_BANNER_COPY = "You're offline — showing cached data";

/**
 * Thin, non-interactive connectivity strip (pointer-events-none, so it never
 * covers SOS buttons or navigation). Renders nothing while online, except a
 * brief "Back online" flash after an offline spell.
 */
export default function OfflineBanner() {
  const { isOnline, justReconnected, queuedCount } = useOnlineStatus();
  const model = offlineBannerModel({ isOnline, justReconnected, queuedCount });

  if (!model) return null;

  const reconnected = model.variant === "reconnected";
  return (
    <div
      role="status"
      aria-live="polite"
      className={`pointer-events-none fixed inset-x-0 top-0 z-[80] px-4 py-2 text-center text-sm font-medium ${
        reconnected ? "bg-success text-white" : "bg-warning text-white"
      }`}
      style={{ paddingTop: "calc(0.5rem + var(--safe-area-top))" }}
    >
      {model.text}
    </div>
  );
}
