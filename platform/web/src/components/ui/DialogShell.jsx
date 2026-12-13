import { useEffect, useId, useRef } from "react";

/**
 * Shared modal shell: backdrop, Escape dismissal, focus trap/restore.
 * Styling mirrors the existing Watchman dialogs (PermissionsPrimerModal,
 * CancelItemDialog): bottom sheet on mobile, centred card on sm+, dark mode.
 */
export default function DialogShell({ open, title, description, onCancel, children }) {
  const panelRef = useRef(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const previouslyFocused = document.activeElement;
    const panel = panelRef.current;
    const focusables = () =>
      panel
        ? Array.from(
            panel.querySelectorAll(
              'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
            )
          ).filter((el) => el.offsetParent !== null || el === document.activeElement)
        : [];
    // Initial focus goes to the first control unless a child auto-focused one.
    const timer = window.setTimeout(() => {
      if (document.activeElement === document.body || !document.activeElement || panel?.contains(document.activeElement) === false) {
        focusables()[0]?.focus();
      }
    }, 0);
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onCancel?.();
        return;
      }
      if (e.key === "Tab") {
        const items = focusables();
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("keydown", onKeyDown, true);
      if (previouslyFocused && typeof previouslyFocused.focus === "function") {
        previouslyFocused.focus();
      }
    };
  }, [open, onCancel]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[100] flex items-end justify-center bg-black/50 p-4 backdrop-blur-sm sm:items-center sm:p-6"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel?.();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        className="w-full max-w-md rounded-2xl border border-gray-200 bg-white p-4 shadow-2xl dark:border-gray-600 dark:bg-gray-900 sm:p-5"
      >
        {title ? (
          <h2 id={titleId} className="text-base font-semibold text-gray-900 dark:text-white">
            {title}
          </h2>
        ) : null}
        {description ? (
          <p id={descId} className="mt-2 text-sm text-gray-600 dark:text-gray-300">
            {description}
          </p>
        ) : null}
        {children}
      </div>
    </div>
  );
}
