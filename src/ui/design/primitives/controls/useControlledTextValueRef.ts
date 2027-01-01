import {
  useCallback,
  useLayoutEffect,
  useRef,
  type ChangeEventHandler,
  type CompositionEventHandler,
  type ForwardedRef,
  type MutableRefObject,
} from "react";

const TEXT_ENTRY_INPUT_TYPES = new Set(["text", "search", "email", "url", "tel"]);

/** Only plain text-entry inputs opt out of React's defaultValue write. */
export function isTextEntryInputType(type: string | undefined): boolean {
  if (!type) return true;
  return TEXT_ENTRY_INPUT_TYPES.has(type.toLowerCase());
}

type TextControl = HTMLTextAreaElement | HTMLInputElement;

function assignRef<T>(ref: ForwardedRef<T>, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as MutableRefObject<T | null>).current = value;
}

/**
 * Keeps controlled text fields synchronized via ref + useLayoutEffect instead
 * of passing `value` to React, preventing React's per-keystroke
 * `node.defaultValue` mutation and Blink `:has()` invalidations.
 */
export function useControlledTextValueRef<T extends TextControl>({
  active,
  value,
  forwardedRef,
  onChange,
  onCompositionStart,
  onCompositionEnd,
  onValueReconcile,
}: {
  active: boolean;
  value: string | number | readonly string[] | undefined;
  forwardedRef: ForwardedRef<T>;
  onChange?: ChangeEventHandler<T>;
  onCompositionStart?: CompositionEventHandler<T>;
  onCompositionEnd?: CompositionEventHandler<T>;
  onValueReconcile?: (next: string) => void;
}) {
  const strValue = value == null ? "" : String(value);
  const nodeRef = useRef<T | null>(null);
  const composingRef = useRef(false);
  const syncedValueRef = useRef(strValue);
  const latestValueRef = useRef(strValue);
  latestValueRef.current = strValue;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onReconcileRef = useRef(onValueReconcile);
  onReconcileRef.current = onValueReconcile;
  const resetCleanupRef = useRef<(() => void) | null>(null);
  const assignedRefRef = useRef<ForwardedRef<T>>(null);
  const editEpochRef = useRef(0);

  const syncNodeValue = useCallback(() => {
    if (!active) return;
    const node = nodeRef.current;
    const target = latestValueRef.current;
    const cleared = target === "" && syncedValueRef.current !== "";
    syncedValueRef.current = target;
    if (!node || node.value === target) return;
    if (composingRef.current) {
      // A phone keyboard keeps the last typed word composing, also while Send
      // is tapped. Emptying the field is the owner's word and ends the
      // composition; left alone, its end would hand the sent text back.
      if (!cleared) return;
      composingRef.current = false;
    }
    const focused = typeof document !== "undefined" && document.activeElement === node;
    const prevLen = node.value.length;
    const start = focused ? node.selectionStart : null;
    const end = focused ? node.selectionEnd : null;
    const dir = focused ? node.selectionDirection : "none";
    node.value = target;
    if (focused && start !== null && end !== null && end < prevLen) {
      node.setSelectionRange(
        Math.min(start, target.length),
        Math.min(end, target.length),
        dir ?? "none",
      );
    }
  }, [active]);

  const attachRef = useCallback((node: T | null) => {
    resetCleanupRef.current?.();
    resetCleanupRef.current = null;
    if (nodeRef.current !== node) {
      composingRef.current = false;
    }
    nodeRef.current = node;
    assignRef(assignedRefRef.current, node);
    if (!active || !node) return;
    if (node.value !== latestValueRef.current) {
      node.value = latestValueRef.current;
    }
    const form = node.form;
    if (form) {
      const onReset = (event: Event) => {
        editEpochRef.current += 1;
        queueMicrotask(() => {
          if (event.defaultPrevented || nodeRef.current !== node) return;
          if (node.value !== latestValueRef.current) {
            if (onReconcileRef.current) {
              onReconcileRef.current(node.value);
            } else {
              node.value = latestValueRef.current;
            }
          }
        });
      };
      form.addEventListener("reset", onReset);
      resetCleanupRef.current = () => form.removeEventListener("reset", onReset);
    }
  }, [active]);

  useLayoutEffect(() => {
    const prev = assignedRefRef.current;
    if (prev !== forwardedRef) {
      if (prev) assignRef(prev, null);
      assignedRefRef.current = forwardedRef;
      if (nodeRef.current) assignRef(forwardedRef, nodeRef.current);
    }
  }, [forwardedRef]);

  useLayoutEffect(() => {
    syncNodeValue();
  });

  const handleChange: ChangeEventHandler<T> = useCallback((event) => {
    if (active && event.currentTarget !== nodeRef.current) return;
    onChange?.(event);
    if (active) {
      const epoch = ++editEpochRef.current;
      // Reconcile rejected or normalized edits even when the prop value stays identical.
      queueMicrotask(() => {
        if (editEpochRef.current === epoch) syncNodeValue();
      });
    }
  }, [active, onChange, syncNodeValue]);

  const handleCompositionStart: CompositionEventHandler<T> = useCallback((event) => {
    if (active && event.currentTarget !== nodeRef.current) return;
    editEpochRef.current += 1;
    composingRef.current = true;
    onCompositionStart?.(event);
  }, [active, onCompositionStart]);

  const handleCompositionEnd: CompositionEventHandler<T> = useCallback((event) => {
    if (active && event.currentTarget !== nodeRef.current) return;
    composingRef.current = false;
    onCompositionEnd?.(event);
    if (active && event.currentTarget.value !== latestValueRef.current) {
      if (onReconcileRef.current) {
        onReconcileRef.current(event.currentTarget.value);
      } else if (onChangeRef.current) {
        // Preserve final IME text through the caller's onChange handler even without a trailing change event.
        onChangeRef.current(event as unknown as Parameters<ChangeEventHandler<T>>[0]);
      }
      const epoch = ++editEpochRef.current;
      queueMicrotask(() => {
        if (editEpochRef.current === epoch) syncNodeValue();
      });
    }
  }, [active, onCompositionEnd, syncNodeValue]);

  return {
    attachRef,
    handleChange,
    handleCompositionStart,
    handleCompositionEnd,
  };
}
