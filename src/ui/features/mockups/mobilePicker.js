// Runs first in the opaque iframe. The parent only sends child-index paths
// and a focus index. No quotes, note text, thread IDs or capabilities.
(() => {
  const { port1, port2 } = new MessageChannel();
  const report = port1.postMessage.bind(port1);
  parent.postMessage("lens-mockup-picker", "*", [port2]);
  const pageHeight = () => Math.max(1, document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
  let pending, frame, suppressUntil = 0;
  let keys = [], revision, focused = -1, spacer, lastGeometry, lastTop, lastHeight;
  const quoteOf = el => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 280);
  const resolve = key => {
    let node = document.body;
    for (const part of key.slice(8).split(".")) node = node?.childNodes[Number(part)];
    return node instanceof Element ? node : null;
  };
  const unit = value => Math.max(0, Math.min(1, value));
  const rectOf = el => {
    const r = el.getBoundingClientRect();
    const w = Math.max(1, document.documentElement.clientWidth), h = pageHeight();
    return [unit((r.left + scrollX) / w), unit((r.top + scrollY) / h), unit(r.width / w), unit(r.height / h)];
  };
  const orient = () => {
    const el = focused >= 0 && resolve(keys[focused]);
    if (!el) {
      spacer?.remove();
      spacer = undefined;
      return;
    }
    // Leave room for the bottom sheet even on the final paragraph. Stay
    // outside body so authored child-index paths are never shifted.
    if (!spacer) {
      spacer = document.createElement("div");
      spacer.style.cssText = "display:block;height:70vh;pointer-events:none;visibility:hidden";
      document.documentElement.appendChild(spacer);
    }
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const r = el.getBoundingClientRect();
    scrollBy({ top: r.top + Math.min(r.height / 2, innerHeight * 0.25) - innerHeight * 0.3, behavior: "instant" });
  };
  const cancel = () => {
    clearTimeout(pending?.timer);
    pending = undefined;
  };
  const measure = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const top = Math.max(0, scrollY), height = pageHeight();
      if (top !== lastTop || height !== lastHeight) {
        lastTop = top;
        lastHeight = height;
        report({ type: "viewport", top, height });
      }
      if (keys.length) {
        const anchors = keys.map(key => {
          const el = resolve(key);
          return el && el.getClientRects().length ? { rect: rectOf(el), quote: quoteOf(el) } : null;
        });
        // Ordinary page scrolling changes the viewport, not page-relative
        // coordinates. Avoid resending every anchor on each touch frame.
        const geometry = JSON.stringify(anchors);
        if (geometry !== lastGeometry) {
          lastGeometry = geometry;
          report({ type: "anchors", revision, anchors });
        }
      }
    });
  };
  port1.onmessage = ({ data }) => {
    if (data.type === "targets") {
      keys = data.keys;
      revision = data.revision;
      lastGeometry = undefined;
      focused = -1;
    } else if (data.type === "focus" && data.revision === revision) {
      focused = data.index;
    } else return;
    orient();
    measure();
  };
  addEventListener("DOMContentLoaded", () => {
    const observer = new ResizeObserver(measure);
    observer.observe(document.documentElement);
    observer.observe(document.body);
    new MutationObserver(measure).observe(document.body, {
      subtree: true, childList: true, attributes: true, characterData: true,
    });
    document.fonts?.ready.then(measure);
    measure();
  });
  addEventListener("resize", () => { orient(); measure(); });
  addEventListener("scroll", () => { cancel(); measure(); }, true);
  for (const event of ["pointerup", "pointercancel", "blur", "pagehide"]) addEventListener(event, cancel, true);
  addEventListener("pointermove", e => {
    if (pending && Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > 9) cancel();
  }, true);
  addEventListener("pointerdown", e => {
    cancel();
    suppressUntil = 0;
    const el = e.target;
    if (!e.isTrusted || !e.isPrimary || e.button !== 0 || !(el instanceof Element) ||
        el === document.body || el.closest("input,textarea,select,[contenteditable=true]")) return;
    pending = { x: e.clientX, y: e.clientY, timer: setTimeout(() => {
      cancel();
      if (!document.body.contains(el)) return;
      const parts = [];
      for (let n = el; n !== document.body; n = n.parentNode) {
        if (!n.parentNode || parts.length > 200) return;
        parts.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
      }
      const [x, y, width, height] = rectOf(el);
      suppressUntil = performance.now() + 1500;
      measure();
      report({ type: "pick", key: "element:" + parts.join("."),
        quote: quoteOf(el), x, y, width, height });
    }, 450) };
  }, true);
  for (const type of ["contextmenu", "click", "selectstart"]) addEventListener(type, e => {
    if ((pending && type !== "click") || performance.now() < suppressUntil) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
})();
