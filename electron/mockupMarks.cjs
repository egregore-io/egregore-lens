// Where a comment's element can be seen in a mock-up. One measure for the desktop guest and the
// phone frame: it runs inside the page, beside the picker, and sends nothing itself.
// Keep it self-contained: both hosts put its source into the page.

// eslint-disable-next-line no-unused-vars
function mockupMarks(doc) {
  const view = doc.defaultView;
  const words = (text) => (text || "").trim().replace(/\s+/g, " ");
  // A picture or a drawn area has no words of its own: then what it is called, or what stands around it.
  const quoteOf = (el) => {
    const own = words(el.innerText || el.textContent).slice(0, 280);
    if (own) return own;
    for (let near = el; near && near !== doc.body; near = near.parentElement) {
      const name = words(near.getAttribute("aria-label") || near.getAttribute("title") || near.getAttribute("alt"));
      if (name) return name.slice(0, 80);
      const around = words(near.innerText || near.textContent);
      if (around) return around.slice(0, 80);
    }
    return "";
  };
  const pageHeight = () => Math.max(1, doc.documentElement.scrollHeight, doc.body ? doc.body.scrollHeight : 0);
  const at = (key) => {
    let el = doc.body;
    for (const index of key.slice("element:".length).split(".")) el = el?.childNodes[Number(index)];
    return el && el.nodeType === 1 ? el : null;
  };
  // An element keeps the words it was found by while its text is the same: folding a part of it
  // changes what can be read, not which element it is.
  const known = new Map();
  let stale = true;
  function find(key, wanted) {
    const last = known.get(key);
    if (last && !stale && last.el.isConnected) return last;
    const same = last && last.el.isConnected && last.el.textContent === last.text;
    const el = at(key);
    if (same && el === last.el) return last;
    const now = el ? { el, quote: quoteOf(el), text: el.textContent } : null;
    // Moved in the page, but still the same element: its old place holds something else now.
    if (same && wanted && last.quote === wanted && now?.quote !== wanted) return last;
    if (now) known.set(key, now);
    else known.delete(key);
    return now;
  }
  /** The part of an element that can be seen, as page fractions; null when none of it can. */
  function seen(el, clips = new Map()) {
    if (!el.getClientRects().length) return null;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return null;
    const r = el.getBoundingClientRect();
    const root = doc.documentElement;
    const width = Math.max(1, root.clientWidth);
    const height = pageHeight();
    let left = Math.max(r.left, -view.scrollX);
    let top = Math.max(r.top, -view.scrollY);
    let right = Math.min(r.left + r.width, width - view.scrollX);
    let bottom = Math.min(r.top + r.height, height - view.scrollY);
    // An area clips what it contains: a fixed or absolute element passes over the areas between it
    // and the one it is placed in.
    let place = view.getComputedStyle(el).position;
    for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
      let c = clips.get(p);
      if (!c) clips.set(p, c = clipOf(p));
      if (place === "fixed" ? !c.holdsFixed : place === "absolute" && !c.holds) continue;
      if (c.box) {
        left = Math.max(left, c.box[0]);
        top = Math.max(top, c.box[1]);
        right = Math.min(right, c.box[2]);
        bottom = Math.min(bottom, c.box[3]);
      }
      place = c.place;
    }
    if (right - left < 1 || bottom - top < 1) return null;
    const unit = (n) => Math.min(1, Math.max(0, n));
    return [unit((left + view.scrollX) / width), unit((top + view.scrollY) / height),
      unit((right - left) / width), unit((bottom - top) / height)];
  }
  function clipOf(p) {
    const s = view.getComputedStyle(p);
    const set = (value) => Boolean(value) && value !== "none";
    const holdsFixed = set(s.transform) || set(s.perspective) || set(s.filter) || set(s.backdropFilter) ||
      /paint|layout|strict|content/.test(s.contain || "") || /transform|perspective|filter/.test(s.willChange || "");
    const paints = /paint|strict|content/.test(s.contain || "");
    const x = paints || (s.overflowX && s.overflowX !== "visible");
    const y = paints || (s.overflowY && s.overflowY !== "visible");
    // The body's own overflow is the page's, unless the page itself clips.
    const rootClips = p !== doc.body || view.getComputedStyle(doc.documentElement).overflowX !== "visible";
    let box = null;
    if ((x || y) && rootClips && s.display !== "inline" && s.display !== "contents") {
      const r = p.getBoundingClientRect();
      const kx = p.offsetWidth ? r.width / p.offsetWidth : 1;
      const ky = p.offsetHeight ? r.height / p.offsetHeight : 1;
      const l = r.left + p.clientLeft * kx;
      const t = r.top + p.clientTop * ky;
      box = [x ? l : -Infinity, y ? t : -Infinity, x ? l + p.clientWidth * kx : Infinity, y ? t + p.clientHeight * ky : Infinity];
    }
    return { box, place: s.position, holds: holdsFixed || s.position !== "static", holdsFixed };
  }
  /** Every element at once: `el` null when it is not in the page, `rect` null when it is out of sight. */
  function measure(targets) {
    const clips = new Map();
    const found = targets.map(({ key, quote }) => {
      const hit = find(key, quote);
      return hit ? { el: hit.el, quote: hit.quote, rect: seen(hit.el, clips) } : { el: null, quote: "", rect: null };
    });
    stale = false;
    return found;
  }
  /** Something other than scrolling happened: look again which elements these are. */
  const changed = () => { stale = true; };
  /** A movement with an end is under way. One without an end is no reason to go on measuring. */
  const moving = () => (doc.getAnimations ? doc.getAnimations() : []).some((a) =>
    a.playState === "running" && Number.isFinite(a.effect?.getComputedTiming().endTime));
  /**
   * Calls `again` when elements may have moved: a scroll of any area, a change of the page or its
   * styles, a load, a choice, a movement that starts. Returns how to stop.
   */
  function watch(again) {
    const fresh = () => { changed(); again(); };
    const edits = new view.MutationObserver(fresh);
    if (doc.body) edits.observe(doc.body, { attributes: true, characterData: true, childList: true, subtree: true });
    edits.observe(doc.documentElement, { attributes: true });
    if (doc.head) edits.observe(doc.head, { characterData: true, childList: true, subtree: true });
    const events = ["load", "toggle", "change", "transitionrun", "animationstart"];
    for (const type of events) view.addEventListener(type, fresh, true);
    view.addEventListener("resize", fresh);
    view.addEventListener("scroll", again, true);
    return () => {
      edits.disconnect();
      for (const type of events) view.removeEventListener(type, fresh, true);
      view.removeEventListener("resize", fresh);
      view.removeEventListener("scroll", again, true);
    };
  }
  return { measure, seen, changed, moving, watch, quoteOf };
}

if (typeof module !== "undefined" && module.exports) module.exports = { mockupMarks };
