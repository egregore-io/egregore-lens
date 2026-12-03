import {
  forwardRef,
  useCallback,
  useLayoutEffect,
  useRef,
  type FocusEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button, IconButton } from "@/ui/design/primitives";
import "./composer.css";

export type AuxActionCardPressInput =
  | { kind: "pointer" }
  | { kind: "key"; key: " " | "Enter" };

export type AuxActionCardPagerProps = {
  /** 0-based active item index. */
  index: number;
  /** Total count of items. Renders nothing when <= 1. */
  count: number;
  /** Step backward handler. Omit/undefined when at a disabled start boundary. */
  onPrev?: () => void;
  /** Step forward handler. Omit/undefined when at a disabled end boundary. */
  onNext?: () => void;
  /** Accessible label & default text for the previous button. */
  prevLabel?: string;
  /** Accessible label & default text for the next button. */
  nextLabel?: string;
  /** Optional visible text override when variant is "labeled". */
  prevText?: ReactNode;
  /** Optional visible text override when variant is "labeled". */
  nextText?: ReactNode;
  /** Optional tooltip override (defaults to prevLabel / nextLabel). */
  prevTitle?: string;
  /** Optional tooltip override (defaults to prevLabel / nextLabel). */
  nextTitle?: string;
  /** Compact icon-only buttons ("icon", default) or labeled buttons ("labeled"). */
  variant?: "icon" | "labeled";
  /** Counter formatting: "slash" -> "1/3", "of" -> "1 of 3". */
  format?: "slash" | "of";
  /** Optional accessible label for the progress counter (e.g. "Question 1 of 4"). */
  countAriaLabel?: string;
  /** Optional external ref to preserve focus intent across parent re-renders or type switches. */
  pendingFocusRef?: MutableRefObject<"prev" | "next" | null>;
  /** Optional held-press start hook for request-identity press guards. */
  onPressStart?: (
    direction: "prev" | "next",
    input: AuxActionCardPressInput,
  ) => void;
  /** Optional click activation gate; returning false suppresses the step. */
  canActivate?: (direction: "prev" | "next") => boolean;
  className?: string;
  countClassName?: string;
  buttonClassName?: string;
  prevButtonClassName?: string;
  nextButtonClassName?: string;
  iconClassName?: string;
};

/**
 * Shared keyboard-safe pager for auxiliary action cards (ControlRequestRow and
 * InteractiveElementDock). Keeps buttons mounted across item changes and shifts
 * focus cleanly to the opposite enabled button when hitting a disabled boundary.
 */
