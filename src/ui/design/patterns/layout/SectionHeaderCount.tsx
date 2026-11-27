import "./widgetPresentation.css";
import { createElement, type HTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils";

type SectionHeaderRoot = "div" | "header" | "section";
type SectionHeaderText = "div" | "h1" | "h2" | "h3" | "p" | "span";

export interface SectionHeaderCountProps
  extends Omit<HTMLAttributes<HTMLElement>, "title"> {
  as?: SectionHeaderRoot;
  count: ReactNode;
  countAs?: SectionHeaderText;
  countClassName?: string;
  leading?: ReactNode;
  leadingClassName?: string;
  title: ReactNode;
  titleAs?: SectionHeaderText;
  titleClassName?: string;
  variant?: "default" | "widget";
}

export function SectionHeaderCount({
  as = "div",
  children,
  className,
  count,
  countAs = "span",
  countClassName,
  leading,
  leadingClassName,
  title,
  titleAs = "span",
  titleClassName,
  variant = "default",
  ...props
}: SectionHeaderCountProps) {
  return createElement(
    as,
    {
      className: cn("lens-section-header-count", className),
      "data-variant": variant,
      ...props,
    },
    leading == null
      ? null
      : leadingClassName
        ? createElement("span", { className: leadingClassName }, leading)
        : leading,
    createElement(
      titleAs,
      { className: cn("lens-section-header-count-title", titleClassName) },
      title,
    ),
    count == null
      ? null
      : createElement(
          countAs,
          { className: cn("lens-section-header-count-value", countClassName) },
          count,
        ),
    children,
  );
}
