import { useThemeScopeProps } from "@/ui/design/ThemeScope";
import { FocusScope } from "@radix-ui/react-focus-scope";
import { X } from "lucide-react";
import type {
  FormHTMLAttributes,
  HTMLAttributes,
  ReactNode,
  Ref,
} from "react";
import { useId } from "react";
import { cn } from "@/lib/utils";
import { IconButton } from "../../primitives";

type DataAttributes = {
  [key: `data-${string}`]: string | number | boolean | undefined;
};

export type ModalDialogProps = {
  open?: boolean;
  overlay?: boolean;
  overlayClassName?: string;
  panelClassName?: string;
  titlebarClassName?: string;
  titleClassName?: string;
  bodyClassName?: string;
  footerClassName?: string;
  header?: ReactNode;
  title?: ReactNode;
  titleId?: string;
  ariaLabel?: string;
  children: ReactNode;
  footer?: ReactNode;
  onClose?: () => void;
  closeLabel?: string;
  closeDisabled?: boolean;
  /** A dialog opened from a menu traps focus and returns it to the surviving trigger. */
  returnFocusTo?: HTMLElement | null;
  closeButtonClassName?: string;
  closeIconClassName?: string;
  closeOnOverlayMouseDown?: boolean;
  overlayProps?: HTMLAttributes<HTMLDivElement> & DataAttributes;
  panelProps?: HTMLAttributes<HTMLElement> & DataAttributes & { ref?: Ref<HTMLElement> };
  formProps?: FormHTMLAttributes<HTMLFormElement>;
};

export function ModalDialog({
  open = true,
  overlay = true,
  overlayClassName,
  panelClassName,
  titlebarClassName,
  titleClassName,
  bodyClassName,
  footerClassName,
  header,
  title,
  titleId,
  ariaLabel,
  children,
  footer,
  onClose,
  closeLabel = "Close",
  closeDisabled = false,
  returnFocusTo,
  closeButtonClassName,
  closeIconClassName,
  closeOnOverlayMouseDown = false,
  overlayProps,
  panelProps,
  formProps,
  placement,
}: ModalDialogProps & { placement?: "center" | "sheet" }) {
  const generatedTitleId = useId();
  const theme = useThemeScopeProps();
  if (!open) return null;

  const resolvedTitleId = title ? (titleId ?? generatedTitleId) : titleId;
  const labelledBy = resolvedTitleId ?? panelProps?.["aria-labelledby"];
  const label = ariaLabel ?? panelProps?.["aria-label"];

  const titlebar = header ?? (
    title || onClose ? (
      <div className={cn("lens-modal-titlebar", titlebarClassName)}>
        {title ? (
          <h2 id={resolvedTitleId} className={titleClassName}>
            {title}
          </h2>
        ) : (
          <span />
        )}
        {onClose ? (
          <IconButton
            type="button"
            aria-label={closeLabel}
            variant="ghost"
            size="icon-sm"
            className={closeButtonClassName}
            disabled={closeDisabled}
            onClick={onClose}
          >
            <X className={closeIconClassName} />
          </IconButton>
        ) : null}
      </div>
    ) : null
  );

  const panelContent = (
    <>
      {titlebar}
      {bodyClassName ? <div className={bodyClassName}>{children}</div> : children}
      {footer ? <div className={footerClassName}>{footer}</div> : null}
    </>
  );

  const panelClass = cn(
    placement ? "lens-dialog-frame" : "lens-modal-panel",
    panelClassName,
    panelProps?.className,
    formProps?.className,
  );

  const panel = formProps ? (
    <form
      {...theme}
      {...formProps}
      {...(placement && { "data-placement": placement })}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : label}
      className={panelClass}
    >
      {panelContent}
    </form>
  ) : (
    <section
      {...theme}
      {...panelProps}
      {...(placement && { "data-placement": placement })}
      role="dialog"
      aria-modal="true"
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : label}
      className={panelClass}
    >
      {panelContent}
    </section>
  );

  const scopedPanel = returnFocusTo === undefined ? panel : (
    <FocusScope asChild trapped loop onUnmountAutoFocus={(event) => {
      if (returnFocusTo?.isConnected) {
        event.preventDefault();
        returnFocusTo.focus({ preventScroll: true });
      }
    }}>
      {panel}
    </FocusScope>
  );
  if (!overlay) return scopedPanel;

  return (
    <div
      {...overlayProps}
      {...(placement && { "data-placement": placement })}
      className={cn(placement ? "lens-dialog-frame-overlay" : "lens-modal-overlay", overlayClassName, overlayProps?.className)}
      onMouseDown={(event) => {
        overlayProps?.onMouseDown?.(event);
        if (
          closeOnOverlayMouseDown &&
          onClose &&
          event.target === event.currentTarget
        ) {
          onClose();
        }
      }}
    >
      {scopedPanel}
    </div>
  );
}
