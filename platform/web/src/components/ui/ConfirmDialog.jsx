import { useCallback, useEffect, useRef, useState } from "react";
import DialogShell from "./DialogShell";
import Button from "./Button";

function normalize(options) {
  if (typeof options === "string") return { message: options };
  return options || {};
}

/**
 * Accessible replacement for window.confirm.
 * Declarative: <ConfirmDialog open title message destructive onConfirm onCancel />
 * Imperative:  const [confirm, dialog] = useConfirmDialog();
 *              if (!(await confirm({ message, destructive: true }))) return;
 *              // render {dialog} once in the component tree.
 */
export default function ConfirmDialog({
  open,
  title = "Please confirm",
  message,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}) {
  const handleCancel = useCallback(() => {
    if (!busy) onCancel?.();
  }, [busy, onCancel]);

  return (
    <DialogShell open={open} title={title} description={message} onCancel={handleCancel}>
      <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end sm:gap-3">
        <Button
          variant="secondary"
          onClick={handleCancel}
          disabled={busy}
          autoFocus={destructive}
        >
          {cancelLabel}
        </Button>
        <Button
          variant={destructive ? "danger" : "primary"}
          onClick={() => onConfirm?.()}
          loading={busy}
          autoFocus={!destructive}
        >
          {confirmLabel}
        </Button>
      </div>
    </DialogShell>
  );
}

export function useConfirmDialog() {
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
      resolve?.(false);
    };
  }, []);

  const confirm = useCallback(
    (opts) => {
      // Replace any pending dialog rather than stacking resolvers.
      resolverRef.current?.(false);
      setOptions(normalize(opts));
      return new Promise((resolve) => {
        resolverRef.current = resolve;
      });
    },
    []
  );

  const dialog = (
    <ConfirmDialog
      open={options !== null}
      {...(options || {})}
      onConfirm={() => settle(true)}
      onCancel={() => settle(false)}
    />
  );

  return [confirm, dialog];
}
