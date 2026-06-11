import {
  dismissToast,
  runToastAction,
  useToasts,
} from "@/stores/toasts";
import {
  Toast,
  ToastAction,
  ToastDismiss,
  ToastViewport,
} from "@/ui/design/patterns";

export function ToastHost() {
  const toasts = useToasts();
  if (toasts.length === 0) return null;
  return (
    <ToastViewport>
      {toasts.map((entry) => (
        <Toast key={entry.id} tone={entry.kind}>
          <span className="u-min-w-0 u-flex-1 u-truncate">{entry.message}</span>
          {entry.actionLabel ? (
            <ToastAction
              label={entry.actionLabel}
              onClick={() => runToastAction(entry.id)}
            />
          ) : null}
          <ToastDismiss
            onClick={() => dismissToast(entry.id, { expire: true })}
          />
        </Toast>
      ))}
    </ToastViewport>
  );
}
