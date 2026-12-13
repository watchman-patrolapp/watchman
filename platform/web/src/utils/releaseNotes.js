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
  version: "1.0.15",
  title: "What's new in Watchman",
  highlights: [
    {
      id: "admin-tidy-up",
      icon: "shield",
      iconClass: "bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300",
      title: "Admin dashboard tidy-up",
      subtitle: "Admin tools are now grouped into clearer pages, quicker to find.",
    },
    {
      id: "reliability-fixes",
      icon: "lock",
      iconClass: "bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300",
      title: "Reliability fixes",
      subtitle: "Steadier sign-in, car session, and background sync.",
    },
    {
      id: "update-alerts",
      icon: "store",
      iconClass: "bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300",
      title: "Update alerts for everyone",
      subtitle: "New-version alerts now reach every Android device.",
    },
  ],
};

export default CURRENT_RELEASE;
