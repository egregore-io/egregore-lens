import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";
import { useControlledTextValueRef } from "./useControlledTextValueRef";

export interface TextareaProps extends ComponentPropsWithoutRef<"textarea"> {
  /** Omit the default `lens-input` styling class when replacing a styled raw textarea. */
  bare?: boolean;
  /** Reconcile DOM value back into an external draft store on IME end or form reset. */
  onValueReconcile?: (next: string) => void;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  function Textarea(
    {
      bare,
      className,
      value,
      defaultValue,
      onChange,
      onCompositionStart,
      onCompositionEnd,
      onValueReconcile,
      ...props
    },
    ref,
  ) {
    const useRefSync = value !== undefined && defaultValue === undefined;
    const synced = useControlledTextValueRef<HTMLTextAreaElement>({
      active: useRefSync,
      value,
      forwardedRef: ref,
      onChange,
      onCompositionStart,
      onCompositionEnd,
      onValueReconcile,
    });
    return (
      <textarea
        ref={useRefSync ? synced.attachRef : ref}
        className={bare ? className : cn("lens-input", className)}
        {...(useRefSync ? {} : { value, defaultValue })}
        onChange={useRefSync ? synced.handleChange : onChange}
        onCompositionStart={useRefSync ? synced.handleCompositionStart : onCompositionStart}
        onCompositionEnd={useRefSync ? synced.handleCompositionEnd : onCompositionEnd}
        {...props}
      />
    );
  },
);
