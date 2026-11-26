import {
  forwardRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
} from "react";
import { cn } from "@/lib/utils";
import { ClickableRow, type ClickableRowProps } from "./ClickableRow";
import "./styledRows.css";
import "./widgetPresentation.css";

type RowAppearance = { selected?: boolean; density?: "compact" | "normal" };
export type StyledRowProps = RowAppearance &
  (
    | ({ as?: "div" } & ClickableRowProps)
    | ({ as: "button" } & ButtonHTMLAttributes<HTMLButtonElement>)
  );

export function StyledRow({
  selected,
  density = "normal",
  className,
  ...props
}: StyledRowProps) {
  const appearance = {
    className: cn("lens-styled-row", className),
    "data-selected": selected || undefined,
    "data-density": density,
  };
  if (props.as === "button") {
    const { as: _as, type = "button", ...buttonProps } = props;
    return <button type={type} {...buttonProps} {...appearance} />;
  }
  const { as: _as, ...divProps } = props;
  return <ClickableRow {...divProps} {...appearance} />;
}

export type TicketPresenterProps = HTMLAttributes<HTMLDivElement> & {
  variant: "row" | "card";
  selected?: boolean;
};

/** Callers own activation, drag, nested buttons and column layout. */
export const TicketPresenter = forwardRef<HTMLDivElement, TicketPresenterProps>(
  function TicketPresenter({ variant, selected, className, ...props }, ref) {
    return (
      <div
        {...props}
        ref={ref}
        className={cn("lens-ticket-presenter", className)}
        data-variant={variant}
        data-selected={selected || undefined}
      />
    );
  },
);
