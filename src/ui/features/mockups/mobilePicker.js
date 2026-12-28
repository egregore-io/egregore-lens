// Runs first in the opaque iframe. The parent only sends child-index paths
// and a focus index. No quotes, note text, thread IDs or capabilities.
(() => {
  const { port1, port2 } = new MessageChannel();
  const report = port1.postMessage.bind(port1);
  parent.postMessage("lens-mockup-picker", "*", [port2]);
  const pageHeight = () => Math.max(1, document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
  // Note or Edit text: a plain tap picks. In Look the page stays usable and only a
  // press-and-hold picks.
  let picking = false, pending, frame, suppressUntil = 0;
  const HOLD = 450, SLOP = 9;
  let keys = [], revision, focused = -1, spacer, lastGeometry, lastTop, lastHeight;
  // Edit (an element). A tap selects; Lens sends the change set, the page previews it. The
  // engine (electron/mockupEditEngine.cjs) is prepended to this script by the frame.
  let edit = null, engine = null, selected = null, selectSerial;
  const drawEdit = () => { if (engine && edit) engine.drawOverlay({ selected, hot: edit.hot, marks: edit.marks }); };
  const tellEdit = failed => report({ type: "inspect", info: selected && engine ? engine.inspect(selected) : null, failed });
  const selectEl = el => {
    if (!(el instanceof Element) || el === document.body || !document.body.contains(el)) return;
    selected = el;
    suppressUntil = performance.now() + 1500;
    drawEdit();
    tellEdit([]);
  };
  // The measure (electron/mockupMarks.cjs) is prepended to this script by the frame, as the engine is.
  const marks = mockupMarks(document);
  const quoteOf = marks.quoteOf;
  // Prepended as well (electron/mockupChoiceKeys.cjs): a press on a choice is no note on that key.
  const choices = mockupChoiceKeys(document, report);
  const unit = value => Math.max(0, Math.min(1, value));
  const orient = () => {
    const el = focused >= 0 && marks.measure([{ key: keys[focused] }])[0].el;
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
        // Only what can be seen of an element: scrolled away, cut off by its area or folded is no rect.
        const anchors = marks.measure(keys.map(key => ({ key }))).map(({ el, quote, rect }) =>
          !el ? null : rect ? { rect, quote } : { hidden: true, quote });
        // Ordinary page scrolling changes the viewport, not page-relative
        // coordinates. Avoid resending every anchor on each touch frame.
        const geometry = JSON.stringify(anchors);
        if (geometry !== lastGeometry) {
          lastGeometry = geometry;
          report({ type: "anchors", revision, anchors });
        }
        if (marks.moving()) measure();
      }
    });
  };
  const pickElement = el => {
    if (!(el instanceof Element) || el === document.body || el === document.documentElement || !document.body.contains(el)) return;
    const parts = [];
    for (let n = el; n !== document.body; n = n.parentNode) {
      if (!n.parentNode || parts.length > 200) return;
      parts.unshift(Array.prototype.indexOf.call(n.parentNode.childNodes, n));
    }
    const [x, y, width, height] = marks.seen(el) ?? [0, 0, 0, 0];
    suppressUntil = performance.now() + 1500;
    measure();
    report({ type: "pick", key: "element:" + parts.join("."), quote: quoteOf(el), x, y, width, height });
  };
  port1.onmessage = ({ data }) => {
    if (data.type === "choices") {
      choices.show(data.chosen);
      return;
    }
    if (data.type === "edit" && typeof mockupEditEngine === "function") {
      if (data.on !== true) {
        if (engine) { engine.reconcile([]); engine.clearOverlay(); }
        choices.listen(true);
        edit = null;
        selected = null;
        return;
      }
      engine ||= mockupEditEngine(document);
      choices.listen(false);
      edit = data;
      const failed = engine.reconcile(Array.isArray(data.ops) ? data.ops.filter(op => engine.validOp(op)) : []);
      if (selected && !selected.isConnected) selected = null;
      if (data.select && data.select.serial !== selectSerial) {
        selectSerial = data.select.serial;
        selected = data.select.key ? engine.byKey(data.select.key) : data.select.selector ? engine.find(data.select.selector) : null;
        if (selected) {
          const r = selected.getBoundingClientRect();
          if (r.top < 0 || r.bottom > innerHeight * 0.4) scrollBy({ top: r.top - innerHeight * 0.15, behavior: "instant" });
        }
      }
      drawEdit();
      tellEdit(failed);
      return;
    }
    // A tap on another board's picture picks at the same point once this board is live.
    if (data.type === "pick-at" && Number.isFinite(data.x) && Number.isFinite(data.y)) {
      const at = document.elementFromPoint(unit(data.x) * innerWidth, unit(data.y) * innerHeight);
      if (edit) selectEl(at);
      else pickElement(at);
      return;
    }
    if (data.type === "mode") {
      picking = data.picking === true;
      cancel();
      return;
    }
    if (data.type === "targets") {
      keys = data.keys;
      marks.changed();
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
    marks.watch(measure);
    document.fonts?.ready.then(measure);
    measure();
  });
  addEventListener("resize", () => { marks.changed(); orient(); measure(); });
  addEventListener("scroll", () => { cancel(); drawEdit(); }, true);
  for (const event of ["pointercancel", "blur", "pagehide"]) addEventListener(event, cancel, true);
  addEventListener("pointerup", e => {
    const tap = (picking || edit) && pending && e.pointerId === pending.id && performance.now() - pending.at < HOLD &&
      Math.hypot(e.clientX - pending.x, e.clientY - pending.y) <= SLOP && pending.el;
    cancel();
    if (tap && edit) selectEl(tap);
    else if (tap) pickElement(tap);
  }, true);
  addEventListener("pointermove", e => {
    if (pending && Math.hypot(e.clientX - pending.x, e.clientY - pending.y) > SLOP) cancel();
  }, true);
  addEventListener("pointerdown", e => {
    cancel();
    suppressUntil = 0;
    const el = e.target;
    if (!e.isTrusted || !e.isPrimary || e.button !== 0 || !(el instanceof Element) ||
        el === document.body || (!edit && choices.at(el)) || el.closest("input,textarea,select,[contenteditable=true]")) return;
    pending = { x: e.clientX, y: e.clientY, id: e.pointerId, at: performance.now(), el, timer: setTimeout(() => {
      cancel();
      if (edit) selectEl(el);
      else pickElement(el);
    }, HOLD) };
  }, true);
  for (const type of ["contextmenu", "click", "selectstart"]) addEventListener(type, e => {
    if ((pending && type !== "click") || performance.now() < suppressUntil) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
})();
