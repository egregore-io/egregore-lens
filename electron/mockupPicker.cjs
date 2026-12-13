// T-332 (C47 N1a): element picking in a mock-up. Lens's script runs in an isolated world of the guest,
// so it works with the mock-up's own scripts off and the page cannot see or call it. While armed it
// reports the document's size, so the pane can show the whole page and place pins over it. While
// picking it outlines the element under the pointer and, on click, reports the element's review key
// (the same child-index path the HTML review capture uses), a label, a short quote and its rect as
// page fractions. Reports leave through the console with a per-page nonce the page cannot read.

const PICKER_WORLD = 1003;

// Runs in the guest's isolated world. Keep it self-contained.
function mockupPicker(nonce, picking, targets = [], focusKey) {
  const state = (globalThis.__lensMockupPicker ||= {});
  if (state.cleanup) state.cleanup();
  state.cleanup = null;
  const report = (value) => console.debug(nonce + JSON.stringify(value));
  const pageHeight = () =>
    Math.max(1, document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const quoteOf = el => (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 280);
  const clamp01 = (n) => Math.min(1, Math.max(0, n));
  function resolve({ key, quote }) {
    let el = document.body;
    for (const index of key.slice("element:".length).split(".")) {
      el = el?.childNodes[Number(index)];
      if (!el) return null;
    }
    // The same path can now refer to a different element after a version change.
    return el instanceof Element && (!quote || quoteOf(el) === quote) ? el : null;
  }
  const focused = targets.find(t => t.key === focusKey);
  if (focused) resolve(focused)?.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  let lastAnchors = "";
  let lastSize = "";
  let frame = 0;
  const sendSize = () => {
    frame = 0;
    const size = { type: "size", width: Math.max(1, document.documentElement.clientWidth), height: pageHeight() };
    const text = size.width + "x" + size.height;
    if (text !== lastSize) {
      lastSize = text;
      report(size);
    }
    if (!targets.length) return;
    const anchors = targets.map(target => {
      const r = resolve(target)?.getBoundingClientRect();
      return {
        key: target.key,
        rect: r?.width && r.height ? [
          clamp01((r.left + scrollX) / size.width), clamp01((r.top + scrollY) / size.height),
          clamp01(r.width / size.width), clamp01(r.height / size.height),
        ] : null,
      };
    });
    const snapshot = JSON.stringify(anchors);
    if (snapshot !== lastAnchors) {
      lastAnchors = snapshot;
      report({ type: "anchors", anchors });
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(sendSize);
  };
  const resized = new ResizeObserver(schedule);
  resized.observe(document.documentElement);
  if (document.body) resized.observe(document.body);
  const changed = new MutationObserver(schedule);
  if (targets.length && document.body) {
    changed.observe(document.body, { attributes: true, characterData: true, childList: true, subtree: true });
    for (const target of targets) {
      const el = resolve(target);
      if (el) resized.observe(el);
    }
    window.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
  }
  const stopMeasurements = () => {
    resized.disconnect();
    changed.disconnect();
    window.removeEventListener("scroll", schedule, true);
    window.removeEventListener("resize", schedule);
    if (frame) cancelAnimationFrame(frame);
  };
  sendSize();
  if (!picking) {
    state.cleanup = stopMeasurements;
    return true;
  }
  const keyOf = (node) => {
    const parts = [];
    for (let n = node; n && n !== document.body; n = n.parentNode) {
      if (!n.parentNode) return null;
      parts.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
    }
    return parts.length ? "element:" + parts.join(".") : null;
  };
  const labelOf = (el) => {
    let label = el.tagName.toLowerCase();
    if (el.id) label += "#" + el.id;
    const classes = Array.from(el.classList).slice(0, 2);
    if (classes.length) label += "." + classes.join(".");
    return label.slice(0, 80);
  };
  const target = (event) => {
    const el = event.target;
    return el instanceof Element && Boolean(document.body) && document.body.contains(el) && el !== document.body ? el : null;
  };
  // The outline lives under <html>, outside <body>, so it never shifts a review key.
  const outline = document.createElement("div");
  const tag = document.createElement("span");
  outline.appendChild(tag);
  outline.style.cssText =
    "position:fixed;z-index:2147483647;pointer-events:none;display:none;outline:1.5px solid #2563eb;outline-offset:2px;border-radius:3px";
  tag.style.cssText =
    "position:absolute;left:-3px;bottom:calc(100% + 4px);padding:1px 6px;border-radius:4px;background:#2563eb;color:#fff;font:500 10px/16px ui-monospace,monospace;white-space:nowrap";
  document.documentElement.appendChild(outline);
  const onMove = (event) => {
    const el = target(event);
    if (!el) {
      outline.style.display = "none";
      return;
    }
    const r = el.getBoundingClientRect();
    Object.assign(outline.style, {
      display: "block",
      left: r.left + "px",
      top: r.top + "px",
      width: r.width + "px",
      height: r.height + "px",
    });
    tag.textContent = labelOf(el);
  };
  const onClick = (event) => {
    if (
      event.target instanceof Node &&
      document.body &&
      (event.target === document.body || document.body.contains(event.target))
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    const el = target(event);
    if (!el) return;
    const key = keyOf(el);
    if (!key) return;
    const r = el.getBoundingClientRect();
    const w = Math.max(1, document.documentElement.clientWidth);
    const h = pageHeight();
    report({
      type: "pick",
      key,
      label: labelOf(el),
      quote: quoteOf(el),
      rect: {
        x: clamp01((r.left + scrollX) / w),
        y: clamp01((r.top + scrollY) / h),
        width: clamp01(r.width / w),
        height: clamp01(r.height / h),
      },
    });
  };
  const SUPPRESSED_EVENTS = ["pointerdown", "mousedown", "pointerup", "mouseup", "auxclick", "dblclick", "contextmenu"];
  const onSuppress = (event) => {
    if (
      event.target instanceof Node &&
      document.body &&
      (event.target === document.body || document.body.contains(event.target))
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };
  const onLeave = () => {
    outline.style.display = "none";
  };
  // Window capture runs before any listener the page's own scripts put on the document or its elements.
  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("click", onClick, true);
  for (const type of SUPPRESSED_EVENTS) window.addEventListener(type, onSuppress, true);
  document.addEventListener("mouseleave", onLeave, true);
  state.cleanup = () => {
    stopMeasurements();
    window.removeEventListener("mousemove", onMove, true);
    window.removeEventListener("click", onClick, true);
    for (const type of SUPPRESSED_EVENTS) window.removeEventListener(type, onSuppress, true);
    document.removeEventListener("mouseleave", onLeave, true);
    outline.remove();
  };
  return true;
}

const validKey = key => typeof key === "string" && /^element:\d{1,6}(\.\d{1,6}){0,200}$/.test(key);
const MAX_TARGETS = 512;

// Only well-formed size, live anchor measurements and pick reports reach the renderer.
function parseReport(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (value && value.type === "size") {
    const pixels = (n) => Number.isInteger(n) && n >= 1 && n <= 1_000_000;
    return pixels(value.width) && pixels(value.height)
      ? { type: "size", width: value.width, height: value.height }
      : null;
  }
  const fraction = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  if (value?.type === "anchors") {
    if (!Array.isArray(value.anchors) || value.anchors.length > MAX_TARGETS) return null;
    const anchors = [];
    for (const anchor of value.anchors) {
      if (!validKey(anchor?.key)) return null;
      const { key, rect } = anchor;
      if (rect !== null && !(Array.isArray(rect) && rect.length === 4 && rect.every(fraction))) return null;
      anchors.push({ key, rect });
    }
    return { type: "anchors", anchors };
  }
  if (!value || value.type !== "pick") return null;
  if (
    !validKey(value.key) ||
    typeof value.label !== "string" ||
    value.label.length > 80 ||
    typeof value.quote !== "string" ||
    value.quote.length > 280 ||
    !value.rect ||
    !["x", "y", "width", "height"].every((side) => fraction(value.rect[side]))
  )
    return null;
  const { x, y, width, height } = value.rect;
  return { type: "pick", key: value.key, label: value.label, quote: value.quote, rect: { x, y, width, height } };
}

function consoleText(levelOrDetails, maybeMessage) {
  if (typeof maybeMessage === "string") return maybeMessage;
  return (levelOrDetails && typeof levelOrDetails.message === "string" && levelOrDetails.message) || "";
}

// Per guest: arm the size reports and turn picking on or off, re-arming after each load.
function createMockupPicking({ randomNonce }) {
  const guests = new Map();

  function arm(guest, entry) {
    entry.nonce = "lens-pick:" + randomNonce() + ":";
    const args = JSON.stringify([entry.nonce, entry.picking, entry.targets, entry.focusKey]);
    return guest
      .executeJavaScriptInIsolatedWorld(PICKER_WORLD, [
        { code: `(${mockupPicker.toString()})(...${args})` },
      ])
      .catch(() => false);
  }

  function set(guest, picking, onReport, targets, focusKey) {
    let entry = guests.get(guest.id);
    if (!entry) {
      entry = {};
      // One parameter: Electron 37 puts the message on the event; older builds pass it after.
      const onConsole = function (event) {
        const text = typeof event?.message === "string" ? event.message : consoleText(arguments[1], arguments[2]);
        if (!text.startsWith(entry.nonce)) return;
        const report = parseReport(text.slice(entry.nonce.length));
        if (!report) return;
        if (report.type === "size") {
          // The canvas applies the guest's own zoom to these dimensions. Its CSS
          // pixels are also scaled by the workbench zoom, independently of the
          // guest. Without this conversion a 100dvh guest feeds that extra scale
          // back through ResizeObserver on every frame. Pick rects are fractions.
          const zoom = guest.hostWebContents?.getZoomFactor() ?? 1;
          const pixels = n => Math.max(1, Math.round(n / zoom));
          entry.onReport({ type: "size", width: pixels(report.width), height: pixels(report.height) });
        } else if (report.type === "anchors" || entry.picking) entry.onReport(report);
      };
      const onLoad = () => void arm(guest, entry);
      guest.on("console-message", onConsole);
      guest.on("did-finish-load", onLoad);
      guest.once("destroyed", () => guests.delete(guest.id));
      guests.set(guest.id, entry);
    }
    entry.picking = picking;
    entry.targets = Array.isArray(targets) ? targets.slice(0, MAX_TARGETS)
      .filter(t => validKey(t?.key))
      .map(t => ({ key: t.key, quote: typeof t.quote === "string" ? t.quote.slice(0, 280) : "" })) : [];
    entry.focusKey = validKey(focusKey) ? focusKey : undefined;
    entry.onReport = onReport;
    return arm(guest, entry);
  }

  return { set, size: () => guests.size };
}

module.exports = { PICKER_WORLD, mockupPicker, parseReport, createMockupPicking };
