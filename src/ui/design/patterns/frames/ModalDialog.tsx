import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { X } from "lucide-react";
import type {
  FormHTMLAttributes,
  HTMLAttributes,
  KeyboardEvent as ReactKeyboardEvent,
  ReactNode,
  Ref,
} from "react";
import { useEffect, useId, useRef, useState } from "react";
import { bindModalEscapeDismissal, topManagedOverlay } from "@/lib/modalEscape";
import { cn } from "@/lib/utils";
import { IconButton } from "../../primitives";
import { useSettingsLook } from "../settingRows/settingsLook";
import "./dialogFrame.css";

type DataAttributes = {
  [key: `data-${string}`]: string | number | boolean | undefined;
};

export type ModalDialogProps = {
  open?: boolean;
  /** False where a host draws what lies behind, and takes Escape and the focus. */
  overlay?: boolean;
  /** Where it stands on a wide window. On a phone every one comes from the bottom. */
  placement?: "center" | "top" | "side" | "sheet";
  /** `shows`: something to read or look at, on the ground of a pane. Without it the window asks, and lies on a raised ground. */
  kind?: "shows";
  /** `large` is for something to read or look at, not for a question. */
  size?: "large";
  /** `own`: the content brings its head, its margins and its scrolling. */
  layout?: "own";
  /** Names the window in the log of presses. The look comes from the frame. */
  overlayClassName?: string;
  /** For the size of the window and the arrangement of its content. */
  panelClassName?: string;
  bodyClassName?: string;
  /** In place of the frame's own head. */
  header?: ReactNode;
  title?: ReactNode;
  titleId?: string;
  /** Its name for a screen reader, where that is not the title. */
  ariaLabel?: string;
  /** What the window says, under its title. */
  note?: ReactNode;
  /** Keys beside the close key. */
  tools?: ReactNode;
  /** A line drawing in the corner, where there is something to choose. */
  drawing?: ReactNode;
  children?: ReactNode;
  /** The keys. One of them may be `primary`; what takes something away is `destructive`. */
  footer?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  /** Where the focus goes afterwards, when that is not what had it before. */
  returnFocusTo?: HTMLElement | null;
  closeOnOverlayMouseDown?: boolean;
  /** False while only its own keys may end what the window is doing. */
  closeOnEscape?: boolean;
  overlayProps?: HTMLAttributes<HTMLDivElement> & DataAttributes;
  panelProps?: HTMLAttributes<HTMLElement> & DataAttributes & { ref?: Ref<HTMLElement> };
  formProps?: FormHTMLAttributes<HTMLFormElement>;
};

/** Where the focus of each open window goes afterwards, for a window that takes its place. */
const origins = new WeakMap<Element, HTMLElement | null>();

/** What has the focus now, and what to use when that goes away with its menu or window. */
function focused(): { focus: HTMLElement | null; origin: HTMLElement | null } {
  const active = typeof document === "undefined" ? null : document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return { focus: null, origin: null };
  const menu = active.closest('[role="menu"]')?.getAttribute("aria-labelledby");
  if (menu) return { focus: null, origin: document.getElementById(menu) };
  const frame = active.closest(".lens-dialog-frame-overlay");
  return { focus: active, origin: frame ? origins.get(frame) ?? null : null };
}

