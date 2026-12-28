import { syntaxTree } from "@codemirror/language";
import { EditorState, RangeSet, StateEffect, type Extension, type Range, type Text } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { markdownDoors } from "./doors";
import { PictureWidget } from "./picture";
import { touchedSpans, touches } from "./touched";
import { FOLLOW_HINT, WORD_MARKS, readLink, wantsToFollow } from "./words";

// The text stays what it is. What is drawn over it is made for the lines in
// sight only, and anew whenever they, the text or the cursor change.

const hidden = Decoration.replace({});
/** The marks around words, as against those that make the line what it is. */
const hiddenAroundWords = Decoration.replace({});
const shownMark = Decoration.mark({ class: "lens-md-mark" });
const looks = new Map<string, Decoration>();
function look(name: string) {
  let known = looks.get(name);
  if (!known) looks.set(name, (known = Decoration.mark({ class: name })));
  return known;
}

class Bullet extends WidgetType {
  eq() { return true; }
  toDOM() {
    const dot = document.createElement("span");
    dot.className = "lens-md-bullet";
    dot.textContent = "•";
    return dot;
  }
  ignoreEvent() { return false; }
}

class Rule extends WidgetType {
  eq() { return true; }
  toDOM() {
    const line = document.createElement("span");
    line.className = "lens-md-rule";
    line.setAttribute("role", "separator");
    return line;
  }
  ignoreEvent() { return false; }
}

class FenceName extends WidgetType {
  constructor(readonly name: string) { super(); }
  eq(other: FenceName) { return other.name === this.name; }
  toDOM() {
    const label = document.createElement("span");
    label.className = "lens-md-fence-name";
    label.textContent = this.name;
    return label;
  }
  ignoreEvent() { return false; }
}

const NOT_WRITABLE = "This text cannot be changed now";

class CheckBox extends WidgetType {
  constructor(readonly checked: boolean, readonly words: string, readonly writable: boolean) { super(); }
  eq(other: CheckBox) {
    return other.checked === this.checked && other.words === this.words && other.writable === this.writable;
  }
  toDOM(view: EditorView) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "lens-md-check";
    box.dataset.mdPart = "check";
    this.fill(box);
    box.addEventListener("change", () => tick(view, box));
    return box;
  }
  updateDOM(dom: HTMLElement) {
    if (!(dom instanceof HTMLInputElement)) return false;
    this.fill(dom);
    return true;
  }
  fill(box: HTMLInputElement) {
    box.checked = this.checked;
    box.disabled = !this.writable;
    box.title = this.writable ? "" : NOT_WRITABLE;
    box.setAttribute("aria-label", this.words || "Done");
  }
  ignoreEvent() { return true; }
}

function tick(view: EditorView, box: HTMLInputElement) {
  const at = view.posAtDOM(box);
  const found = /^\[([ xX])\]/.exec(view.state.doc.sliceString(at, at + 3));
  if (!found || view.state.readOnly) {
    box.checked = Boolean(found && found[1] !== " ");
    return;
  }
  view.dispatch({
    changes: { from: at + 1, to: at + 2, insert: found[1] === " " ? "x" : " " },
    userEvent: "input.check",
  });
}

type LineLook = { classes: Set<string>; quotes: number; indent: number; hang: boolean; sourceLine?: number };

const HEADING = /^(?:ATX|Setext)Heading([1-6])$/;
const MARKUP = new Set(["HTMLTag", "Comment", "ProcessingInstruction"]);
const MARKUP_BLOCK = new Set(["HTMLBlock", "CommentBlock", "ProcessingInstructionBlock"]);

/** Tabs count to the next stop, as Markdown counts them. */
function widthOf(space: string) {
  let width = 0;
  for (const char of space) width = char === "\t" ? width + 4 - (width % 4) : width + 1;
  return width;
}

