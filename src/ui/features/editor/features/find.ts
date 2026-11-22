import type { Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers, type Panel, type ViewUpdate } from "@codemirror/view";
import {
  SearchQuery,
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  openSearchPanel,
  replaceAll,
  replaceNext,
  search,
  setSearchQuery,
} from "@codemirror/search";

// Find and Replace for the Lens editor: CodeMirror's search state and
// commands, with a Lens panel bound to the Find keys only. The panel shows
// its replace controls only while the editor is editable, and updates them
// the moment Edit is toggled, keeping the panel and its query. The replace
// commands still refuse while read-only, whatever control calls them.
// Replacements are ordinary editor transactions, so they reach onChange,
// save and Undo like typing does.
//
// Deliberately not bound (they are not Find): Mod-d (select next
// occurrence), Mod-Shift-l (select all matches), Mod-Alt-g (go to line).
const findKeymap = [
  { key: "Mod-f", run: openSearchPanel, scope: "editor search-panel" },
  { key: "F3", run: findNext, shift: findPrevious, scope: "editor search-panel", preventDefault: true },
  { key: "Mod-g", run: findNext, shift: findPrevious, scope: "editor search-panel", preventDefault: true },
  { key: "Escape", run: closeSearchPanel, scope: "editor search-panel" },
];

const findTheme = EditorView.theme({
  ".cm-panels": {
    backgroundColor: "var(--lens-bg-secondary)",
    color: "var(--lens-text-secondary)",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "var(--lens-border-width) solid var(--lens-border-subtle)",
  },
  ".cm-search": {
    padding: "var(--lens-space-2) var(--lens-space-3)",
    fontSize: "var(--lens-text-xs)",
  },
  ".cm-textfield": {
    backgroundColor: "var(--lens-bg-primary)",
    color: "var(--lens-text-primary)",
    border: "var(--lens-border-width) solid var(--lens-border-default)",
    borderRadius: "var(--lens-radius-xs)",
  },
  ".cm-textfield:focus": {
    outline: "var(--lens-border-width) solid var(--lens-border-focus)",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--lens-bg-tertiary)",
    color: "var(--lens-text-secondary)",
    border: "var(--lens-border-width) solid var(--lens-border-default)",
    borderRadius: "var(--lens-radius-xs)",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--lens-accent-faint)",
  },
  ".cm-searchMatch-selected": {
    outline: "var(--lens-border-width) solid var(--lens-border-focus)",
  },
});

// The same controls, names and keys as CodeMirror's own search panel, which
// decides its replace controls only once, when it opens.
class FindPanel implements Panel {
  readonly dom: HTMLElement;
  readonly top = true;
  private query: SearchQuery;
  private readonly searchField: HTMLInputElement;
  private readonly replaceField: HTMLInputElement;
  private readonly caseField: HTMLInputElement;
  private readonly reField: HTMLInputElement;
  private readonly wordField: HTMLInputElement;
  private readonly replaceControls: HTMLElement[];
  private readonly closeButton: HTMLButtonElement;
  private replaceShown = false;

  constructor(private readonly view: EditorView) {
    this.query = getSearchQuery(view.state);
    const commit = () => this.commit();
    // Every command first reads the fields, so text that arrived without a
    // key event (a paste, an input method) is what the command uses.
    const command = (run: (view: EditorView) => boolean) => () => {
      this.commit();
      run(view);
    };
    const phrase = (text: string) => view.state.phrase(text);
    this.searchField = textField("search", phrase("Find"), commit);
    this.searchField.setAttribute("main-field", "true");
    this.replaceField = textField("replace", phrase("Replace"), commit);
    this.caseField = checkbox("case", commit);
    this.reField = checkbox("re", commit);
    this.wordField = checkbox("word", commit);
    this.setQuery(this.query);
    this.replaceControls = [
      document.createElement("br"),
      this.replaceField,
      button("replace", phrase("replace"), command(replaceNext)),
      button("replaceAll", phrase("replace all"), command(replaceAll)),
    ];
    this.closeButton = button("close", "×", () => closeSearchPanel(view));
    this.closeButton.setAttribute("aria-label", phrase("close"));
    this.dom = document.createElement("div");
    this.dom.className = "cm-search";
    this.dom.addEventListener("keydown", (event) => this.keydown(event));
    this.dom.append(
      this.searchField,
      button("next", phrase("next"), command(findNext)),
      button("prev", phrase("previous"), command(findPrevious)),
      labelled(this.caseField, phrase("match case")),
      labelled(this.reField, phrase("regexp")),
      labelled(this.wordField, phrase("by word")),
      this.closeButton,
    );
    this.syncReplace(view.state.readOnly);
  }

