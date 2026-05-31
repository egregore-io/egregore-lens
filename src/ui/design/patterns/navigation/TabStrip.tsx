import type { ReactNode } from "react";
import { Button } from "@/ui/design/primitives";
import { cn } from "@/lib/utils";

export type TabStripItem = {
  id: string;
  label: ReactNode;
  disabled?: boolean;
};

export type TabStripProps = {
  activeId: string | null;
  className?: string;
  items: TabStripItem[];
  onSelect: (id: string) => void;
};

export function TabStrip({
  activeId,
  className,
  items,
  onSelect,
}: TabStripProps) {
  return (
    <div className={cn("lens-tab-strip", className)} role="tablist">
      {items.map((item) => (
        <Button
          aria-selected={item.id === activeId}
          disabled={item.disabled}
          key={item.id}
          onClick={() => onSelect(item.id)}
          role="tab"
          variant={item.id === activeId ? "primary" : "ghost"}
        >
          {item.label}
        </Button>
      ))}
    </div>
  );
}