export function AuxActionCardPager({
  index,
  count,
  onPrev,
  onNext,
  prevLabel = "Previous",
  nextLabel = "Next",
  prevText,
  nextText,
  prevTitle,
  nextTitle,
  variant = "icon",
  format = "slash",
  countAriaLabel,
  pendingFocusRef,
  onPressStart,
  canActivate,
  className,
  countClassName,
  buttonClassName,
  prevButtonClassName,
  nextButtonClassName,
  iconClassName,
}: AuxActionCardPagerProps) {
  const internalFocusRef = useRef<"prev" | "next" | null>(null);
  const focusRef = pendingFocusRef ?? internalFocusRef;
  const prevRef = useRef<HTMLButtonElement | null>(null);
  const nextRef = useRef<HTMLButtonElement | null>(null);

  useLayoutEffect(() => {
    const intent = focusRef.current;
    if (!intent) return;
    focusRef.current = null;
    const preferred = intent === "next" ? nextRef.current : prevRef.current;
    const fallback = intent === "next" ? prevRef.current : nextRef.current;
    const target =
      preferred && !preferred.disabled
        ? preferred
        : fallback && !fallback.disabled
          ? fallback
          : null;
    if (target && document.activeElement !== target) {
      target.focus();
    }
  }, [count, focusRef, index, onNext, onPrev]);

  if (count <= 1) return null;

  const counterText =
    format === "of" ? `${index + 1} of ${count}` : `${index + 1}/${count}`;

  const handleActivate = (direction: "prev" | "next") => {
    const handler = direction === "prev" ? onPrev : onNext;
    if (!handler) return;
    if (canActivate && !canActivate(direction)) return;
    focusRef.current = direction;
    handler();
  };

  const pressStartProps = (direction: "prev" | "next") =>
    onPressStart
      ? {
          onPointerDown: () => onPressStart(direction, { kind: "pointer" }),
          onMouseDown: () => onPressStart(direction, { kind: "pointer" }),
          onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
            const key =
              event.key === "Spacebar"
                ? " "
                : event.key === " " || event.key === "Enter"
                  ? event.key
                  : null;
            if (!key) return;
            if (event.repeat) {
              event.preventDefault();
              return;
            }
            onPressStart(direction, { kind: "key", key });
          },
        }
      : {};

  if (variant === "labeled") {
    return (
      <span className={cn("lens-aux-action-pager", className)}>
        <Button
          ref={prevRef}
          type="button"
          variant="ghost"
          size="xs"
          disabled={!onPrev}
          {...pressStartProps("prev")}
          onClick={() => handleActivate("prev")}
          className={cn(
            "lens-aux-action-pager-btn",
            buttonClassName,
            prevButtonClassName,
          )}
          title={prevTitle ?? prevLabel}
        >
          <ChevronLeft
            aria-hidden="true"
            className={cn("lens-aux-action-pager-icon", iconClassName)}
          />
          {prevText ?? prevLabel}
        </Button>
        <span
          className={cn("lens-aux-action-pager-count", countClassName)}
          aria-label={countAriaLabel}
        >
          {counterText}
        </span>
        <Button
          ref={nextRef}
          type="button"
          variant="ghost"
          size="xs"
          disabled={!onNext}
          {...pressStartProps("next")}
          onClick={() => handleActivate("next")}
          className={cn(
            "lens-aux-action-pager-btn",
            buttonClassName,
            nextButtonClassName,
          )}
          title={nextTitle ?? nextLabel}
        >
          {nextText ?? nextLabel}
          <ChevronRight
            aria-hidden="true"
            className={cn("lens-aux-action-pager-icon", iconClassName)}
          />
        </Button>
      </span>
    );
  }

  return (
    <span className={cn("lens-aux-action-pager", className)}>
      <IconButton
        ref={prevRef}
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={!onPrev}
        {...pressStartProps("prev")}
        onClick={() => handleActivate("prev")}
        className={cn(
          "lens-aux-action-pager-btn",
          buttonClassName,
          prevButtonClassName,
        )}
        aria-label={prevLabel}
        title={prevTitle ?? prevLabel}
      >
        <ChevronLeft
          aria-hidden="true"
          className={cn("lens-aux-action-pager-icon", iconClassName)}
        />
      </IconButton>
      <span
        className={cn("lens-aux-action-pager-count", countClassName)}
        aria-label={countAriaLabel}
      >
        {counterText}
      </span>
      <IconButton
        ref={nextRef}
        type="button"
        variant="ghost"
        size="icon-xs"
        disabled={!onNext}
        {...pressStartProps("next")}
        onClick={() => handleActivate("next")}
        className={cn(
          "lens-aux-action-pager-btn",
          buttonClassName,
          nextButtonClassName,
        )}
        aria-label={nextLabel}
        title={nextTitle ?? nextLabel}
      >
        <ChevronRight
          aria-hidden="true"
          className={cn("lens-aux-action-pager-icon", iconClassName)}
        />
      </IconButton>
    </span>
  );
}

export type AuxActionCardFrameProps = Omit<
  HTMLAttributes<HTMLDivElement>,
  "title" | "children"
> & {
  /** Leading header content: kicker badge, pin button, icon/glyph. */
  leading?: ReactNode;
  /** Header title: clickable toggle button or plain title node. */
  title?: ReactNode;
  /** Optional ref to the header title toggle button for Escape/body-close focus return. */
  titleToggleRef?: RefObject<HTMLButtonElement | null>;
  /** Secondary header metadata: summary, countdown ring, or badge. */
  meta?: ReactNode;
  /** Optional pager slot (e.g. <AuxActionCardPager />). */
  pager?: ReactNode;
  /** Trailing header action buttons (mode toggle, jump, expand/collapse, dismiss). */
  actions?: ReactNode;
  /** Render the header row (set false when an external container supplies its own header). */
  showHeader?: boolean;
  /** Whether the body is currently expanded/visible. */
  expanded?: boolean;
  /** Card body content rendered when `expanded` is true. */
  children?: ReactNode;
  headerClassName?: string;
  trailingClassName?: string;
  bodyClassName?: string;
  bodyId?: string;
  bodyInert?: boolean;
  bodyDataAttributes?: Record<
    `data-${string}`,
    string | number | boolean | undefined
  >;
  /**
   * Optional Escape-to-collapse hook. When set and `expanded` is true, pressing
   * Escape consumes the event, invokes `onEscapeCollapse`, and returns focus
   * cleanly to `titleToggleRef` (or the card root).
   */
  onEscapeCollapse?: () => void;
  /**
   * When true, collapsing the body while it held focus (e.g. after sending an
   * answer) rescues focus to `titleToggleRef` instead of dropping to document.body.
   */
  restoreFocusOnBodyClose?: boolean;
  [dataAttr: `data-${string}`]: string | number | boolean | undefined;
};

