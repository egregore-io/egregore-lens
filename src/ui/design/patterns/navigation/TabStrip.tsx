import type { ReactNode } from "react";
import { Button } from "@/ui/design/primitives";
import { cn } from "@/lib/utils";

export type TabStripItem = {
  action?: ReactNode;
  className?: string;
  id: string;
  label: ReactNode;
  disabled?: boolean;
  shellClassName?: string;
  title?: string;
  wrap?: (node: ReactNode) => ReactNode;
};

export type TabStripProps = {
  ariaLabel?: string;
  activeId: string | null;
  className?: string;
  items: TabStripItem[];
  onSelect: (id: string) => void;
  trailingAction?: ReactNode;
};

export function TabStrip({
  ariaLabel,
  activeId,
  className,
  items,
  onSelect,
  trailingAction,
}: TabStripProps) {
  return (
    <div aria-label={ariaLabel} className={cn("lens-tab-strip", className)} role="tablist">
      {items.map((item) => {
        const active = item.id === activeId;
        const node = (
          <div
            className={cn("lens-tab-strip-item", item.shellClassName)}
            data-active={active ? "true" : "false"}
            key={item.id}
          >
            <Button
              aria-selected={active}
              className={item.className}
              data-active={active ? "true" : "false"}
              disabled={item.disabled}
              onClick={() => onSelect(item.id)}
              role="tab"
              title={item.title}
              type="button"
              variant={active ? "primary" : "ghost"}
            >
              {item.label}
            </Button>
            {item.action}
          </div>
        );
        return item.wrap ? item.wrap(node) : node;
      })}
      {trailingAction}
    </div>
  );
}
