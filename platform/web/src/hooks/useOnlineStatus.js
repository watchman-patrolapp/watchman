import { useEffect, useRef, useState } from "react";
import { readChatQueue, CHAT_QUEUE_CHANGED_EVENT } from "../chat/utils/chatQueueStorage";
import { loadEquipmentQueue } from "../utils/equipmentOfflineStore";
import {
  RECONNECTED_BANNER_MS,
  isReconnectTransition,
  totalQueuedCount,
} from "../utils/networkStatus";

/**
 * Connectivity for the global banner: window online/offline events plus the
 * local queue depths (chat outbox + equipment gear actions) so the banner can
 * say how much is waiting. The chat screen keeps its own reachability-probed
 * `useNetworkStatus`; this hook stays event-only to avoid a second ping loop.
 */
export default function useOnlineStatus() {
  const [isOnline, setIsOnline] = useState(
    () => typeof navigator === "undefined" || navigator.onLine !== false
  );
  const [justReconnected, setJustReconnected] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const wasOnlineRef = useRef(isOnline);
  const flashTimerRef = useRef(0);

  useEffect(() => {
    let cancelled = false;

    const refreshQueued = async () => {
      let equipmentCount = 0;
      try {
        equipmentCount = (await loadEquipmentQueue()).length;
      } catch {
        equipmentCount = 0;
      }
      if (!cancelled) {
        setQueuedCount(totalQueuedCount(readChatQueue().length, equipmentCount));
      }
    };

    const handleOnline = () => {
      if (isReconnectTransition(wasOnlineRef.current, true)) {
        setJustReconnected(true);
        window.clearTimeout(flashTimerRef.current);
        flashTimerRef.current = window.setTimeout(() => setJustReconnected(false), RECONNECTED_BANNER_MS);
      }
      wasOnlineRef.current = true;
      setIsOnline(true);
      void refreshQueued();
    };

    const handleOffline = () => {
      wasOnlineRef.current = false;
      setJustReconnected(false);
      setIsOnline(false);
      void refreshQueued();
    };

    const handleQueueChanged = () => void refreshQueued();

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    window.addEventListener(CHAT_QUEUE_CHANGED_EVENT, handleQueueChanged);
    void refreshQueued();

    return () => {
      cancelled = true;
      window.clearTimeout(flashTimerRef.current);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener(CHAT_QUEUE_CHANGED_EVENT, handleQueueChanged);
    };
  }, []);

  return { isOnline, justReconnected, queuedCount };
}