function draw(view: EditorView): DecorationSet {
  const { state } = view;
  const { doc } = state;
  const spans = touchedSpans(state);
  const doors = state.facet(markdownDoors);
  const ranges: Range<Decoration>[] = [];
  const lines = new Map<number, LineLook>();
  const slice = (from: number, to: number) => doc.sliceString(from, to);
  const hit = (from: number, to: number) => touches(spans, from, to);
  const add = (decoration: Decoration, from: number, to: number) => {
    if (from < to) ranges.push(decoration.range(from, to));
  };
  // A line break is never hidden: the lines are the text's own.
  const hide = (from: number, to: number, decoration = hidden) => {
    if (from < to && to <= doc.lineAt(from).to) ranges.push(decoration.range(from, to));
  };
  const aroundWords = (shown: boolean, from: number, to: number) => (shown ? add(shownMark, from, to) : hide(from, to, hiddenAroundWords));
  const markOrHide = (shown: boolean, from: number, to: number) => (shown ? add(shownMark, from, to) : hide(from, to));
  const line = (at: number) => {
    let known = lines.get(at);
    if (!known) lines.set(at, (known = { classes: new Set(), quotes: 0, indent: 0, hang: false }));
    return known;
  };

  for (const { from: top, to: bottom } of view.visibleRanges) {
    const eachLine = (from: number, to: number, run: (start: number, end: number, first: boolean, last: boolean) => void) => {
      for (let at = Math.max(from, top); at <= Math.min(to, bottom);) {
        const current = doc.lineAt(at);
        run(current.from, current.to, current.from <= from, current.to >= to);
        at = current.to + 1;
      }
    };
    syntaxTree(state).iterate({
      from: top,
      to: bottom,
      enter(node) {
        const { name, from, to } = node;
        const heading = HEADING.exec(name);
        if (heading) {
          eachLine(from, to, (start) => {
            const own = line(start);
            own.classes.add("lens-md-heading").add(`lens-md-h${heading[1]}`);
            own.sourceLine = doc.lineAt(start).number;
          });
          return;
        }
        const word = WORD_MARKS[name];
        if (word) {
          add(look(word.look), from, to);
          const shown = hit(from, to);
          for (const mark of node.node.getChildren(word.mark)) aroundWords(shown, mark.from, mark.to);
          return;
        }
        if (MARKUP.has(name)) {
          add(look("lens-md-markup"), from, to);
          return false;
        }
        if (MARKUP_BLOCK.has(name)) {
          eachLine(from, to, (start) => line(start).classes.add("lens-md-markup"));
          return false;
        }
        switch (name) {
          case "FrontMatter":
            eachLine(from, to, (start) => line(start).classes.add("lens-md-properties"));
            return false;
          case "HeaderMark": {
            const own = doc.lineAt(from);
            const shown = hit(own.from, own.to);
            if (!node.node.parent?.name.startsWith("ATX")) {
              markOrHide(shown, from, to);
              if (!shown) line(own.from).classes.add("lens-md-under");
            } else if (node.node.prevSibling) {
              markOrHide(shown, from - /\s*$/.exec(slice(own.from, from))![0].length, to);
            } else {
              markOrHide(shown, from, to + /^\s*/.exec(slice(to, own.to))![0].length);
            }
            return;
          }
          case "Blockquote":
            eachLine(from, to, (start) => {
              const own = line(start);
              own.classes.add("lens-md-quote");
              own.quotes += 1;
            });
            return;
          case "QuoteMark": {
            const own = doc.lineAt(from);
            markOrHide(hit(own.from, own.to), from, /[ \t]/.test(slice(to, to + 1)) ? to + 1 : to);
            return;
          }
          case "ListItem":
            eachLine(from, to, (start, _end, first) => {
              const own = line(start);
              const text = doc.lineAt(start).text;
              // What a quote around it hides does not count.
              const lead = /^(?:[ \t]*>[ \t]?)*([ \t]*)/.exec(text)!;
              own.indent = widthOf(lead[1]!);
              own.classes.add("lens-md-item");
              if (first) own.hang = true;
              const space = start + lead[0].length - lead[1]!.length;
              if (lead[1] && !own.classes.has("lens-md-spaced")) {
                own.classes.add("lens-md-spaced");
                ranges.push(Decoration.mark({
                  class: "lens-md-indent",
                  attributes: { style: `--indent:${own.indent}` },
                }).range(space, space + lead[1].length));
              }
            });
            return;
          case "ListMark": {
            const task = node.node.nextSibling?.name === "Task" ? node.node.nextSibling.getChild("TaskMarker") : null;
            if (task) {
              if (!hit(from, task.to)) hide(from, task.from);
              else add(shownMark, from, to);
            } else if (/^[-+*]$/.test(slice(from, to))) {
              if (hit(from, to)) add(look("lens-md-raw-bullet"), from, to);
              else ranges.push(Decoration.replace({ widget: new Bullet() }).range(from, to));
            } else add(look("lens-md-number"), from, to);
            return;
          }
          case "TaskMarker": {
            const checked = /[xX]/.test(slice(from, to));
            const own = doc.lineAt(from);
            const item = node.node.parent?.parent;
            const mark = item?.getChild("ListMark");
            if (hit(mark?.from ?? from, to)) add(shownMark, from, to);
            else {
              ranges.push(Decoration.replace({
                widget: new CheckBox(checked, slice(to, own.to).trim(), !state.readOnly),
              }).range(from, to));
            }
            if (checked && node.node.parent) add(look("lens-md-done"), to + 1, node.node.parent.to);
            return;
          }
          case "FencedCode": {
            const shown = hit(from, to);
            const closed = node.node.getChildren("CodeMark").length > 1;
            eachLine(from, to, (start, _end, first, last) => {
              const own = line(start).classes.add("lens-md-block");
              if (first) own.add("lens-md-block-first");
              if (last) own.add("lens-md-block-last");
              if (!shown && last && closed && !first) own.add("lens-md-block-end");
            });
            const info = node.node.getChild("CodeInfo");
            for (const mark of node.node.getChildren("CodeMark")) {
              if (shown) add(shownMark, mark.from, mark.to);
              else if (mark.from === from) {
                const end = info?.to ?? mark.to;
                ranges.push(Decoration.replace({
                  widget: new FenceName(info ? slice(info.from, info.to).split(/\s/)[0]! : ""),
                }).range(mark.from, Math.min(end, doc.lineAt(mark.from).to)));
              } else hide(mark.from, mark.to);
            }
            if (shown && info) add(shownMark, info.from, info.to);
            return false;
          }
          case "CodeBlock":
            eachLine(from, to, (start, _end, first, last) => {
              const own = line(start).classes.add("lens-md-block");
              if (first) own.add("lens-md-block-first");
              if (last) own.add("lens-md-block-last");
            });
            return false;
          case "HorizontalRule":
            if (hit(from, to)) add(shownMark, from, to);
            else ranges.push(Decoration.replace({ widget: new Rule() }).range(from, to));
            return false;
          case "Table":
            // Drawn elsewhere; here only while its own text is shown.
            eachLine(from, to, (start) => line(start).classes.add("lens-md-table-text"));
            return false;
          case "Image": {
            const link = readLink(node, slice);
            if (!link) return false;
            const words = slice(link.words.from, link.words.to);
            const oneLine = to <= doc.lineAt(from).to;
            const widget = new PictureWidget(link.href, words, doors);
            if (hit(from, to) || !oneLine) {
              add(shownMark, from, to);
              ranges.push(Decoration.widget({ widget, side: 1 }).range(to));
            } else ranges.push(Decoration.replace({ widget }).range(from, to));
            return false;
          }
          case "Link":
          case "Autolink": {
            const link = readLink(node, slice);
            if (!link) return;
            const shown = hit(from, to);
            for (const part of link.hidden) aroundWords(shown, part.from, part.to);
            add(Decoration.mark({
              class: "lens-md-link",
              attributes: { "data-md-href": link.href, title: FOLLOW_HINT },
            }), link.words.from, link.words.to);
            return name === "Autolink" ? false : undefined;
          }
          case "URL":
            // An address by itself; one inside a link is that link's.
            if (/^(?:Link|Image|Autolink|LinkReference)$/.test(node.node.parent?.name ?? "")) return;
            add(Decoration.mark({
              class: "lens-md-link",
              attributes: { "data-md-href": slice(from, to), title: FOLLOW_HINT },
            }), from, to);
            return;
          case "LinkReference":
            add(shownMark, from, to);
            return false;
          case "Escape":
            if (!hit(from, to)) hide(from, from + 1);
            return;
        }
        return;
      },
    });
  }
  for (const [at, { classes, quotes, indent, hang, sourceLine }] of lines) {
    const style = [
      quotes ? `--quotes:${quotes}` : "",
      classes.has("lens-md-item") ? `--indent:${indent};--hang:${hang ? 1 : 0}` : "",
    ].filter(Boolean).join(";");
    const attributes: Record<string, string> = {};
    if (style) attributes.style = style;
    if (sourceLine !== undefined) attributes["data-source-line"] = String(sourceLine);
    ranges.push(
      Decoration.line({
        class: [...classes].join(" "),
        ...(Object.keys(attributes).length ? { attributes } : {}),
      }).range(at),
    );
  }
  const drawn = RangeSet.of(ranges, true);
  lastDrawn.set(doc, drawn);
  return drawn;
}

