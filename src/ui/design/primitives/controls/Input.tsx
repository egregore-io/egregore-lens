import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";
import {
  isTextEntryInputType,
  useControlledTextValueRef,
} from "./useControlledTextValueRef";

export interface InputProps extends ComponentPropsWithoutRef<"input"> {
  /** Omit the default `lens-input` styling class when replacing a styled raw input. */
  bare?: boolean;
  /** Reconcile DOM value back into an external draft store on IME end or form reset. */
  onValueReconcile?: (next: string) => void;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    bare,
    className,
    type,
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
  const useRefSync =
    value !== undefined && defaultValue === undefined && isTextEntryInputType(type);
  const synced = useControlledTextValueRef<HTMLInputElement>({
    active: useRefSync,
    value,
    forwardedRef: ref,
    onChange,
    onCompositionStart,
    onCompositionEnd,
    onValueReconcile,
  });
  return (
    <input
      ref={useRefSync ? synced.attachRef : ref}
      className={bare ? className : cn("lens-input", className)}
      type={type}
      {...(useRefSync ? {} : { value, defaultValue })}
      onChange={useRefSync ? synced.handleChange : onChange}
      onCompositionStart={useRefSync ? synced.handleCompositionStart : onCompositionStart}
      onCompositionEnd={useRefSync ? synced.handleCompositionEnd : onCompositionEnd}
      {...props}
    />
  );
});
