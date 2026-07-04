import type { HTMLAttributes, ReactNode } from "react";

type SurfaceTitleBarTag = "div" | "header";
type SurfaceTitleTag = "div" | "span";
type DataAttributes = {
  [key: `data-${string}`]: string | boolean | undefined;
};

type SurfaceTitleElementProps = Omit<
  HTMLAttributes<HTMLElement>,
  "children" | "className" | "title"
> &
  DataAttributes;

export type SurfaceTitleBarProps = Omit<
  HTMLAttributes<HTMLElement>,
  "children" | "title"
> & {
  actions?: ReactNode;
  actionsClassName?: string;
  as?: SurfaceTitleBarTag;
  spacer?: boolean;
  spacerClassName?: string;
  titleAs?: SurfaceTitleTag;
  titleClassName?: string;
  titleContent?: ReactNode;
  titleProps?: SurfaceTitleElementProps;
  titleText?: string;
};

export function SurfaceTitleBar({
  actions,
  actionsClassName,
  as: Bar = "header",
  spacer = false,
  spacerClassName,
  titleAs: Title = "span",
  titleClassName,
  titleContent,
  titleProps,
  titleText,
  ...barProps
}: SurfaceTitleBarProps) {
  return (
    <Bar {...barProps}>
      {spacer ? (
        <span className={spacerClassName} aria-hidden="true" />
      ) : titleContent !== undefined ? (
        <Title className={titleClassName} title={titleText} {...titleProps}>
          {titleContent}
        </Title>
      ) : null}
      {actions !== undefined && actions !== null ? (
        <div className={actionsClassName}>{actions}</div>
      ) : null}
    </Bar>
  );
}
