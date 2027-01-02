import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import type { ComponentProps, MouseEvent } from "react";
import { Check, ChevronRight, Circle } from "lucide-react";
import { ContextMenu as ContextMenuPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { usePhoneLayout } from "../../utils/phonePeek";
import "../phoneSheet.css";

export function ContextMenu(
  props: ComponentProps<typeof ContextMenuPrimitive.Root>,
) {
  return <ContextMenuPrimitive.Root {...props} />;
}

export function ContextMenuTrigger(
  props: ComponentProps<typeof ContextMenuPrimitive.Trigger>,
) {
  return <ContextMenuPrimitive.Trigger {...props} />;
}

export function ContextMenuGroup(
  props: ComponentProps<typeof ContextMenuPrimitive.Group>,
) {
  return <ContextMenuPrimitive.Group {...props} />;
}

export function ContextMenuPortal(
  props: ComponentProps<typeof ContextMenuPrimitive.Portal>,
) {
  return <ContextMenuPrimitive.Portal {...props} />;
}

export function ContextMenuContent({
  className,
  children,
  collisionPadding = 8,
  onEscapeKeyDown,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.Content>) {
  const phone = usePhoneLayout();
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.Content
        {...useThemeScopeProps()}
        className={cn("lens-menu-content", className)}
        collisionPadding={collisionPadding}
        data-phone-context-menu={phone ? "" : undefined}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event);
          event.stopPropagation();
        }}
        {...props}
      >
        {children}
        {phone && <ContextMenuPrimitive.Item className="lens-menu-item lens-phone-menu-cancel">Cancel</ContextMenuPrimitive.Item>}
      </ContextMenuPrimitive.Content>
    </ContextMenuPrimitive.Portal>
  );
}

export function ContextMenuItem({
  className,
  inset,
  variant = "default",
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.Item> & {
  inset?: boolean;
  variant?: "default" | "destructive";
}) {
  return (
    <ContextMenuPrimitive.Item
      className={cn("lens-menu-item", className)}
      data-inset={inset ? "true" : "false"}
      data-variant={variant}
      {...props}
    />
  );
}

export function ContextMenuCheckboxItem({
  checked,
  children,
  className,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.CheckboxItem>) {
  return (
    <ContextMenuPrimitive.CheckboxItem
      checked={checked}
      className={cn("lens-menu-item lens-menu-check-item", className)}
      {...props}
    >
      <span className="lens-menu-indicator">
        <ContextMenuPrimitive.ItemIndicator>
          <Check size={14} />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.CheckboxItem>
  );
}

export function ContextMenuRadioGroup(
  props: ComponentProps<typeof ContextMenuPrimitive.RadioGroup>,
) {
  return <ContextMenuPrimitive.RadioGroup {...props} />;
}

export function ContextMenuRadioItem({
  children,
  className,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.RadioItem>) {
  return (
    <ContextMenuPrimitive.RadioItem
      className={cn("lens-menu-item lens-menu-check-item", className)}
      {...props}
    >
      <span className="lens-menu-indicator">
        <ContextMenuPrimitive.ItemIndicator>
          <Circle size={8} fill="currentColor" />
        </ContextMenuPrimitive.ItemIndicator>
      </span>
      {children}
    </ContextMenuPrimitive.RadioItem>
  );
}

export function ContextMenuLabel({
  className,
  inset,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.Label> & {
  inset?: boolean;
}) {
  return (
    <ContextMenuPrimitive.Label
      className={cn("lens-menu-label", className)}
      data-inset={inset ? "true" : "false"}
      {...props}
    />
  );
}

export function ContextMenuSeparator({
  className,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.Separator>) {
  return (
    <ContextMenuPrimitive.Separator
      className={cn("lens-menu-separator", className)}
      {...props}
    />
  );
}

export function ContextMenuShortcut({
  className,
  ...props
}: ComponentProps<"span">) {
  return <span className={cn("lens-menu-shortcut", className)} {...props} />;
}

export function ContextMenuSub(
  props: ComponentProps<typeof ContextMenuPrimitive.Sub>,
) {
  return <ContextMenuPrimitive.Sub {...props} />;
}

export function ContextMenuSubTrigger({
  children,
  className,
  inset,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.SubTrigger> & {
  inset?: boolean;
}) {
  return (
    <ContextMenuPrimitive.SubTrigger
      className={cn("lens-menu-item lens-menu-sub-trigger", className)}
      data-inset={inset ? "true" : "false"}
      {...props}
    >
      {children}
      <ChevronRight className="lens-menu-sub-icon" size={14} />
    </ContextMenuPrimitive.SubTrigger>
  );
}

export function ContextMenuSubContent({
  className,
  collisionPadding = 8,
  onEscapeKeyDown,
  ...props
}: ComponentProps<typeof ContextMenuPrimitive.SubContent>) {
  return (
    <ContextMenuPrimitive.Portal>
      <ContextMenuPrimitive.SubContent
        {...useThemeScopeProps()}
        className={cn("lens-menu-content", className)}
        collisionPadding={collisionPadding}
        onEscapeKeyDown={(event) => {
          onEscapeKeyDown?.(event);
          event.stopPropagation();
        }}
        {...props}
      />
    </ContextMenuPrimitive.Portal>
  );
}

type OpenActions = {
  onOpen?: () => void;
  onOpenInRail?: () => void;
  onOpenTab?: () => void;
};

export function useOpenMenuActions({ onOpen, onOpenInRail, onOpenTab }: OpenActions) {
  const phone = usePhoneLayout();
  return [
    { label: "Open", run: onOpen },
    { label: "Open in rail", run: phone ? undefined : onOpenInRail },
    { label: "Open tab", run: phone ? undefined : onOpenTab },
  ].filter((action): action is { label: string; run: () => void } => !!action.run);
}

export function OpenMenuItems(props: OpenActions) {
  const actions = useOpenMenuActions(props);
  if (!actions.length) return null;
  return (
    <>
      {actions.map(({ label, run }) => (
        <ContextMenuItem key={label} onSelect={run}>{label}</ContextMenuItem>
      ))}
      <ContextMenuSeparator />
    </>
  );
}

export function openButtonHandlers(onOpen: () => void, onOpenTab?: () => void) {
  return {
    onClick(event: MouseEvent) {
      if (onOpenTab && (event.ctrlKey || event.metaKey)) onOpenTab();
      else onOpen();
    },
    onAuxClick(event: MouseEvent) {
      if (!onOpenTab || event.button !== 1) return;
      event.preventDefault();
      onOpenTab();
    },
  };
}
