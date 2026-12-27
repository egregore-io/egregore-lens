import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LaunchableHarness } from "../model";
import { formatHarnessLabel } from "./HarnessMark";
import "./vendorView.css";

/** A maker's own download page inside Lens. A sign-in never comes here: it opens in
 *  the person's browser (`openSignInPage`). */
export function VendorView({ kind, url, onClose }: {
  kind: LaunchableHarness;
  url: string;
  onClose(): void;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const [attempt, retry] = useState(0);
  const [state, setState] = useState<"loading" | "loaded" | "failed">("loading");
  useLayoutEffect(() => {
    const host = window.lensElectron;
    const el = slot.current;
    if (!el || !host?.openVendorView || !host.onVendorViewStatus || !host.closeVendorView) {
      setState("failed");
      return;
    }
    const id = crypto.randomUUID();
    const bounds = () => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    };
    let disposed = false;
    setState("loading");
    const off = host.onVendorViewStatus(event => {
      if (!disposed && event.id === id) setState(event.state);
    });
    const resize = () => { void host.resizeVendorView?.({ id, bounds: bounds() }).catch(() => {}); };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    window.addEventListener("resize", resize);
    // Defer one microtask so a StrictMode probe does not open the page twice.
    void Promise.resolve().then(async () => {
      if (disposed) return;
      const ok = await host.openVendorView?.({ id, kind, url, bounds: bounds() }).catch(() => false);
      if (!disposed && !ok) setState("failed");
    });
    return () => {
      disposed = true;
      observer.disconnect();
      window.removeEventListener("resize", resize);
      off();
      void host.closeVendorView?.(id).catch(() => {});
    };
  }, [kind, url, attempt]);

  const title = formatHarnessLabel(kind) ?? kind;
  return createPortal(<section className="nx-vendor-view" role="dialog" aria-modal="true" aria-label={title}>
    <header>
      <strong>{title}</strong>
      <button type="button" onClick={() => retry(n => n + 1)}>Open again</button>
      <button type="button" onClick={onClose}>Close</button>
    </header>
    <div ref={slot} className="nx-vendor-slot" role="status">
      {state === "loading" && "Opening the page…"}
      {state === "failed" && "Lens could not open this page."}
    </div>
  </section>, document.body);
}
