import { useCallback, useEffect, useId, useRef, useState } from "react";
import DialogShell from "./DialogShell";
import Button from "./Button";

function normalize(options, defaultValue) {
  if (typeof options === "string") {
    return { label: options, initialValue: defaultValue ?? "" };
  }
  const opts = options || {};
  return {
    ...opts,
    label: opts.label || opts.title || opts.message || "Please enter a value",
    initialValue: opts.initialValue ?? defaultValue ?? "",
  };
}

/**
 * Accessible replacement for window.prompt.
 * Declarative: <PromptDialog open label initialValue onSubmit onCancel />
 * Imperative:  const [promptFor, dialog] = usePromptDialog();
 *              const reason = await promptFor("Reason (optional):", "");
 *              if (reason === null) return; // cancelled, mirrors window.prompt
 *              // render {dialog} once in the component tree.
 */
export default function PromptDialog({
  open,
  title,
  label = "Please enter a value",
  initialValue = "",
  placeholder = "",
  confirmLabel = "Submit",
  cancelLabel = "Cancel",
  required = false,
  multiline = false,
  destructive = false,
  busy = false,
  onSubmit,
  onCancel,
}) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState("");
  const inputId = useId();
  const errorId = useId();

  useEffect(() => {
    if (open) {
      setValue(initialValue ?? "");
      setError("");
    }
  }, [open, initialValue]);

  const handleCancel = useCallback(() => {
    if (!busy) onCancel?.();
  }, [busy, onCancel]);

  const handleSubmit = (e) => {
    e.preventDefault();
    if (required && !value.trim()) {
      setError("Please enter a value.");
      return;
    }
    onSubmit?.(value);
  };

  const fieldClass =
    "mt-1 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 shadow-sm placeholder:text-gray-400 focus:border-teal-600 focus:outline-none focus:ring-2 focus:ring-teal-600/30 dark:border-gray-600 dark:bg-gray-800 dark:text-white";

  return (
    <DialogShell open={open} title={title} onCancel={handleCancel}>
      <form onSubmit={handleSubmit} noValidate={false}>
        <label htmlFor={inputId} className="mt-3 block text-sm font-medium text-gray-800 dark:text-gray-100">
          {label}
          {multiline ? (
            <textarea
              id={inputId}
              rows={3}
              value={value}
              placeholder={placeholder}
              disabled={busy}
              autoFocus
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(e) => setValue(e.target.value)}
              className={`${fieldClass} resize-y`}
            />
          ) : (
            <input
              id={inputId}
              type="text"
              value={value}
              placeholder={placeholder}
              disabled={busy}
              autoFocus
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              onChange={(e) => setValue(e.target.value)}
              className={fieldClass}
            />
          )}
        </label>
        {error ? (
          <p id={errorId} role="alert" className="mt-1 text-sm text-red-600 dark:text-red-400">
            {error}
          </p>
        ) : null}
        <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end sm:gap-3">
          <Button variant="secondary" onClick={handleCancel} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={destructive ? "danger" : "primary"} type="submit" loading={busy}>
            {confirmLabel}
          </Button>
        </div>
      </form>
    </DialogShell>
  );
}

export function usePromptDialog() {
  const [options, setOptions] = useState(null);
  const resolverRef = useRef(null);

  const settle = useCallback((value) => {
    const resolve = resolverRef.current;
    resolverRef.current = null;
    setOptions(null);
    resolve?.(value);
  }, []);

  useEffect(() => {
    return () => {
      const resolve = resolverRef.current;
      resolverRef.current = null;
      resolve?.(null);
    };
  }, []);

  const promptFor = useCallback((optionsOrLabel, defaultValue) => {
    resolverRef.current?.(null);
    setOptions(normalize(optionsOrLabel, defaultValue));
    return new Promise((resolve) => {
      resolverRef.current = resolve;
    });
  }, []);

  const dialog = (
    <PromptDialog
      open={options !== null}
      {...(options || {})}
      onSubmit={(value) => settle(value)}
      onCancel={() => settle(null)}
    />
  );

  return [promptFor, dialog];
}
