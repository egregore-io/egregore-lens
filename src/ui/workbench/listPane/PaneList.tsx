import { useImperativeHandle, useRef, type KeyboardEvent, type ReactNode, type Ref } from "react";
import { Search } from "lucide-react";
import type { PaneListHandle } from "./useListPane";
import "./PaneList.css";

/** Arrow keys walk the rows in the order they are seen, and up into the search. */
function walkRows(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Home" && event.key !== "End") return;
  const target = event.target as HTMLElement;
  if (target.closest("[data-list-field]")) return;
  const inTextField = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable;
  if ((event.key === "Home" || event.key === "End") && inTextField) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-list-row]")]
    .filter((row) => !row.closest("[hidden]"));
  if (!rows.length) return;
  if (event.key === "Home") {
    event.preventDefault();
    rows[0]?.focus();
    return;
  }
  if (event.key === "End") {
    event.preventDefault();
    rows[rows.length - 1]?.focus();
    return;
  }
  const at = rows.indexOf(target.closest<HTMLElement>(".list-row")?.querySelector<HTMLElement>("[data-list-row]") ?? target);
  const next = at + (event.key === "ArrowDown" ? 1 : -1);
  event.preventDefault();
  if (next < 0) event.currentTarget.querySelector<HTMLElement>(".pane-list-find input")?.focus();
  else rows[next]?.focus();
}

/** The list of a pane: a search on top, headed groups of rows, and what can be added at the foot. */
export function PaneList({ handle, label, searchLabel, query, onQuery, onEnter, children, foot }: {
  handle?: Ref<PaneListHandle>;
  label: string;
  /** Names the search field and stands in it while it is empty. */
  searchLabel: string;
  query: string;
  onQuery: (query: string) => void;
  /** Enter in the search. Returns whether it did something. */
  onEnter: () => boolean;
  children: ReactNode;
  foot?: ReactNode;
}) {
  const root = useRef<HTMLElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useImperativeHandle(handle, () => ({
    find: (goOn) => {
      field.current?.focus();
      if (!goOn) field.current?.select();
    },
    focus: () => root.current?.focus({ preventScroll: true }),
  }), []);
  return (
    <section ref={root} tabIndex={-1} className="pane-list" aria-label={label} onKeyDown={walkRows}>
      <label className="pane-list-find">
        <Search aria-hidden="true" />
        <input
          ref={field}
          type="text"
          aria-label={searchLabel}
          aria-keyshortcuts="Control+P Meta+P"
          placeholder={searchLabel}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => onQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter" && onEnter()) event.preventDefault();
            else if (event.key === "Escape" && query) {
              event.preventDefault();
              event.stopPropagation();
              onQuery("");
            }
          }}
        />
        <kbd aria-hidden="true">Ctrl P</kbd>
      </label>
      <div className="pane-list-scroll" data-pane-scroll="list">{children}</div>
      {foot ? <footer>{foot}</footer> : null}
    </section>
  );
}
