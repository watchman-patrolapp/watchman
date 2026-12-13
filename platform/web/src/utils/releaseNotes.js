/**
 * Data-driven "What's New" release notes.
 *
 * To ship notes for the next release, replace CURRENT_RELEASE: bump `version`
 * (must match VERSION_NAME in platform/android/version.properties for the
 * matching release) and swap the highlights. The sheet auto-shows once per
 * version for signed-in users (see whatsNew.js).
 *
 * `icon` values are keys mapped to react-icons components in WhatsNewSheet.jsx;
 * `iconClass` carries the full Tailwind badge classes (kept as literals here so
 * Tailwind's content scan picks them up).
 */
export const CURRENT_RELEASE = {
  version: "1.0.14",
  title: "What's new in Watchman",
  highlights: [
    {
      id: "android-auto-map",
      icon: "car",
      iconClass: "bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300",
      title: "Android Auto live map",
      subtitle: "OpenStreetMap with vertical patrol controls, live in your car.",
    },
    {
      id: "suburb-moderators",
      icon: "shield",
      iconClass: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300",
      title: "Suburb-scoped moderators",
      subtitle: "Trusted street reps now moderate only their own suburb.",
    },
    {
      id: "play-store-alerts",
      icon: "store",
      iconClass: "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300",
      title: "Play Store update alerts",
      subtitle: "A tap on a new-version alert opens the Play Store listing.",
    },
    {
      id: "security-reliability",
      icon: "lock",
      iconClass: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
      title: "Security & reliability",
      subtitle: "Hardened sign-in, cleaner alerts, and steadier background sync.",
    },
  ],
};

export default CURRENT_RELEASE;
