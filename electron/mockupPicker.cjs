// (C47 N1a): element picking in a mock-up. Lens's script runs in an isolated world of the guest,
// so it works with the mock-up's own scripts off and the page cannot see or call it. While armed it
// reports the document's size, so the pane can show the whole page and place pins over it. While
// picking it outlines the element under the pointer and, on click, reports the element's review key
// (the same child-index path the HTML review capture uses), a label, a short quote and its rect as
// page fractions. Reports leave through the console with a per-page nonce the page cannot read.

const PICKER_WORLD = 1003;
const { mockupEditEngine } = require("./mockupEditEngine.cjs");
const { mockupMarks } = require("./mockupMarks.cjs");
const { mockupChoiceKeys } = require("./mockupChoiceKeys.cjs");
const { cleanChoice } = require("./mockupChoices.cjs");

// Runs in the guest's isolated world. Keep it self-contained.
function mockupPicker(nonce, picking, targets = [], focusKey, texts = [], edit = null, theme = null, chosen = {}) {
  const pickerTheme = {
    accent: (theme && typeof theme.accent === "string" && theme.accent) || "#2563eb",
    onAccent: (theme && typeof theme.onAccent === "string" && theme.onAccent) || "#ffffff",
    scale: (theme && typeof theme.scale === "number" && Number.isFinite(theme.scale))
      ? Math.min(1.6, Math.max(0.75, theme.scale))
      : 1,
  };
  const state = (globalThis.__lensMockupPicker ||= {});
  if (state.cleanup) state.cleanup();
  state.cleanup = null;
  const report = (value) => console.debug(nonce + JSON.stringify(value));
  // Before everything below: a press on a choice is no note on that key.
  state.report = report;
  // eslint-disable-next-line no-undef
  state.choices ||= mockupChoiceKeys(document, (value) => state.report(value));
  state.choices.listen(!(edit && edit.on));
  state.choices.show(chosen);
  const pageHeight = () =>
    Math.max(1, document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  // The measure (electron/mockupMarks.cjs) is defined beside this function in the same world.
  // eslint-disable-next-line no-undef
  const marks = (state.marks ||= mockupMarks(document));
  marks.changed();
  const quoteOf = marks.quoteOf;
  // The same path can now refer to a different element after a version change.
  const measured = (list) => marks.measure(list).map((hit, i) =>
    hit.el && (!list[i].quote || hit.quote === list[i].quote) ? hit : { el: null, rect: null });
  const resolve = (target) => measured([target])[0].el;
  // C47 R: a design run board shows its review version's saved text edits. Only the DOM changes;
  // the served bytes stay the source. Leaf elements only, so markup is never rewritten.
  for (const { key, text } of texts) {
    const el = resolve({ key });
    if (el && !el.firstElementChild && el.textContent !== text) el.textContent = text;
  }
  marks.changed();
  const focused = targets.find(t => t.key === focusKey);
  if (focused) resolve(focused)?.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  let lastAnchors = "";
  let lastSize = "";
  let frame = 0;
  const sendSize = () => {
    frame = 0;
    const size = { type: "size", width: Math.max(1, document.documentElement.clientWidth), height: pageHeight(),
      top: Math.max(0, Math.round(scrollY)) };
    const text = size.width + "x" + size.height + "@" + size.top;
    if (text !== lastSize) {
      lastSize = text;
      report(size);
    }
    if (!targets.length) return;
    // Only what can be seen of an element: scrolled away, cut off by its area or folded is no rect.
    const anchors = measured(targets).map(({ el, rect }, i) =>
      ({ key: targets[i].key, rect, ...(el && !rect ? { hidden: true } : {}) }));
    const snapshot = JSON.stringify(anchors);
    if (snapshot !== lastAnchors) {
      lastAnchors = snapshot;
      report({ type: "anchors", anchors });
    }
    if (marks.moving()) schedule();
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(sendSize);
  };
  const resized = new ResizeObserver(schedule);
  resized.observe(document.documentElement);
  if (document.body) resized.observe(document.body);
  let stopWatching;
  if (targets.length) {
    for (const { el } of measured(targets)) if (el) resized.observe(el);
    stopWatching = marks.watch(schedule);
  } else {
    // A fixed-viewport board (C47 R) scrolls inside the guest: a picture of it follows the scroll top.
    window.addEventListener("scroll", schedule, true);
    stopWatching = () => window.removeEventListener("scroll", schedule, true);
  }
  const stopMeasurements = () => {
    resized.disconnect();
    stopWatching();
    if (frame) cancelAnimationFrame(frame);
  };
  const target = (event) => {
    const el = event.target;
    return el instanceof Element && Boolean(document.body) && document.body.contains(el) && el !== document.body ? el : null;
  };
  sendSize();
  // Edit (an element): hover outlines an element with its name and size, a click selects it
  // and reports what the inspector shows. Lens sends the change set; the page shows it live. The
  // engine (electron/mockupEditEngine.cjs) is defined beside this function in the same world.
  if (edit && edit.on) {
    // eslint-disable-next-line no-undef
    const engine = (state.engine ||= mockupEditEngine(document));
    const failed = engine.reconcile(edit.ops);
    let selected = state.selected && state.selected.isConnected ? state.selected : null;
    let moved = false;
    if (edit.select && edit.select.serial !== state.selectSerial) {
      state.selectSerial = edit.select.serial;
      selected = edit.select.key ? engine.byKey(edit.select.key) : edit.select.selector ? engine.find(edit.select.selector) : null;
      moved = Boolean(selected);
    }
    state.selected = selected;
    let hover = null;
    const draw = () => engine.drawOverlay({ selected: state.selected, hover, hot: edit.hot, marks: edit.marks, theme: pickerTheme });
    const tell = () => report({ type: "inspect", info: state.selected ? engine.inspect(state.selected) : null, failed });
    if (moved && selected) {
      const r = selected.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) selected.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    }
    draw();
    tell();
    const choose = (el) => {
      if (!el || el === document.body || !document.body.contains(el)) return;
      state.selected = el;
      draw();
      tell();
    };
    const onMove = (event) => {
      const el = target(event);
      if (el === hover) return;
      hover = el;
      draw();
    };
    const onClick = (event) => {
      if (event.target instanceof Node && document.body && document.body.contains(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      choose(target(event));
    };
    const onKey = (event) => {
      if (!state.selected || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "ArrowUp" && state.selected.parentElement && state.selected.parentElement !== document.body) {
        event.preventDefault();
        choose(state.selected.parentElement);
      } else if (event.key === "ArrowDown" && state.selected.firstElementChild) {
        event.preventDefault();
        choose(state.selected.firstElementChild);
      }
    };
    const onSuppress = (event) => {
      if (event.target instanceof Node && document.body && document.body.contains(event.target)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const onLeave = () => {
      hover = null;
      draw();
    };
    const redraw = () => draw();
    const SUPPRESSED = ["pointerdown", "mousedown", "pointerup", "mouseup", "auxclick", "dblclick", "contextmenu", "submit"];
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", redraw, true);
    window.addEventListener("resize", redraw);
    for (const type of SUPPRESSED) window.addEventListener(type, onSuppress, true);
    document.addEventListener("mouseleave", onLeave, true);
    state.cleanup = () => {
      stopMeasurements();
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", redraw, true);
      window.removeEventListener("resize", redraw);
      for (const type of SUPPRESSED) window.removeEventListener(type, onSuppress, true);
      document.removeEventListener("mouseleave", onLeave, true);
      engine.clearOverlay();
    };
    return true;
  }
  if (state.engine) {
    // Leaving Edit: the reviewed page shows again as it is (a draft is kept by Lens, not here).
    state.engine.reconcile([]);
    state.engine.clearOverlay();
    state.selected = null;
  }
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
  // The outline lives under <html>, outside <body>, so it never shifts a review key.
  // apply resolved Lens accent, contrast, and scale ONLY to the picker overlay
  // so authored document art stays completely isolated.
  const outline = document.createElement("div");
  const tag = document.createElement("span");
  outline.appendChild(tag);
  outline.style.cssText =
    "position:fixed;z-index:2147483647;pointer-events:none;display:none;outline-style:solid;outline-width:1.5px;outline-offset:2px;border-radius:3px";
  outline.style.outlineColor = pickerTheme.accent;
  const tagFontPx = Math.round(10 * pickerTheme.scale * 10) / 10;
  const tagLinePx = Math.round(16 * pickerTheme.scale * 10) / 10;
  const tagPadY = Math.round(1 * pickerTheme.scale * 10) / 10;
  const tagPadX = Math.round(6 * pickerTheme.scale * 10) / 10;
  tag.style.cssText =
    "position:absolute;left:-3px;bottom:calc(100% + 4px);border-radius:4px;font-weight:500;font-family:ui-monospace,monospace;white-space:nowrap";
  tag.style.padding = `${tagPadY}px ${tagPadX}px`;
  tag.style.backgroundColor = pickerTheme.accent;
  tag.style.color = pickerTheme.onAccent;
  tag.style.fontSize = `${tagFontPx}px`;
  tag.style.lineHeight = `${tagLinePx}px`;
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
    const [x, y, width, height] = marks.seen(el) ?? [0, 0, 0, 0];
    report({
      type: "pick",
      key,
      label: labelOf(el),
      quote: quoteOf(el),
      rect: { x, y, width, height },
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
    const top = value.top === undefined ? 0 : value.top;
    return pixels(value.width) && pixels(value.height) && Number.isInteger(top) && top >= 0 && top <= 1_000_000
      ? { type: "size", width: value.width, height: value.height, top }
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
      // In the page but out of sight; without a rect and without this it was not found.
      anchors.push(rect === null && anchor.hidden === true ? { key, rect, hidden: true } : { key, rect });
    }
    return { type: "anchors", anchors };
  }
  if (value?.type === "inspect") {
    const info = value.info === null ? null : sanitizeInspect(value.info);
    if (info === undefined) return null;
    const failed = Array.isArray(value.failed) ? value.failed.filter((id) => typeof id === "string" && id.length <= 64).slice(0, 400) : [];
    return { type: "inspect", info, failed };
  }
  if (value?.type === "choice") {
    const choice = cleanChoice(value);
    return choice && { type: "choice", ...choice };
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

// what the inspector may show of an element, bounded. Anything else in the report is dropped;
// a malformed report is refused whole (undefined).
const str = (v, n) => (typeof v === "string" && v.length <= n ? v : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= 1_000_000 ? v : null);
function sanitizeColour(c) {
  if (!c || typeof c !== "object") return null;
  const value = str(c.value, 16);
  if (value === null || !/^(#[0-9a-f]{6}([0-9a-f]{2})?|transparent)$/i.test(value)) return null;
  const token = c.token === null || c.token === undefined ? null : str(c.token, 80);
  return token !== null && !/^--[A-Za-z0-9_-]+$/.test(token) ? null : { value, token };
}
function sanitizeSwatches(list) {
  return Array.isArray(list) ? list.slice(0, 12).map(sanitizeColour).filter(Boolean).map((c) => ({ name: c.token ?? c.value, ...c })) : [];
}
function sanitizeInspect(info) {
  if (!info || typeof info !== "object") return undefined;
  const selector = str(info.selector, 2000);
  const tag = str(info.tag, 40);
  const name = str(info.name, 80);
  if (!selector || !tag || name === null) return undefined;
  const four = (a) => (Array.isArray(a) && a.length === 4 && a.every((n) => num(n) !== null) ? a.slice() : null);
  const rect = four(info.rect);
  if (!rect || !rect.every((n) => n >= 0 && n <= 1)) return undefined;
  const size = Array.isArray(info.size) && info.size.length === 2 && info.size.every((n) => num(n) !== null) ? info.size.slice() : [0, 0];
  const mode = (m) => (m && ["auto", "fill", "fixed"].includes(m.mode) && num(m.px) !== null ? { mode: m.mode, px: m.px } : { mode: "auto", px: 0 });
  const crumbs = Array.isArray(info.crumbs) ? info.crumbs.slice(0, 12)
    .filter((c) => str(c?.name, 80) !== null && str(c?.selector, 2000))
    .map((c) => ({ name: c.name, selector: c.selector })) : [];
  const palette = info.palette && typeof info.palette === "object" ? info.palette : {};
  return {
    selector,
    key: str(info.key, 1420) && /^element:\d{1,6}(\.\d{1,6}){0,200}$/.test(info.key) ? info.key : null,
    tag,
    name,
    quote: str(info.quote, 280) ?? "",
    size,
    rect,
    crumbs,
    parent: str(info.parent, 2000),
    firstChild: str(info.firstChild, 2000),
    text: str(info.text, 4000),
    icons: num(info.icons) ?? 0,
    children: Array.isArray(info.children) ? info.children.slice(0, 6).filter((c) => str(c, 80) !== null) : [],
    childCount: num(info.childCount) ?? 0,
    fontSize: num(info.fontSize) ?? 0,
    width: mode(info.width),
    height: mode(info.height),
    color: sanitizeColour(info.color) ?? { value: "transparent", token: null },
    fill: sanitizeColour(info.fill) ?? { value: "transparent", token: null },
    padding: four(info.padding) ?? [0, 0, 0, 0],
    margin: four(info.margin) ?? [0, 0, 0, 0],
    gap: num(info.gap),
    group: info.group === true,
    index: num(info.index) ?? 0,
    siblings: num(info.siblings) ?? 1,
    parentName: str(info.parentName, 80) ?? "",
    palette: {
      fills: sanitizeSwatches(palette.fills),
      texts: sanitizeSwatches(palette.texts),
      sizes: Array.isArray(palette.sizes) ? palette.sizes.filter((n) => num(n) !== null && n > 0 && n < 400).slice(0, 8) : [],
    },
  };
}

// the Edit spec Lens arms a guest with. Operations the engine would refuse are dropped here.
const specEngine = mockupEditEngine({});
function sanitizeEditSpec(edit) {
  if (!edit || typeof edit !== "object" || edit.on !== true) return null;
  const ops = Array.isArray(edit.ops) ? edit.ops.slice(0, 400).filter((op) => typeof op?.id === "string" && op.id.length <= 64 && specEngine.validOp(op)) : [];
  const select = edit.select && typeof edit.select === "object" && Number.isInteger(edit.select.serial)
    ? { serial: edit.select.serial, ...(validKey(edit.select.key) ? { key: edit.select.key } : {}),
        ...(str(edit.select.selector, 2000) ? { selector: edit.select.selector } : {}) }
    : null;
  const marks = Array.isArray(edit.marks) ? edit.marks.slice(0, 400)
    .filter((m) => Number.isInteger(m?.n) && str(m?.selector, 2000)).map((m) => ({ n: m.n, selector: m.selector })) : [];
  return { on: true, ops: ops.map((op) => JSON.parse(JSON.stringify(op))), select, marks, hot: str(edit.hot, 2000) };
}

// bounded, injection-safe Lens theme for the picker overlay only.
const DEFAULT_PICKER_THEME = Object.freeze({ accent: "#2563eb", onAccent: "#ffffff", scale: 1 });
const SAFE_PICKER_COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgba?\(\s*[\d.\s,%\/]+\)|hsla?\(\s*[\d.\s,%\/deg]+\)|(?:ok)?(?:lch|lab)\(\s*[\d.\s,%\/deg-]+\)|color\(\s*[a-z0-9-]+\s+[\d.\s,%\/-]+\))$/i;
function sanitizePickerColor(value, fallback) {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || !SAFE_PICKER_COLOR_RE.test(trimmed)) return fallback;
  return trimmed;
}
function sanitizePickerTheme(theme) {
  if (!theme || typeof theme !== "object") return { ...DEFAULT_PICKER_THEME };
  const rawScale = typeof theme.scale === "number" && Number.isFinite(theme.scale) ? theme.scale : 1;
  return {
    accent: sanitizePickerColor(theme.accent, DEFAULT_PICKER_THEME.accent),
    onAccent: sanitizePickerColor(theme.onAccent, DEFAULT_PICKER_THEME.onAccent),
    scale: Math.round(Math.min(1.6, Math.max(0.75, rawScale)) * 1000) / 1000,
  };
}

function consoleText(levelOrDetails, maybeMessage) {
  if (typeof maybeMessage === "string") return maybeMessage;
  return (levelOrDetails && typeof levelOrDetails.message === "string" && levelOrDetails.message) || "";
}

// Per guest: arm the size reports and turn picking on or off, re-arming after each load.
function createMockupPicking({ randomNonce }) {
  const guests = new Map();

  function arm(guest, entry) {
    // What was chosen before is read anew each time: another window can show the same mock-up.
    if (!entry.choices) return inject(guest, entry, {});
    return entry.choices().catch(() => ({})).then((chosen) => guests.get(guest.id) === entry ? inject(guest, entry, chosen) : false);
  }

  function inject(guest, entry, chosen) {
    entry.nonce = "lens-pick:" + randomNonce() + ":";
    const args = JSON.stringify([entry.nonce, entry.picking, entry.targets, entry.focusKey, entry.texts ?? [], entry.edit ?? null, entry.theme ?? DEFAULT_PICKER_THEME, chosen]);
    return guest
      .executeJavaScriptInIsolatedWorld(PICKER_WORLD, [
        { code: `${mockupEditEngine.toString()}\n${mockupMarks.toString()}\n${mockupChoiceKeys.toString()}\n(${mockupPicker.toString()})(...${args})` },
      ])
      .catch(() => false);
  }

  function set(guest, picking, onReport, targets, focusKey, texts, edit, theme, choices) {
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
          entry.onReport({ type: "size", width: pixels(report.width), height: pixels(report.height),
            top: Math.max(0, Math.round(report.top / zoom)) });
        } else if (report.type === "choice" ? !entry.edit : report.type === "anchors" || (report.type === "inspect" ? Boolean(entry.edit) : entry.picking)) entry.onReport(report);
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
    entry.texts = Array.isArray(texts) ? texts.slice(0, MAX_TARGETS)
      .filter(t => validKey(t?.key) && typeof t.text === "string" && t.text.length <= 4000)
      .map(t => ({ key: t.key, text: t.text })) : [];
    entry.edit = sanitizeEditSpec(edit);
    entry.theme = sanitizePickerTheme(theme);
    entry.onReport = onReport;
    entry.choices = choices;
    return arm(guest, entry);
  }

  return { set, size: () => guests.size };
}

module.exports = { PICKER_WORLD, mockupPicker, parseReport, createMockupPicking, sanitizeEditSpec, sanitizeInspect, sanitizePickerTheme };
