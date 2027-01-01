import { canMove } from "./movement";

/** How long one word takes to come, and in how many steps. */
const FADES = 320;
const STEPS = 16;
/** One word after the other at this pace, and faster the more of them wait. */
const SLOWEST = 46;
const FASTEST = 9;
const CATCHES_UP = 420;
/** So many wait at most. When more arrive at once the older ones simply stand there, so the end is never far behind. */
const WAIT_AT_MOST = 80;
/** So often are the marks looked at, in ms. Much less often, and one sees the steps on a fast screen. */
const LOOKS = 10;
/** What began longer ago than this when it is first drawn was there before: an old message, or a chat one comes back to. */
const JUST_BEGUN = 2500;
/** An answer that is as long as this when it is first seen has begun long ago. */
const BEGUN = 400;
/** The pieces that were drawn lately, by their id: a chat one leaves and comes back to draws them anew. */
const drawn = new Set<string>();
const REMEMBERS = 500;
/** Does this piece of an answer begin now, before one's eyes? One that does not say when it began was there before. */
export function beginsNow(id: string | undefined, began: number | null | undefined): boolean {
  const before = id === undefined || drawn.has(id);
  if (id !== undefined && !before) {
    drawn.add(id);
    if (drawn.size > REMEMBERS) drawn.delete(drawn.values().next().value!);
  }
  return !before && typeof began === "number" && Math.abs(Date.now() - began) < JUST_BEGUN;
}

/** What has a ground, a line or a sign of its own beside its words: it comes with the first of them. */
const DRAWN = "a, code, pre, table, li, blockquote, .lens-chat-code, .lens-chat-table";

type Marks = { add(range: AbstractRange): void; delete(range: AbstractRange): void };
type Registry = { set(name: string, marks: Marks): void };
type Word = { from: number; to: number; at: number };

/** The browser colours ranges of text without a change to the page: nothing is laid out again and React's
 * nodes stay as they are. There it does not know the text's own colour, so each colour that occurs has its
 * own set of marks, one for each step, for all chats together. */
const sets = new Map<string, Marks[]>();
let sheet: CSSStyleSheet | null = null;
const registry = () => (globalThis.CSS as unknown as { highlights?: Registry } | undefined)?.highlights;
const canMark = () => Boolean(registry()) && typeof (globalThis as { Highlight?: unknown }).Highlight === "function";

function marksOf(color: string): Marks[] {
  const known = sets.get(color);
  if (known) return known;
  const Highlight = (globalThis as unknown as { Highlight: new () => Marks }).Highlight;
  if (!sheet) {
    sheet = new CSSStyleSheet();
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }
  const made = Array.from({ length: STEPS }, (_, step) => {
    const name = `lens-word-${sets.size}-${step}`;
    const one = new Highlight();
    registry()!.set(name, one);
    sheet!.insertRule(`::highlight(${name}) { color: color-mix(in srgb, ${color} ${Math.round((100 * step) / STEPS)}%, transparent); }`);
    return one;
  });
  sets.set(color, made);
  return made;
}

/** Words that can have a colour of their own. */
const COLOURED = "strong, em, a, code, li, blockquote, h1, h2, h3";
let next: HTMLElement | null = null;

/** Each new colour makes the browser look at every style of the page once. The colours of an answer that stands there
 * are those of the next one: they are made ready when nothing else is to do, not when its first words come. */
export function readyWords(answer: HTMLElement) {
  if (!canMark() || !canMove(answer)) return;
  const waits = next !== null;
  next = answer;
  if (waits) return;
  const make = () => {
    const root = next;
    next = null;
    if (!root?.isConnected) return;
    const colors = new Set([root, ...[...root.querySelectorAll(COLOURED)].slice(0, 40)].map((one) => getComputedStyle(one).color));
    for (const color of colors) marksOf(color);
  };
  if (typeof requestIdleCallback === "function") requestIdleCallback(make, { timeout: 2000 });
  else setTimeout(make, 200);
}

const eased = (part: number) => 1 - (1 - part) ** 2;

/** The words that arrive at the end of an answer come one after the other. They take their room at once,
 * and what stands there already is never touched. */
export class WordFade {
  private words: Word[] = [];
  private seen = -1;
  private due = 0;
  private frame = 0;
  private grounds: { move: Animation; word: Word }[] = [];
  private met = new WeakSet<Element>();
  private colors = new WeakMap<Element, string>();
  private drawn: [Marks, AbstractRange][] = [];
  private shown = "";
  private looked = 0;

  private writes = false;
  /** Told once the text is on the page and before it is painted, whenever that is. */
  private watch = new MutationObserver(() => this.grown());

  /** `fresh`: it begins now, so its first words are new too. Otherwise only what still comes is. */
  constructor(private root: HTMLElement, private fresh = true) {}

  /** The answer is being written now, or not any more. */
  set(writes: boolean) {
    if (this.writes === writes) return;
    this.writes = writes;
    if (writes) {
      this.watch.observe(this.root, { childList: true, characterData: true, subtree: true });
      this.grown();
    } else if (!this.words.length) this.watch.disconnect();
  }

