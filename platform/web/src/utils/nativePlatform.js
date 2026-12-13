import { Capacitor } from "@capacitor/core";

/** True on native Android/iOS (Capacitor shell); false on web. Injectable for tests. */
export function isNativePlatform(capacitor = Capacitor) {
  try {
    return typeof capacitor?.isNativePlatform === "function" && capacitor.isNativePlatform();
  } catch {
    return false;
  }
}
