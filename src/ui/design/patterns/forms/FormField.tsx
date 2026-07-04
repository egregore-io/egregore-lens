import {
  Fragment,
  createElement,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import { cn } from "@/lib/utils";

type FormFieldRoot = "div" | "label" | "section";
type FormFieldLabel = "div" | "label" | "span";
type FormFieldError = "div" | "p" | "span";

type FormFieldLabelProps = HTMLAttributes<HTMLElement> & {
  htmlFor?: string;
};

export interface FormFieldProps
  extends Omit<HTMLAttributes<HTMLElement>, "label"> {
  as?: FormFieldRoot;
  children: ReactNode;
  error?: ReactNode;
  errorAs?: FormFieldError;
  errorClassName?: string;
  errorProps?: HTMLAttributes<HTMLElement>;
  htmlFor?: string;
  label?: ReactNode;
  labelAs?: FormFieldLabel;
  labelClassName?: string;
  labelProps?: FormFieldLabelProps;
}

export function FormField({
  as = "label",
  children,
  className,
  error,
  errorAs = "p",
  errorClassName,
  errorProps,
  label,
  labelAs = "span",
  labelClassName,
  labelProps,
  ...props
}: FormFieldProps) {
  return createElement(
    Fragment,
    null,
    createElement(
      as,
      {
        ...props,
        className: cn("lens-form-field", className),
      },
      label == null
        ? null
        : createElement(
            labelAs,
            {
              ...labelProps,
              className: cn(
                "lens-form-field-label",
                labelClassName,
                labelProps?.className,
              ),
            },
            label,
          ),
      children,
    ),
    error == null
      ? null
      : createElement(
          errorAs,
          {
            ...errorProps,
            className: cn(
              "lens-form-field-error",
              errorClassName,
              errorProps?.className,
            ),
          },
          error,
        ),
  );
}