  private grown() {
    const text = this.root.textContent ?? "";
    if (!text && this.seen < 0) return;
    if (this.seen < 0) this.seen = this.fresh && text.length <= BEGUN ? 0 : text.length;
    if (!canMark() || !canMove(this.root)) {
      this.seen = text.length;
      return;
    }
    // Signs that turn into a look, as the stars of bold words do, take text away again.
    const from = Math.min(this.seen, text.length);
    this.words = this.words.filter((word) => word.to <= from);
    const found = [...text.slice(from).matchAll(/\S+\s*/g)];
    this.seen = text.length;
    const now = performance.now();
    const waited = this.words.filter((word) => word.at > now);
    const arrived = found.map((match): Word => ({ from: from + match.index!, to: from + match.index! + match[0].length, at: now }));
    const late = Math.max(0, waited.length + arrived.length - WAIT_AT_MOST);
    const pace = Math.max(FASTEST, Math.min(SLOWEST, CATCHES_UP / (waited.length + arrived.length - late)));
    for (const word of waited.slice(0, late)) word.at = now - FADES;
    // What waited already comes at the new pace too.
    let at = now;
    for (const word of waited.slice(late)) {
      word.at = Math.min(word.at, at);
      at = word.at + pace;
    }
    for (const { move, word } of this.grounds) if (move.playState !== "finished") move.startTime = word.at;
    at = Math.max(at, Math.min(this.due, now + SLOWEST));
    // Only these are kept: a whole book may arrive at once, and all before them stands there already.
    const coming = arrived.slice(Math.max(0, late - waited.length));
    for (const word of coming) {
      word.at = at;
      at += pace;
    }
    this.words.push(...coming);
    this.due = at;
    // An answer that is done is drawn anew: also what has begun to come and is another element now.
    if (this.words.length) this.groundsFrom(this.words[0].from);
    this.colors = new WeakMap();
    // Before the next picture, or the words would be seen for a moment.
    this.draw(now, true);
    this.goOn();
  }

  /** Everything that begins with a word from here on. */
  private groundsFrom(from: number) {
    const starts = new Map<Element, number>();
    const walk = document.createTreeWalker(this.root, NodeFilter.SHOW_TEXT);
    let node = lastText(this.root);
    for (let end = this.seen; node; node = walk.previousNode() as Text | null) {
      const start = end - node.data.length;
      const holders: Element[] = [];
      for (let one = node.parentElement; one && one !== this.root; one = one.parentElement) if (one.matches(DRAWN)) holders.push(one);
      if (start < from) {
        for (const one of holders) starts.delete(one);
        break;
      }
      for (const one of holders) starts.set(one, start);
      walk.currentNode = node;
      end = start;
    }
    this.grounds = this.grounds.filter(({ move }) => move.playState !== "finished");
    for (const [one, start] of starts) {
      const word = this.words.find(({ to }) => to > start);
      if (!word || this.met.has(one) || !canMove(one)) continue;
      this.met.add(one);
      const move = one.animate([{ opacity: 0 }, { opacity: 1 }], { duration: FADES, easing: "ease-out", fill: "backwards" });
      move.startTime = word.at;
      this.grounds.push({ move, word });
    }
  }

  private colorOf(element: Element): string {
    let color = this.colors.get(element);
    if (!color) this.colors.set(element, color = getComputedStyle(element).color);
    return color;
  }

  private goOn() {
    if (!this.words.length && !this.writes) this.watch.disconnect();
    if (this.frame || !this.words.length) return;
    this.frame = requestAnimationFrame((now) => {
      this.frame = 0;
      if (now - this.looked >= LOOKS) this.draw(now);
      this.goOn();
    });
  }

  private clear() {
    for (const [one, range] of this.drawn) one.delete(range);
    this.drawn = [];
  }

  private draw(now: number, again = false) {
    this.looked = now;
    this.words = this.words.filter((word) => now - word.at < FADES);
    // Neighbours at the same step are one range.
    const runs: { from: number; to: number; step: number }[] = [];
    for (const { from, to, at } of this.words) {
      const step = Math.min(STEPS - 1, Math.floor(eased(Math.max(0, (now - at) / FADES)) * STEPS));
      const last = runs.at(-1);
      if (last?.step === step && last.to === from) last.to = to;
      else runs.push({ from, to, step });
    }
    const shown = runs.map(({ from, to, step }) => `${from} ${to} ${step}`).join();
    if (shown === this.shown && !again) return;
    this.shown = shown;
    this.clear();
    if (!runs.length) return;
    // The new words are at the end: only the last texts are gone through.
    const walk = document.createTreeWalker(this.root, NodeFilter.SHOW_TEXT);
    let node = lastText(this.root);
    let end = this.seen;
    for (let run = runs.pop(); node && run;) {
      const start = end - node.data.length;
      const [from, to] = [Math.max(run.from, start), Math.min(run.to, end)];
      if (from < to) {
        const range = new StaticRange({ startContainer: node, startOffset: from - start, endContainer: node, endOffset: to - start });
        const marks = marksOf(this.colorOf(node.parentElement ?? this.root))[run.step];
        marks.add(range);
        this.drawn.push([marks, range]);
      }
      if (run.from >= start) run = runs.pop();
      else {
        walk.currentNode = node;
        node = walk.previousNode() as Text | null;
        end = start;
      }
    }
  }

  stop() {
    this.watch.disconnect();
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    this.words = [];
    for (const { move } of this.grounds) move.cancel();
    this.grounds = [];
    this.clear();
  }
}

function lastText(root: Node): Text | null {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let last: Node = root;
  while (last.lastChild) last = last.lastChild;
  if (last.nodeType === Node.TEXT_NODE) return last as Text;
  walk.currentNode = last;
  return walk.previousNode() as Text | null;
}