/** The one frame of every dialog window: ground, edge, head, keys, focus and Escape. */
export function ModalDialog({
  open = true,
  overlay = true,
  placement = "center",
  kind,
  size,
  layout,
  overlayClassName,
  panelClassName,
  bodyClassName,
  header,
  title,
  titleId,
  ariaLabel,
  note,
  tools,
  drawing,
  children,
  footer,
  onClose,
  closeLabel = "Close",
  closeDisabled = false,
  returnFocusTo,
  closeOnOverlayMouseDown = false,
  closeOnEscape = true,
  overlayProps,
  panelProps,
  formProps,
}: ModalDialogProps) {
  const generatedTitleId = useId();
  const theme = useThemeScopeProps();
  const settings = useSettingsLook();
  const [before, setBefore] = useState<{ open: boolean; focus: HTMLElement | null; origin: HTMLElement | null; over: string | null }>({ open: false, focus: null, origin: null, over: null });
  if (before.open !== open) setBefore({ open, ...(open ? focused() : { focus: null, origin: null }), over: topManagedOverlay() });
  const back = () => [returnFocusTo, before.focus, before.origin].find((target) => target?.isConnected && target !== document.body) ?? null;
  const close = useRef<() => void>(() => {});
  close.current = () => { if (!closeDisabled) onClose?.(); };
  const escape = useRef<() => void>(() => {});
  escape.current = () => { if (closeOnEscape) close.current(); };
  const holdsEscape = open && overlay;
  useEffect(() => holdsEscape ? bindModalEscapeDismissal(() => escape.current()) : undefined, [holdsEscape]);
  if (!open) return null;

  const resolvedTitleId = title ? (titleId ?? generatedTitleId) : titleId;
  const labelledBy = ariaLabel ? undefined : resolvedTitleId ?? panelProps?.["aria-labelledby"];
  const label = ariaLabel ?? panelProps?.["aria-label"];

  const head = header ?? (title || tools || onClose ? (
    <div className="lens-dialog-frame-head">
      {title ? <h2 id={resolvedTitleId}>{title}</h2> : <span />}
      {tools}
      {onClose ? (
        <IconButton
          type="button"
          aria-label={closeLabel}
          variant="ghost"
          size="icon"
          className="lens-dialog-frame-close"
          disabled={closeDisabled}
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </IconButton>
      ) : null}
    </div>
  ) : null);

  const panelContent = layout === "own" ? <>{head}{children}{footer}</> : (
    <>
      {drawing ? <div className="lens-dialog-frame-drawing" aria-hidden="true">{drawing}</div> : null}
      {head}
      {note ? <p className="lens-dialog-frame-note">{note}</p> : null}
      {children ? <div className={cn("lens-dialog-frame-body", bodyClassName)}>{children}</div> : null}
      {footer ? <div className="lens-dialog-frame-foot">{footer}</div> : null}
    </>
  );

  const shared = {
    ...theme,
    "data-placement": placement,
    "data-kind": kind,
    "data-size": size,
    "data-layout": layout,
    role: "dialog",
    tabIndex: -1,
    "aria-modal": true,
    "aria-labelledby": labelledBy,
    "aria-label": labelledBy ? undefined : label,
    className: cn("lens-dialog-frame", settings && "lens-set", panelClassName, panelProps?.className, formProps?.className),
  } as const;
  const panel = formProps
    ? <form {...formProps} {...shared}>{panelContent}</form>
    : <section {...panelProps} {...shared}>{panelContent}</section>;

  if (!overlay && returnFocusTo === undefined) return panel;
  const scopedPanel = (
    <FocusScope asChild trapped loop onMountAutoFocus={(event) => {
      // Where nothing inside asks for the focus the window has it, and no key looks chosen.
      event.preventDefault();
      (event.target as HTMLElement).focus({ preventScroll: true });
    }} onUnmountAutoFocus={(event) => {
      const now = document.activeElement;
      // Something the window's action opened has the focus already.
      if (returnFocusTo === undefined && now && now !== document.body && now.isConnected) return event.preventDefault();
      const target = back();
      if (!target) return;
      event.preventDefault();
      target.focus({ preventScroll: true });
    }}>
      {panel}
    </FocusScope>
  );
  if (!overlay) return scopedPanel;

  return (
    <div
      {...overlayProps}
      ref={(overlay) => { if (overlay) origins.set(overlay, returnFocusTo ?? (before.origin?.isConnected ? before.origin : before.focus)); }}
      data-placement={placement}
      className={cn("lens-dialog-frame-overlay", overlayClassName, overlayProps?.className)}
      onKeyDown={(event: ReactKeyboardEvent<HTMLDivElement>) => {
        overlayProps?.onKeyDown?.(event);
        if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
        // A host overlay that opened later lies above this window and has the key.
        if (topManagedOverlay() !== before.over) return;
        event.preventDefault();
        event.stopPropagation();
        escape.current();
      }}
      onMouseDown={(event) => {
        overlayProps?.onMouseDown?.(event);
        if (closeOnOverlayMouseDown && event.target === event.currentTarget) close.current();
      }}
    >
      {scopedPanel}
    </div>
  );
}
