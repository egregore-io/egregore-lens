import { useRef, type ReactNode } from "react";
import { TabMotion } from "@/ui/design/motion/TabMotion";
import { Button } from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import { paneTabShortcutTarget, paneTabStripShortcuts } from "./tabShortcuts";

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
  onClose?: (id: string) => void;
  onSelect: (id: string) => void;
  trailingAction?: ReactNode;
};

export function TabStrip({
  ariaLabel,
  activeId,
  className,
  items,
  onClose,
  onSelect,
  trailingAction,
}: TabStripProps) {
  const strip = useRef<HTMLDivElement>(null);
  const selectedTab = items.find((item) => item.id === activeId);
  return (
    <div
      ref={strip}
      aria-label={ariaLabel}
      className={cn("lens-tab-strip", className)}
      role="tablist"
      {...paneTabStripShortcuts(selectedTab && !selectedTab.disabled ? selectedTab.id : null, onClose)}
    >
      {items.map((item) => {
        const active = item.id === activeId;
        const node = (
          <div
            {...paneTabShortcutTarget(item.disabled ? null : item.id)}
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
      <TabMotion within={strip} stamp={items.map(({ id }) => id).join("\n")} />
    </div>
  );
}
