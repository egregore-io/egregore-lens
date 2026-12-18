// T-1773: edit an element on the fly in a mock-up. The one engine that selects, measures and
// changes elements in a mock-up's page. It runs in three places, always as its own source text:
//   - the desktop guest's isolated world (electron/mockupPicker.cjs), for the live preview;
//   - the phone's sandboxed frame (src/ui/features/mockups/mobilePicker.js), for the live preview;
//   - the saved `<stem>-edit-N.html`, where it replays the change set on load (pages that build
//     their markup in a script keep the script, and the changes follow every re-render).
// It never writes a file and never talks to Lens: the page gets no capability from it. Lens keeps
// the change set and writes the new version itself. Keep it self-contained (it is stringified).

function mockupEditEngine(doc) {
  const STYLE_PROPS = [
    "font-size", "width", "height", "color", "background-color",
    "padding-top", "padding-right", "padding-bottom", "padding-left",
    "margin-top", "margin-right", "margin-bottom", "margin-left", "gap",
  ];
  const KINDS = ["text", "style", "remove", "duplicate", "move"];
  // Values are short CSS lengths, colours or var() references; nothing that loads or runs.
  const SAFE_VALUE = /^(?:|auto|0|100%|-?\d{1,4}(?:\.\d{1,2})?px|#[0-9a-fA-F]{3,8}|rgba?\([\d.,\s%]{1,40}\)|transparent|var\(--[A-Za-z0-9_-]{1,64}(?:,\s*(?:#[0-9a-fA-F]{3,8}|rgba?\([\d.,\s%]{1,40}\)|transparent))?\))$/;
  const view = () => doc.defaultView || null;
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim();
  const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const esc = (s) => {
    const w = view();
    if (w && w.CSS && w.CSS.escape) return w.CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
  };
  const isEl = (n) => Boolean(n) && n.nodeType === 1;
  const body = () => doc.body;
  const inBody = (el) => isEl(el) && body() && el !== body() && body().contains(el);

  // ---- addressing -------------------------------------------------------------------------
  // A page's script toggles state classes; a selector keeps to the ones that name the element.
  const STATE_CLASS = /^(is-|has-|js-|lens-)|^(active|open|selected|hover|focus|on|off|hidden|show|current|disabled)$/i;
  function classesOf(el) {
    return Array.from(el.classList || []).filter((c) => /^[A-Za-z_][\w-]*$/.test(c) && !STATE_CLASS.test(c));
  }
  function unique(sel, el) {
    try {
      const all = doc.querySelectorAll(sel);
      return all.length === 1 && all[0] === el;
    } catch (_) {
      return false;
    }
  }
  /**
   * A CSS selector for the element as the page is now: the path from its nearest ancestor with an
   * id (or from <body>), each step its tag, first classes and place among same-tag siblings
   * ("main#app > section.box:nth-of-type(2) > … > button:nth-of-type(1)"). Full paths, so a replay
   * after the page's script draws it again finds the same place.
   */
  function selectorFor(el) {
    if (!isEl(el)) return "";
    if (el === body()) return "body";
    if (el.id && unique("#" + esc(el.id), el)) return "#" + esc(el.id);
    const parts = [];
    for (let node = el; isEl(node) && node !== body() && node !== doc.documentElement; node = node.parentElement) {
      if (node !== el && node.id && unique("#" + esc(node.id), node)) {
        parts.unshift(esc(node.localName) + "#" + esc(node.id));
        break;
      }
      let part = esc(node.localName);
      const cls = classesOf(node);
      if (cls.length) part += "." + cls.slice(0, 2).map(esc).join(".");
      const parent = node.parentElement;
      if (parent && parent !== body() && parent !== doc.documentElement) {
        const same = Array.from(parent.children).filter((n) => n.localName === node.localName);
        part += ":nth-of-type(" + (same.indexOf(node) + 1) + ")";
      }
      parts.unshift(part);
      if (parent === body()) parts.unshift("body");
    }
    return parts.join(" > ");
  }
  function find(selector) {
    if (typeof selector !== "string" || !selector || selector.length > 2000) return null;
    try {
      const el = doc.querySelector(selector);
      return inBody(el) ? el : null;
    } catch (_) {
      return null;
    }
  }
  /** The review key: the child-index path from <body>, as the note picker reports it. */
  function keyOf(el) {
    const parts = [];
    for (let n = el; n && n !== body(); n = n.parentNode) {
      if (!n.parentNode || parts.length > 200) return null;
      parts.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
    }
    return parts.length ? "element:" + parts.join(".") : null;
  }
  function byKey(key) {
    if (typeof key !== "string" || !/^element:\d{1,6}(\.\d{1,6}){0,200}$/.test(key)) return null;
    let n = body();
    for (const index of key.slice(8).split(".")) {
      n = n && n.childNodes[Number(index)];
      if (!n) return null;
    }
    return inBody(n) ? n : null;
  }

  // ---- text ---------------------------------------------------------------------------------
  const ICONISH = (n) => isEl(n) && (n.localName === "svg" || n.localName === "img" || n.localName === "i" || n.localName === "br" ||
    (n.childElementCount === 0 && !clean(n.textContent)));
  /** How an element's text is edited: its whole text (a text-only leaf), or its one text node beside icons. */
  function textMode(el) {
    if (!isEl(el) || el.localName === "svg" || el.ownerSVGElement || /^(input|select|textarea|script|style)$/.test(el.localName)) return null;
    const kids = Array.from(el.childNodes);
    const elements = kids.filter(isEl);
    const texts = kids.filter((n) => n.nodeType === 3 && clean(n.nodeValue));
    if (!elements.some((n) => n.localName !== "br")) return clean(el.textContent) || !elements.length ? { kind: "whole" } : null;
    if (texts.length === 1 && elements.every(ICONISH)) return { kind: "node", index: kids.indexOf(texts[0]), icons: elements.length };
    return null;
  }
  function textOf(el) {
    const mode = textMode(el);
    if (!mode) return null;
    if (mode.kind === "node") return clean(el.childNodes[mode.index].nodeValue);
    let s = "";
    for (const n of el.childNodes) s += n.nodeType === 3 ? n.nodeValue.replace(/\s+/g, " ") : n.localName === "br" ? "\n" : n.textContent;
    return s.split("\n").map((l) => l.trim()).join("\n").trim();
  }
  function setText(el, text) {
    const mode = textMode(el);
    if (!mode) return null;
    const before = Array.from(el.childNodes).map((n) => n.cloneNode(true));
    if (mode.kind === "node") {
      const node = el.childNodes[mode.index];
      const value = node.nodeValue;
      const lead = /^\s*/.exec(value)[0];
      const tail = /\s*$/.exec(value)[0];
      node.nodeValue = lead + text + tail;
    } else {
      const nodes = [];
      String(text).split("\n").forEach((part, i) => {
        if (i) nodes.push(doc.createElement("br"));
        if (part) nodes.push(doc.createTextNode(part));
      });
      el.replaceChildren(...nodes);
    }
    return () => el.replaceChildren(...before);
  }

  // ---- names --------------------------------------------------------------------------------
  const human = (cls) => {
    const words = cls.replace(/[-_]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim().toLowerCase();
    return words ? words[0].toUpperCase() + words.slice(1) : "";
  };
  const TAG_NAMES = { body: "Page", main: "Main", nav: "Navigation", header: "Header", footer: "Footer", section: "Section",
    aside: "Side panel", ul: "List", ol: "List", li: "Item", table: "Table", form: "Form", img: "Image", svg: "Icon",
    button: "Button", a: "Link", select: "Menu", input: "Field", textarea: "Field", label: "Label", p: "Text", span: "Text",
    h1: "Heading", h2: "Heading", h3: "Heading", h4: "Heading", h5: "Heading", h6: "Heading", div: "Group" };
  /** A short, plain name: the element's own text, else its heading and kind, else its class or tag. */
  function nameOf(el) {
    if (!isEl(el)) return "";
    if (el === body()) return "Page";
    const own = textOf(el);
    if (own && own.length <= 32) return own.replace(/\n/g, " ");
    const kind = human(classesOf(el)[0] || "") || TAG_NAMES[el.localName] || el.localName;
    const heading = el.querySelector && el.querySelector("h1,h2,h3,h4,h5,h6,b,strong");
    const title = heading ? clean(heading.textContent) : "";
    if (title && title.length <= 20 && title.toLowerCase() !== kind.toLowerCase()) return cut(title + " " + kind.toLowerCase(), 32);
    if (own) return cut(own.replace(/\n/g, " "), 32);
    return cut(kind, 32);
  }
  function crumbsOf(el) {
    const list = [];
    for (let n = el; isEl(n); n = n.parentElement) {
      if (n === body()) {
        list.unshift({ name: "Page", selector: "body" });
        break;
      }
      list.unshift({ name: nameOf(n), selector: selectorFor(n) });
      if (list.length >= 12) break;
    }
    return list;
  }

  // ---- measuring ----------------------------------------------------------------------------
  const px = (v) => {
    const n = parseFloat(v);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  };
  function rgbHex(value) {
    const m = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+%?))?\s*\)/.exec(value || "");
    if (!m) return null;
    const alpha = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
    if (alpha === 0) return "transparent";
    const hex = "#" + [m[1], m[2], m[3]].map((x) => Number(x).toString(16).padStart(2, "0")).join("");
    return alpha < 1 ? hex + Math.round(alpha * 255).toString(16).padStart(2, "0") : hex;
  }
  let paletteCache = null;
  /** The page's own colours (its CSS variables that hold a colour, then the colours it uses) and type sizes. */
  function palette() {
    if (paletteCache) return paletteCache;
    const w = view();
    const vars = new Map();
    if (w) {
      const rootStyle = w.getComputedStyle(doc.documentElement);
      const names = new Set();
      for (const sheet of Array.from(doc.styleSheets || [])) {
        let rules;
        try {
          rules = sheet.cssRules;
        } catch (_) {
          continue;
        }
        for (const rule of Array.from(rules || [])) {
          if (!rule.style || !/(^|,)\s*(:root|html|body)\b/.test(rule.selectorText || "")) continue;
          for (let i = 0; i < rule.style.length; i += 1) if (rule.style[i].startsWith("--")) names.add(rule.style[i]);
        }
      }
      const probe = doc.createElement("i");
      probe.style.display = "none";
      doc.documentElement.appendChild(probe);
      for (const name of names) {
        if (vars.size >= 40) break;
        probe.style.color = "";
        probe.style.color = "var(" + name + ")";
        const raw = rootStyle.getPropertyValue(name).trim();
        if (!raw || !/^(#|rgb|hsl|[a-z]+$)/i.test(raw)) continue;
        const hex = rgbHex(w.getComputedStyle(probe).color);
        if (hex && hex !== "transparent" && ![...vars.values()].includes(hex)) vars.set(name, hex);
      }
      probe.remove();
    }
    const fills = [];
    const texts = [];
    const lum = (hex) => {
      const n = parseInt(hex.slice(1, 7), 16);
      return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    };
    for (const [name, value] of vars) {
      const textish = /text|fg|ink|muted|faint|label/i.test(name);
      const fillish = /bg|surface|fill|panel|card|field|border|line|primary|base/i.test(name);
      (textish || (!fillish && lum(value) > 0.55) ? texts : fills).push({ name: name, value: value, token: name });
    }
    // Colours the page uses with no variable of its own.
    const used = { fill: new Map(), text: new Map() };
    const sizes = new Map();
    if (w && body()) {
      const all = Array.from(body().querySelectorAll("*")).slice(0, 1500);
      for (const el of all) {
        const style = w.getComputedStyle(el);
        const bg = rgbHex(style.backgroundColor);
        if (bg && bg !== "transparent") used.fill.set(bg, (used.fill.get(bg) || 0) + 1);
        if (el.childNodes.length && Array.from(el.childNodes).some((n) => n.nodeType === 3 && clean(n.nodeValue))) {
          const fg = rgbHex(style.color);
          if (fg) used.text.set(fg, (used.text.get(fg) || 0) + 1);
          const size = Math.round(px(style.fontSize));
          if (size) sizes.set(size, (sizes.get(size) || 0) + 1);
        }
      }
    }
    const add = (list, map) => {
      for (const [value] of [...map].sort((a, b) => b[1] - a[1])) {
        if (list.length >= 9) break;
        if (!list.some((s) => s.value === value) && !fills.concat(texts).some((s) => s.value === value)) list.push({ name: value, value: value, token: null });
      }
    };
    add(fills, used.fill);
    add(texts, used.text);
    const typeSizes = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 7).map((s) => s[0]).sort((a, b) => a - b);
    paletteCache = { fills: fills.slice(0, 9), texts: texts.slice(0, 9), sizes: typeSizes };
    return paletteCache;
  }
  function colourOf(value) {
    const hex = rgbHex(value) || "transparent";
    const p = palette();
    const known = p.fills.concat(p.texts).find((s) => s.value === hex && s.token);
    return { value: hex, token: known ? known.token : null };
  }
  /** Everything the inspector shows for one element. */
  function inspect(el) {
    const w = view();
    if (!inBody(el) || !w) return null;
    const style = w.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const pageW = Math.max(1, doc.documentElement.clientWidth);
    const pageH = Math.max(1, doc.documentElement.scrollHeight, body().scrollHeight);
    const unit = (n) => Math.max(0, Math.min(1, n));
    const parent = el.parentElement && el.parentElement !== body() ? el.parentElement : null;
    const kids = Array.from(el.children).filter((n) => !ICONISH(n) || n.localName === "img");
    const siblings = el.parentElement ? Array.from(el.parentElement.children) : [el];
    const display = style.display;
    const group = /flex|grid/.test(display) && kids.length >= 2;
    const mode = textMode(el);
    const inline = (prop) => el.style.getPropertyValue(prop);
    const sizeMode = (prop) => (inline(prop) === "100%" ? "fill" : /px$/.test(inline(prop)) ? "fixed" : "auto");
    const p = palette();
    return {
      selector: selectorFor(el),
      key: keyOf(el),
      tag: el.localName,
      name: nameOf(el),
      quote: cut(clean(el.innerText || el.textContent), 280),
      size: [Math.round(r.width), Math.round(r.height)],
      rect: [unit((r.left + w.scrollX) / pageW), unit((r.top + w.scrollY) / pageH), unit(r.width / pageW), unit(r.height / pageH)],
      crumbs: crumbsOf(el),
      parent: parent ? selectorFor(parent) : null,
      firstChild: kids.length ? selectorFor(kids[0]) : null,
      text: mode ? textOf(el) : null,
      icons: mode && mode.kind === "node" ? mode.icons : 0,
      children: kids.slice(0, 6).map(nameOf),
      childCount: kids.length,
      fontSize: Math.round(px(style.fontSize) * 10) / 10,
      width: { mode: sizeMode("width"), px: Math.round(r.width) },
      height: { mode: sizeMode("height"), px: Math.round(r.height) },
      color: colourOf(style.color),
      fill: colourOf(style.backgroundColor),
      padding: [px(style.paddingTop), px(style.paddingRight), px(style.paddingBottom), px(style.paddingLeft)],
      margin: [px(style.marginTop), px(style.marginRight), px(style.marginBottom), px(style.marginLeft)],
      gap: group ? px(style.columnGap === "normal" ? style.rowGap : style.columnGap) : null,
      group: group,
      index: siblings.indexOf(el),
      siblings: siblings.length,
      parentName: el.parentElement ? nameOf(el.parentElement) : "Page",
      palette: p,
    };
  }

  // ---- changes ------------------------------------------------------------------------------
  /** Whether an operation is one this engine applies (Lens checks the same before it sends one). */
  function validOp(op) {
    if (!op || typeof op !== "object" || !KINDS.includes(op.kind) || typeof op.selector !== "string" || !op.selector || op.selector.length > 2000) return false;
    if (op.kind === "text") return typeof op.text === "string" && op.text.length <= 4000;
    if (op.kind === "move") return op.dir === -1 || op.dir === 1;
    if (op.kind === "style") {
      const set = op.set;
      if (!set || typeof set !== "object") return false;
      const keys = Object.keys(set);
      return keys.length > 0 && keys.length <= 8 && keys.every((k) => STYLE_PROPS.includes(k) && typeof set[k] === "string" && SAFE_VALUE.test(set[k]));
    }
    return true;
  }
  /** Apply one operation. Returns its undo, or null when it does not apply to the page as it is. */
  function apply(op) {
    if (!validOp(op)) return null;
    const el = find(op.selector);
    if (!el) return null;
    const parent = el.parentElement;
    const next = el.nextSibling;
    if (op.kind === "text") return setText(el, op.text);
    if (op.kind === "style") {
      const before = {};
      const hadStyle = el.hasAttribute("style");
      for (const prop of Object.keys(op.set)) {
        before[prop] = [el.style.getPropertyValue(prop), el.style.getPropertyPriority(prop)];
        if (op.set[prop]) el.style.setProperty(prop, op.set[prop]);
        else el.style.removeProperty(prop);
      }
      return () => {
        for (const prop of Object.keys(before)) {
          if (before[prop][0]) el.style.setProperty(prop, before[prop][0], before[prop][1]);
          else el.style.removeProperty(prop);
        }
        if (!hadStyle && !el.getAttribute("style")) el.removeAttribute("style");
      };
    }
    if (op.kind === "remove") {
      el.remove();
      return () => parent.insertBefore(el, next);
    }
    if (op.kind === "duplicate") {
      const copy = el.cloneNode(true);
      if (copy.removeAttribute) copy.removeAttribute("id");
      el.after(copy);
      return () => copy.remove();
    }
    if (op.kind === "move") {
      const sibs = Array.from(parent.children);
      const at = sibs.indexOf(el);
      const to = at + op.dir;
      if (to < 0 || to >= sibs.length) return null;
      if (op.dir < 0) parent.insertBefore(el, sibs[to]);
      else parent.insertBefore(el, sibs[to].nextSibling);
      return () => parent.insertBefore(el, next);
    }
    return null;
  }
  // The live preview: operations applied so far, each with its undo, in order.
  const applied = [];
  /**
   * Make the page show exactly `ops`, in order: keep the applied prefix that still matches, undo
   * the rest backwards, then apply the new tail. Returns the ids that did not apply.
   */
  function reconcile(ops) {
    const list = Array.isArray(ops) ? ops.slice(0, 400) : [];
    let keep = 0;
    while (keep < applied.length && keep < list.length && applied[keep].id === list[keep].id && applied[keep].sig === JSON.stringify(list[keep])) keep += 1;
    while (applied.length > keep) {
      const last = applied.pop();
      try {
        if (last.undo) last.undo();
      } catch (_) {
        // The page re-rendered that part itself; nothing to put back.
      }
    }
    const failed = [];
    for (let i = keep; i < list.length; i += 1) {
      let undo = null;
      try {
        undo = apply(list[i]);
      } catch (_) {
        undo = null;
      }
      if (!undo) failed.push(list[i].id);
      applied.push({ id: list[i].id, sig: JSON.stringify(list[i]), undo: undo });
    }
    for (let i = 0; i < keep; i += 1) if (!applied[i].undo) failed.push(applied[i].id);
    return failed;
  }
  /**
   * The saved file's replay: apply the change set once the page's own scripts have drawn it, and
   * again for any part a script draws afresh later (a "View state" menu), in the same order.
   */
  function replay(ops) {
    const list = (Array.isArray(ops) ? ops : []).filter(validOp);
    const anchors = new Array(list.length).fill(null);
    let observer = null;
    const run = () => {
      if (!body()) return;
      for (let i = 0; i < list.length; i += 1) {
        if (anchors[i] && anchors[i].isConnected) continue;
        const el = find(list[i].selector);
        if (!el) continue;
        const anchor = list[i].kind === "text" || list[i].kind === "style" ? el : el.parentElement;
        try {
          if (apply(list[i])) anchors[i] = anchor;
        } catch (_) {
          // Leave this one; the rest still apply.
        }
      }
      if (observer) observer.takeRecords();
    };
    let queued = false;
    const schedule = () => {
      if (queued) return;
      queued = true;
      setTimeout(() => {
        queued = false;
        run();
      }, 0);
    };
    const start = () => {
      run();
      const w = view();
      if (w && w.MutationObserver && body()) {
        observer = new w.MutationObserver(schedule);
        observer.observe(body(), { childList: true, subtree: true });
      }
    };
    if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", () => setTimeout(start, 0));
    else setTimeout(start, 0);
    return run;
  }

  // ---- the live preview's outlines (under <html>, outside <body>, so no review key shifts) --------
  const boxes = [];
  function clearOverlay() {
    while (boxes.length) boxes.pop().remove();
  }
  function box(el, borderSpec, label, badge, theme) {
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return;
    const accent = (theme && typeof theme.accent === "string" && theme.accent) || "#2563eb";
    const onAccent = (theme && typeof theme.onAccent === "string" && theme.onAccent) || "#ffffff";
    const scale = (theme && typeof theme.scale === "number" && Number.isFinite(theme.scale))
      ? Math.min(1.6, Math.max(0.75, theme.scale))
      : 1;
    const b = doc.createElement("div");
    b.setAttribute("aria-hidden", "true");
    b.style.cssText = "position:fixed;z-index:2147483646;pointer-events:none;box-sizing:border-box;border-radius:3px;" +
      "left:" + (r.left - 3) + "px;top:" + (r.top - 3) + "px;width:" + (r.width + 6) + "px;height:" + (r.height + 6) + "px";
    b.style.borderWidth = borderSpec.width;
    b.style.borderStyle = borderSpec.style;
    b.style.borderColor = borderSpec.color || accent;
    if (borderSpec.background) b.style.backgroundColor = borderSpec.background;
    if (label) {
      const tag = doc.createElement("span");
      const fontPx = Math.round(11 * scale * 10) / 10;
      const linePx = Math.round(18 * scale * 10) / 10;
      tag.style.cssText = "position:absolute;left:-1px;" + (r.top > 26 ? "bottom:calc(100% + 3px)" : "top:calc(100% + 3px)") +
        ";padding:1px 7px;border-radius:4px;font-weight:600;font-family:system-ui,sans-serif;white-space:nowrap";
      tag.style.backgroundColor = accent;
      tag.style.color = onAccent;
      tag.style.fontSize = fontPx + "px";
      tag.style.lineHeight = linePx + "px";
      tag.textContent = label;
      b.appendChild(tag);
    }
    if (badge) {
      const n = doc.createElement("span");
      const badgeSize = Math.round(18 * scale);
      const badgeFont = Math.round(10 * scale * 10) / 10;
      const offset = -Math.round(badgeSize / 2);
      n.style.cssText = "position:absolute;background:#fff;color:#111;font-weight:700;font-family:system-ui,sans-serif;text-align:center;padding:0 3px;box-sizing:border-box;border-style:solid;border-width:2px";
      n.style.right = offset + "px";
      n.style.top = offset + "px";
      n.style.minWidth = badgeSize + "px";
      n.style.height = badgeSize + "px";
      n.style.borderRadius = Math.ceil(badgeSize / 2) + "px";
      n.style.borderColor = accent;
      n.style.fontSize = badgeFont + "px";
      n.style.lineHeight = Math.max(10, badgeSize - 4) + "px";
      n.textContent = badge;
      b.appendChild(n);
    }
    doc.documentElement.appendChild(b);
    boxes.push(b);
  }
  const labelFor = (el) => {
    const r = el.getBoundingClientRect();
    return el.localName + " · " + nameOf(el) + "  " + Math.round(r.width) + " × " + Math.round(r.height);
  };
  /** Draw the selected element, the hovered one, and a numbered, dashed outline for each change. */
  function drawOverlay(state) {
    clearOverlay();
    const theme = state.theme || null;
    for (const mark of state.marks || []) {
      const el = find(mark.selector);
      if (el && el !== state.selected) box(el, { width: "1.5px", style: "dashed" }, "", String(mark.n), theme);
    }
    if (state.hot) {
      const el = find(state.hot);
      if (el && el !== state.selected) box(el, { width: "2px", style: "solid", color: "#f59e0b", background: "rgba(245,158,11,.08)" }, "", "", theme);
    }
    if (state.hover && state.hover !== state.selected && inBody(state.hover)) box(state.hover, { width: "1.5px", style: "dashed" }, labelFor(state.hover), "", theme);
    if (state.selected && inBody(state.selected)) {
      const mark = (state.marks || []).find((m) => find(m.selector) === state.selected);
      box(state.selected, { width: "2px", style: "solid" }, labelFor(state.selected), mark ? String(mark.n) : "", theme);
    }
  }

  return {
    selectorFor, find, keyOf, byKey, nameOf, textOf, inspect, palette, validOp, apply, reconcile, replay,
    drawOverlay, clearOverlay, STYLE_PROPS,
  };
}

if (typeof module !== "undefined" && module.exports) module.exports = { mockupEditEngine };
