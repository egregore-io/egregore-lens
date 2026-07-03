import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { ClickableRow, type ClickableRowProps } from "./ClickableRow";

export type ListItemRowProps = Omit<ClickableRowProps, "children"> & {
  actions?: ReactNode;
  actionsClassName?: string;
  badge?: ReactNode;
  badgeClassName?: string;
  contentClassName?: string;
  icon?: ReactNode;
  iconClassName?: string;
  subtitle?: ReactNode;
  subtitleClassName?: string;
  title: ReactNode;
  titleClassName?: string;
  titleRowClassName?: string;
};

export function ListItemRow({
  actions,
  actionsClassName,
  badge,
  badgeClassName,
  contentClassName,
  icon,
  iconClassName,
  subtitle,
  subtitleClassName,
  title,
  titleClassName,
  titleRowClassName,
  ...rowProps
}: ListItemRowProps) {
  return (
    <ClickableRow {...rowProps}>
      {icon ? <div className={cn(iconClassName)}>{icon}</div> : null}
      <div className={cn(contentClassName)}>
        <div className={cn(titleRowClassName)}>
          <div className={cn(titleClassName)}>{title}</div>
          {badge ? <span className={cn(badgeClassName)}>{badge}</span> : null}
        </div>
        {subtitle ? (
          <div className={cn(subtitleClassName)}>{subtitle}</div>
        ) : null}
      </div>
      {actions ? (
        actionsClassName ? (
          <div className={cn(actionsClassName)}>{actions}</div>
        ) : (
          actions
        )
      ) : null}
    </ClickableRow>
  );
}