  mount() {
    this.searchField.focus();
    this.searchField.select();
  }

  update(update: ViewUpdate) {
    for (const transaction of update.transactions) {
      for (const effect of transaction.effects) {
        if (effect.is(setSearchQuery) && !effect.value.eq(this.query)) this.setQuery(effect.value);
      }
    }
    this.syncReplace(update.state.readOnly);
  }

  private syncReplace(readOnly: boolean) {
    const show = !readOnly;
    if (show === this.replaceShown) return;
    this.replaceShown = show;
    const doc = this.dom.ownerDocument;
    const active = doc.activeElement;
    const losingFocus =
      !show && this.replaceControls.some((control) => control === active || control.contains(active));
    for (const control of this.replaceControls) {
      if (show) this.dom.insertBefore(control, this.closeButton);
      else control.remove();
    }
    // Only the panel's own focus moves: from a removed control to the Find
    // field, and only while the window is active. Focus elsewhere is left.
    if (losingFocus && doc.hasFocus()) this.searchField.focus();
  }

  private commit() {
    const query = new SearchQuery({
      search: this.searchField.value,
      caseSensitive: this.caseField.checked,
      regexp: this.reField.checked,
      wholeWord: this.wordField.checked,
      replace: this.replaceField.value,
    });
    if (!query.eq(this.query)) {
      this.query = query;
      this.view.dispatch({ effects: setSearchQuery.of(query) });
    }
  }

  private setQuery(query: SearchQuery) {
    this.query = query;
    this.searchField.value = query.search;
    this.replaceField.value = query.replace;
    this.caseField.checked = query.caseSensitive;
    this.reField.checked = query.regexp;
    this.wordField.checked = query.wholeWord;
  }

  private keydown(event: KeyboardEvent) {
    this.commit();
    if (runScopeHandlers(this.view, event, "search-panel")) {
      event.preventDefault();
    } else if (event.key === "Enter" && event.target === this.searchField) {
      event.preventDefault();
      (event.shiftKey ? findPrevious : findNext)(this.view);
    } else if (event.key === "Enter" && event.target === this.replaceField) {
      event.preventDefault();
      replaceNext(this.view);
    }
  }
}

function textField(name: string, placeholder: string, commit: () => void) {
  const input = document.createElement("input");
  input.type = "text";
  input.name = name;
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder);
  input.className = "cm-textfield";
  input.addEventListener("input", commit);
  input.addEventListener("change", commit);
  input.addEventListener("keyup", commit);
  return input;
}

function checkbox(name: string, commit: () => void) {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.name = name;
  input.addEventListener("change", commit);
  return input;
}

function labelled(input: HTMLInputElement, text: string) {
  const label = document.createElement("label");
  label.append(input, text);
  return label;
}

function button(name: string, text: string, run: () => void) {
  const element = document.createElement("button");
  element.type = "button";
  element.name = name;
  element.className = "cm-button";
  element.textContent = text;
  element.addEventListener("click", run);
  return element;
}

export function findFeature(): Extension {
  return [
    search({ top: true, createPanel: (view) => new FindPanel(view) }),
    keymap.of(findKeymap),
    findTheme,
  ];
}