/** What was drawn over a text last, for a cursor that is about to be put into it. */
const lastDrawn = new WeakMap<Text, DecorationSet>();

/**
 * The end of a line is behind the marks one does not see there, and its
 * beginning before them: End, a click beside the line and the arrows would
 * else stop inside, and what is written then would be bold too.
 */
const pastHiddenMarks = EditorState.transactionFilter.of((tr) => {
  if (!tr.selection || tr.docChanged || !tr.isUserEvent("select") || tr.selection.ranges.length > 1) return tr;
  const { head, empty } = tr.selection.main;
  const drawn = lastDrawn.get(tr.startState.doc);
  if (!empty || !drawn) return tr;
  const line = tr.startState.doc.lineAt(head);
  const over: { from: number; to: number }[] = [];
  drawn.between(line.from, line.to, (from, to, value) => { if (value === hiddenAroundWords) over.push({ from, to }); });
  let at = head;
  for (const { from, to } of over) if (from === at) at = to;
  if (at !== line.to) {
    at = head;
    for (const { from, to } of over.reverse()) if (to === at) at = from;
    if (at !== line.from) return tr;
  }
  return at === head ? tr : [tr, { selection: { anchor: at } }];
});

const redraw = StateEffect.define<null>();

const finished = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(readonly view: EditorView) {
      this.decorations = draw(view);
      view.contentDOM.addEventListener("compositionend", this.afterComposition);
    }
    update(update: ViewUpdate) {
      // An input method owns the words it is making: nothing moves around them.
      if (update.view.composing) {
        this.decorations = this.decorations.map(update.changes);
        return;
      }
      if (update.docChanged || update.viewportChanged || changed(update.startState, update.state) ||
          update.transactions.some((tr) => tr.effects.some((effect) => effect.is(redraw)))) {
        this.decorations = draw(update.view);
      }
    }
    afterComposition = () => {
      setTimeout(() => {
        if (this.view.dom.isConnected && !this.view.composing) this.view.dispatch({ effects: redraw.of(null) });
      }, 20);
    };
    destroy() {
      this.view.contentDOM.removeEventListener("compositionend", this.afterComposition);
    }
  },
  { decorations: (plugin) => plugin.decorations },
);

function changed(before: EditorState, after: EditorState) {
  return syntaxTree(before) !== syntaxTree(after) || touchedSpans(before) !== touchedSpans(after) ||
    before.readOnly !== after.readOnly || before.facet(markdownDoors) !== after.facet(markdownDoors);
}

const followLinks = EditorView.domEventHandlers({
  mousedown(event, view) {
    const link = (event.target as Element).closest?.<HTMLElement>("[data-md-href]");
    if (!link || !wantsToFollow(event)) return false;
    event.preventDefault();
    view.state.facet(markdownDoors).follow(link.dataset.mdHref!, link.textContent ?? "");
    return true;
  },
});

export const finishedText: Extension = [finished, followLinks, pastHiddenMarks];
