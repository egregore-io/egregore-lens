import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/ui/design/primitives";

/**
 * Gives any marker a menu: pressed, it offers to open what it names, and what else can be done
 * with it here. The marker inside keeps its own look, its peek and its own way of opening.
 */
export function MarkerMenu({ name, openLabel = "Open", children, items }: {
  name: string;
  openLabel?: string;
  /** One marker with a button or a link in it. */
  children: ReactNode;
  /** More than Open. Absent: the marker opens as anywhere else. */
  items?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const holder = useRef<HTMLSpanElement>(null);
  const passing = useRef(false);
  const after = useRef(false);
  if (!items) return <span className="ticket-marker">{children}</span>;
  const marker = () => holder.current?.querySelector<HTMLElement>("a, button, [role='button'], [tabindex]") ?? null;
  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild>
      <span ref={holder} className="ticket-marker" role="group" aria-label={name} data-open={open || undefined}
        onPointerDown={(event) => {
          if (event.button === 0) event.preventDefault();
        }}
        onClickCapture={(event: MouseEvent) => {
          if (passing.current || event.altKey || event.ctrlKey || event.metaKey) return;
          event.preventDefault();
          event.stopPropagation();
          setOpen((current) => !current);
        }}>{children}</span>
    </DropdownMenuTrigger>
    <DropdownMenuContent
      align="start"
      onPointerDownOutside={(event) => {
        if (holder.current?.contains(event.target as Node)) event.preventDefault();
      }}
      onCloseAutoFocus={(event) => {
      event.preventDefault();
      const target = marker();
      if (!after.current) {
        target?.focus({ preventScroll: true });
        return;
      }
      after.current = false;
      passing.current = true;
      target?.click();
      passing.current = false;
    }}>
      <DropdownMenuItem onSelect={() => { after.current = true; }}>{openLabel}</DropdownMenuItem>
      <DropdownMenuSeparator />
      {items}
    </DropdownMenuContent>
  </DropdownMenu>;
}
