import { useEffect } from "react";
import { FaCar, FaShieldAlt, FaStore, FaLock } from "react-icons/fa";
import useDialogA11y from "../hooks/useDialogA11y";
import { CURRENT_RELEASE } from "../utils/releaseNotes";

const HIGHLIGHT_ICONS = {
  car: FaCar,
  shield: FaShieldAlt,
  store: FaStore,
  lock: FaLock,
};

/**
 * Option A (Compact Bottom Sheet): slides up on mobile, centred compact sheet
 * on wider screens. Dismisses via "Got it", backdrop click, or Escape.
 */
export default function WhatsNewSheet({ open, version, release = CURRENT_RELEASE, onClose }) {
  const dialogRef = useDialogA11y(open);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => {
      if (event.key === "Escape") onClose?.();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const badgeVersion = version || release.version;

  return (
    <div
      className="fixed inset-0 z-[110] flex items-end justify-center bg-black/50 backdrop-blur-sm sm:items-center sm:p-6"
      onClick={() => onClose?.()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="whats-new-title"
        className="whats-new-sheet w-full max-w-md overflow-hidden rounded-t-3xl bg-white shadow-2xl dark:bg-gray-800 sm:rounded-3xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="px-5 pt-3 sm:px-6" aria-hidden="true">
          <div className="mx-auto h-1.5 w-10 rounded-full bg-gray-300 dark:bg-gray-600 sm:hidden" />
        </div>

        <div className="space-y-5 px-5 pb-5 pt-4 sm:px-6 sm:pb-6">
          <div className="space-y-2">
            <span className="inline-flex items-center rounded-full bg-teal-600 px-3 py-1 text-xs font-semibold text-white dark:bg-teal-500">
              v{badgeVersion} · What&apos;s New
            </span>
            <h2 id="whats-new-title" className="text-xl font-bold text-gray-900 dark:text-white">
              {release.title || "What's new in Watchman"}
            </h2>
          </div>

          <ul className="space-y-4">
            {(release.highlights || []).map((highlight) => {
              const Icon = HIGHLIGHT_ICONS[highlight.icon] || FaShieldAlt;
              return (
                <li key={highlight.id || highlight.title} className="flex items-start gap-3">
                  <span
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-base ${highlight.iconClass || "bg-teal-100 text-teal-700 dark:bg-teal-900/40 dark:text-teal-300"}`}
                  >
                    <Icon aria-hidden />
                  </span>
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold text-gray-900 dark:text-white">
                      {highlight.title}
                    </span>
                    <span className="block text-sm text-gray-500 dark:text-gray-400">
                      {highlight.subtitle}
                    </span>
                  </span>
                </li>
              );
            })}
          </ul>

          <button
            type="button"
            onClick={() => onClose?.()}
            className="w-full rounded-xl bg-teal-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-teal-700 focus:outline-none focus:ring-2 focus:ring-teal-500 focus:ring-offset-2 dark:bg-teal-600 dark:hover:bg-teal-500 dark:focus:ring-offset-gray-800"
          >
            Got it
          </button>
        </div>
      </div>
    </div>
  );
}
