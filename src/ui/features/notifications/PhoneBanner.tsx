import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { useWaitingAgentRequests } from "@/stores/attention";
import { ChevronRight } from "lucide-react";

export function usePhoneBanner() {
  const narrow = usePhoneLayout();
  return narrow || (typeof document !== "undefined" &&
    document.documentElement.matches("[data-lens-mobile][data-lens-phone]"));
}

const Target = createContext<HTMLElement | null | undefined>(undefined);
export const BannerMount = createContext<((node: HTMLDivElement | null) => void) | null>(null);

// Legacy session controls keep their providers and responders when projected
// into the single ToastHost. Never create another global request store.
export function PhoneBannerProvider({ children }: { children: ReactNode }) {
  const phone = usePhoneBanner();
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  return (
    <BannerMount.Provider value={phone ? setTarget : null}>
      <Target.Provider value={phone ? target : undefined}>{children}</Target.Provider>
    </BannerMount.Provider>
  );
}

export function BannerControl({ requestKey, title, children }: {
  requestKey: string;
  title: string;
  children: ReactNode;
}) {
  const target = useContext(Target);
  if (target === undefined) return children;
  if (!target) return null;
  return <ProjectedControl key={requestKey} {...{ target, requestKey, title }}>{children}</ProjectedControl>;
}

function ProjectedControl({ target, requestKey, title, children }: {
  target: HTMLElement;
  requestKey: string;
  title: string;
  children: ReactNode;
}) {
  const waiting = useWaitingAgentRequests();
  if (waiting.some(row => row.control.key === requestKey)) return null;
  return createPortal(
    <details className="lens-phone-request">
      <summary>{title}<ChevronRight size={16} /></summary>
      {children}
    </details>, target,
  );
}

function hasBannerContent(viewport: HTMLDivElement): boolean {
  for (const child of viewport.children) {
    if (child.classList.contains("lens-phone-controls")) {
      if (child.childElementCount > 0) return true;
    } else {
      return true;
    }
  }
  return false;
}

// A tall draft, a changing keyboard or a switch of panes can reduce the
// available space. Bound the scrollable lane to the first visible composer.
export function useBannerBounds(viewport: HTMLDivElement | null, hasToasts = false) {
  useLayoutEffect(() => {
    if (!viewport) return;
    let rafId = 0;
    let active = false;
    let resize: ResizeObserver | null = null;
    let bodyChanges: MutationObserver | null = null;

    const measure = () => {
      rafId = 0;
      if (!active) return;
      const top = viewport.getBoundingClientRect().top;
      let end = Infinity;
      for (const shell of document.querySelectorAll(".lens-composer-shell")) {
        const rect = shell.getBoundingClientRect();
        if (rect.width && rect.height && rect.right > 0 && rect.left < innerWidth && rect.bottom > top) {
          end = Math.min(end, rect.top);
        }
      }
      if (Number.isFinite(end)) viewport.style.setProperty("--banner-room", Math.max(0, end - top - 8) + "px");
      else viewport.style.removeProperty("--banner-room");
    };
    const scheduleMeasure = () => {
      if (!active || rafId) return;
      if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
        rafId = window.requestAnimationFrame(measure);
      } else {
        measure();
      }
    };
    const refresh = (immediate: boolean) => {
      if (!active || !resize) return;
      resize.disconnect();
      resize.observe(document.body);
      resize.observe(viewport);
      for (const el of document.querySelectorAll(".lens-composer-shell, .lens-chat-shell-bottom-chrome")) resize.observe(el);
      if (immediate) measure();
      else scheduleMeasure();
    };
    const activate = () => {
      if (active) return;
      active = true;
      resize = new ResizeObserver(measure);
      bodyChanges = new MutationObserver(records => {
        const selector = ".lens-composer-shell";
        if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(
          node => node instanceof Element && (node.matches(selector) || node.querySelector(selector)),
        ))) refresh(false);
      });
      bodyChanges.observe(document.body, { childList: true, subtree: true });
      window.visualViewport?.addEventListener("resize", scheduleMeasure);
      refresh(true);
    };
    const deactivate = () => {
      if (!active) return;
      active = false;
      if (rafId && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      bodyChanges?.disconnect();
      bodyChanges = null;
      resize?.disconnect();
      resize = null;
      window.visualViewport?.removeEventListener("resize", scheduleMeasure);
      viewport.style.removeProperty("--banner-room");
    };
    const syncActive = () => {
      if (hasToasts || hasBannerContent(viewport)) activate();
      else deactivate();
    };

    // Only observe the tiny toast/banner lane itself while empty so idle phone
    // chat switches, hydrations and terminal bursts incur zero document.body
    // MutationObserver scans or forced composer getBoundingClientRect() reflows (T-1909).
    const viewportChanges = new MutationObserver(syncActive);
    viewportChanges.observe(viewport, { childList: true, subtree: true });
    syncActive();
    return () => {
      viewportChanges.disconnect();
      deactivate();
    };
  }, [viewport, hasToasts]);
}