/**
 * Shared auxiliary action card frame unifying ControlRequestRow and
 * InteractiveElementFrame / InteractiveElementDock under one header + body
 * layout, focus-hygiene contract, and --lens-* token surface.
 */
export const AuxActionCardFrame = forwardRef<
  HTMLDivElement,
  AuxActionCardFrameProps
>(function AuxActionCardFrame(
  {
    leading,
    title,
    titleToggleRef,
    meta,
    pager,
    actions,
    showHeader = true,
    expanded = true,
    children,
    className,
    headerClassName,
    trailingClassName,
    bodyClassName,
    bodyId,
    bodyInert,
    bodyDataAttributes,
    onEscapeCollapse,
    restoreFocusOnBodyClose = false,
    onKeyDown,
    onFocus,
    onBlur,
    ...rest
  },
  forwardedRef,
) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const focusInBodyRef = useRef(false);
  const escapeCollapsePendingRef = useRef(false);

  const setRootRef = useCallback(
    (node: HTMLDivElement | null) => {
      rootRef.current = node;
      if (typeof forwardedRef === "function") {
        forwardedRef(node);
      } else if (forwardedRef) {
        forwardedRef.current = node;
      }
    },
    [forwardedRef],
  );

  useLayoutEffect(() => {
    const bodyNode = bodyRef.current;
    if (bodyNode && bodyInert !== undefined) {
      bodyNode.inert = bodyInert;
    }
  }, [bodyInert, expanded]);

  useLayoutEffect(() => {
    if (expanded) {
      escapeCollapsePendingRef.current = false;
      return;
    }
    const shouldFocusFromEscape = escapeCollapsePendingRef.current;
    escapeCollapsePendingRef.current = false;
    const shouldRescueBodyFocus =
      restoreFocusOnBodyClose && focusInBodyRef.current;
    if (!shouldFocusFromEscape && !shouldRescueBodyFocus) return;
    focusInBodyRef.current = false;
    const active = document.activeElement;
    const focusTarget = titleToggleRef?.current ?? rootRef.current;
    if (!focusTarget) return;
    if (
      shouldFocusFromEscape ||
      !active ||
      active === document.body ||
      !rootRef.current?.contains(active)
    ) {
      focusTarget.focus();
    }
  }, [expanded, restoreFocusOnBodyClose, titleToggleRef]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      expanded &&
      onEscapeCollapse
    ) {
      event.preventDefault();
      escapeCollapsePendingRef.current = true;
      onEscapeCollapse();
    }
    onKeyDown?.(event);
  };

  const handleFocus = (event: FocusEvent<HTMLDivElement>) => {
    const target = event.target as Node | null;
    focusInBodyRef.current = Boolean(target && bodyRef.current?.contains(target));
    onFocus?.(event);
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    if (!rootRef.current?.contains(nextTarget)) {
      queueMicrotask(() => {
        if (!bodyRef.current?.contains(document.activeElement)) {
          focusInBodyRef.current = false;
        }
      });
    } else if (!bodyRef.current?.contains(nextTarget)) {
      focusInBodyRef.current = false;
    }
    onBlur?.(event);
  };

  const hasTrailing = pager != null || actions != null;
  const hasStructuredBody =
    bodyId !== undefined ||
    bodyClassName !== undefined ||
    bodyInert !== undefined ||
    bodyDataAttributes !== undefined;

  return (
    <div
      ref={setRootRef}
      className={cn("lens-aux-action-card", className)}
      data-aux-action-card=""
      data-expanded={expanded ? "true" : "false"}
      onKeyDown={handleKeyDown}
      onFocus={handleFocus}
      onBlur={handleBlur}
      {...rest}
    >
      {showHeader ? (
        <div className={cn("lens-aux-action-card-head", headerClassName)}>
          {leading}
          {title}
          {meta}
          {hasTrailing ? (
            <div
              className={cn("lens-aux-action-card-trailing", trailingClassName)}
            >
              {pager}
              {actions}
            </div>
          ) : null}
        </div>
      ) : null}
      {expanded && children != null ? (
        <div
          ref={(node) => {
            bodyRef.current = node;
            if (node && bodyInert !== undefined) {
              node.inert = bodyInert;
            }
          }}
          id={bodyId}
          className={
            hasStructuredBody
              ? cn("lens-aux-action-card-body", bodyClassName)
              : "lens-aux-action-card-body-plain"
          }
          {...bodyDataAttributes}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
});
