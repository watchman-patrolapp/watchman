import { clearPatrolLocationsForUser } from "../geo/patrolLocationSync";
import { clearEquipmentOfflineState } from "../utils/equipmentOfflineStore";
import { clearCriminalPhotoSignedCache } from "../utils/criminalPhotos";
import { clearSignedMediaCache } from "../utils/privateMedia";
import { clearOfflineUser } from "./snapshots";
import { clearOwnerScopedChatStorage } from "../chat/utils/chatQueueStorage";

/**
 * Drop this person's cached screens, unsent patrol points, equipment queue,
 * offline chat/SOS queue entries, and pending-SOS markers. With a userId,
 * other users' chat/SOS entries are preserved (account switch without a
 * prior cleanup); without one, the chat/SOS stores are fully wiped since
 * ownership cannot be distinguished. In-memory signed media URLs go too.
 */
export async function clearOfflineSession(userId) {
  try {
    clearOwnerScopedChatStorage(userId || null);
  } catch {
    /* ignore */
  }
  if (!userId) return;
  const tasks = [
    clearOfflineUser(userId),
    clearPatrolLocationsForUser(userId),
    clearEquipmentOfflineState(),
  ];
  await Promise.all(tasks.map((task) => Promise.resolve(task).catch(() => undefined)));
  try {
    clearSignedMediaCache();
  } catch {
    /* ignore */
  }
  try {
    clearCriminalPhotoSignedCache();
  } catch {
    /* ignore */
  }
}
