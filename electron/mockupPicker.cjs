// T-332 (C47 N1): element picking in a mock-up. Lens's script runs in an isolated world of the guest,
// so it works with the mock-up's own scripts off and the page cannot see or call it. It outlines the
// element under the pointer and, on click, reports the element's review key (the same child-index
// path the HTML review capture uses), a label, a short quote and its rect as page fractions.
// Reports leave through the console with a per-page nonce the page cannot read.

const PICKER_WORLD = 1003;

// Runs in the guest's isolated world. Keep it self-contained.
function mockupPicker(nonce, enabled) {
  const state = (globalThis.__lensMockupPicker ||= {});
  if (state.cleanup) state.cleanup();
  state.cleanup = null;
  if (!enabled) return true;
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
    return el instanceof Element && document.body.contains(el) && el !== document.body ? el : null;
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
    const el = target(event);
    if (!el) return;
    event.preventDefault();
    event.stopPropagation();
    const key = keyOf(el);
    if (!key) return;
    const r = el.getBoundingClientRect();
    const w = Math.max(1, document.documentElement.clientWidth);
    const h = Math.max(1, document.documentElement.scrollHeight, document.body.scrollHeight);
    const report = {
      key,
      label: labelOf(el),
      quote: (el.innerText || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 280),
      rect: {
        x: Math.max(0, (r.left + scrollX) / w),
        y: Math.max(0, (r.top + scrollY) / h),
        width: Math.min(1, r.width / w),
        height: Math.min(1, r.height / h),
      },
    };
    console.debug(nonce + JSON.stringify(report));
  };
  const onLeave = () => {
    outline.style.display = "none";
  };
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("mouseleave", onLeave, true);
  state.cleanup = () => {
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("mouseleave", onLeave, true);
    outline.remove();
  };
  return true;
}

// Only well-formed reports reach the renderer.
function parsePick(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const fraction = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;
  if (
    !value ||
    typeof value.key !== "string" ||
    !/^element:\d{1,6}(\.\d{1,6}){0,200}$/.test(value.key) ||
    typeof value.label !== "string" ||
    value.label.length > 80 ||
    typeof value.quote !== "string" ||
    value.quote.length > 280 ||
    !value.rect ||
    !["x", "y", "width", "height"].every((side) => fraction(value.rect[side]))
  )
    return null;
  const { x, y, width, height } = value.rect;
  return { key: value.key, label: value.label, quote: value.quote, rect: { x, y, width, height } };
}

function consoleText(levelOrDetails, maybeMessage) {
  if (typeof maybeMessage === "string") return maybeMessage;
  return (levelOrDetails && typeof levelOrDetails.message === "string" && levelOrDetails.message) || "";
}

// Per guest: turn picking on or off, re-arming after each load while on.
function createMockupPicking({ randomNonce }) {
  const guests = new Map();

  function arm(guest, entry) {
    return guest
      .executeJavaScriptInIsolatedWorld(PICKER_WORLD, [
        { code: `(${mockupPicker.toString()})(${JSON.stringify(entry.nonce)}, ${entry.enabled})` },
      ])
      .catch(() => false);
  }

  function set(guest, enabled, onPick) {
    let entry = guests.get(guest.id);
    if (!entry) {
      entry = { nonce: "lens-pick:" + randomNonce() + ":", enabled: false, onPick };
      // One parameter: Electron 37 puts the message on the event; older builds pass it after.
      const onConsole = function (event) {
        const text = typeof event?.message === "string" ? event.message : consoleText(arguments[1], arguments[2]);
        if (!entry.enabled || !text.startsWith(entry.nonce)) return;
        const pick = parsePick(text.slice(entry.nonce.length));
        if (pick) entry.onPick(pick);
      };
      const onLoad = () => {
        if (entry.enabled) void arm(guest, entry);
      };
      guest.on("console-message", onConsole);
      guest.on("did-finish-load", onLoad);
      guest.once("destroyed", () => guests.delete(guest.id));
      guests.set(guest.id, entry);
    }
    entry.enabled = enabled;
    entry.onPick = onPick;
    return arm(guest, entry);
  }

  return { set, size: () => guests.size };
}

module.exports = { PICKER_WORLD, mockupPicker, parsePick, createMockupPicking };
