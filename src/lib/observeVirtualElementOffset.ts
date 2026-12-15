import type { Virtualizer } from "@tanstack/react-virtual";

/**
 * Mirrors `@tanstack/virtual-core`'s default `observeElementOffset` while
 * cancelling its pending `isScrollingResetDelay` debounce timeout on cleanup.
 *
 * Upstream `@tanstack/virtual-core` removes the `scroll` listener in its
 * cleanup callback without clearing the fallback `setTimeout`, so an unmounted
 * virtualizer in environments without `scrollend` (including jsdom and older
 * WebKit) can fire a late `isScrolling=false` notification after teardown.
 */
export function observeVirtualElementOffset<TScrollElement extends Element, TItemElement extends Element>(
  instance: Virtualizer<TScrollElement, TItemElement>,
  cb: (offset: number, isScrolling: boolean) => void,
): (() => void) | undefined {
  const element = instance.scrollElement;
  const targetWindow = instance.targetWindow;
  if (!element || !targetWindow) return undefined;

  const useScrollend =
    Boolean(instance.options.useScrollendEvent) && "onscrollend" in targetWindow;
  let offset = 0;
  let timeoutId: number | undefined;
  let disposed = false;

  const readOffset = (): number => {
    const { horizontal, isRtl } = instance.options;
    return horizontal
      ? element.scrollLeft * (isRtl ? -1 : 1)
      : element.scrollTop;
  };

  const scheduleScrollIdle = useScrollend
    ? null
    : () => {
        if (timeoutId !== undefined) {
          targetWindow.clearTimeout(timeoutId);
        }
        timeoutId = targetWindow.setTimeout(() => {
          timeoutId = undefined;
          if (!disposed) {
            cb(offset, false);
          }
        }, instance.options.isScrollingResetDelay);
      };

  const onScroll = () => {
    offset = readOffset();
    scheduleScrollIdle?.();
    cb(offset, true);
  };
  const onScrollEnd = () => {
    offset = readOffset();
    cb(offset, false);
  };

  element.addEventListener("scroll", onScroll, { passive: true });
  if (useScrollend) {
    element.addEventListener("scrollend", onScrollEnd, { passive: true });
  }

  return () => {
    disposed = true;
    if (timeoutId !== undefined) {
      targetWindow.clearTimeout(timeoutId);
      timeoutId = undefined;
    }
    element.removeEventListener("scroll", onScroll);
    if (useScrollend) {
      element.removeEventListener("scrollend", onScrollEnd);
    }
  };
}
