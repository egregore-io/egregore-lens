import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { BookOpen, Hash, Search, X } from "lucide-react";
import type { FileOutlineItem, FileOutlineResult } from "./fileOutline";
import "./FileOutlineRail.css";

export function FileOutlineRail({
  outline,
  activeLine,
  onSelect,
}: {
  outline: FileOutlineResult;
  activeLine?: number | null;
  onSelect: (item: FileOutlineItem) => void;
}) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const needle = query.trim().toLowerCase();
  const visible = useMemo(
    () =>
      needle
        ? outline.items.filter((item) => item.label.toLowerCase().includes(needle))
        : outline.items,
    [needle, outline.items],
  );

  const activeId = useMemo(() => {
    if (typeof activeLine !== "number" || activeLine < 1) return visible[0]?.id ?? null;
    let current: FileOutlineItem | null = null;
    for (const item of visible) {
      if (item.line <= activeLine) current = item;
      else break;
    }
    return current?.id ?? visible[0]?.id ?? null;
  }, [activeLine, visible]);

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      setQuery("");
    } else if (event.key === "ArrowDown" && visible.length > 0) {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === "ArrowUp" && visible.length > 0) {
      event.preventDefault();
      itemRefs.current[visible.length - 1]?.focus();
    }
  };

  const onItemKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      itemRefs.current[(index + 1) % visible.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index === 0) inputRef.current?.focus();
      else itemRefs.current[index - 1]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      itemRefs.current[visible.length - 1]?.focus();
    }
  };

  return (
    <div className="file-outline-rail" role="navigation" aria-label="Outline">
      <label className="lens-lr-find">
        <Search aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onSearchKeyDown}
          placeholder={outline.searchPlaceholder}
          aria-label={outline.searchPlaceholder}
        />
        {query ? (
          <button
            type="button"
            aria-label="Clear filter"
            onClick={() => setQuery("")}
          >
            <X aria-hidden="true" />
          </button>
        ) : null}
      </label>
      <div className="lens-lr-heading">
        <span>{outline.heading}</span>
        <span>{visible.length}</span>
      </div>
      {visible.length === 0 ? (
        <p className="lens-lr-say">No matching entries.</p>
      ) : (
        <div className="file-outline-list" role="list">
          {visible.map((item, index) => {
            const active = item.id === activeId;
            return (
              <div key={item.id} role="listitem">
                <button
                  ref={(element) => {
                    itemRefs.current[index] = element;
                  }}
                  type="button"
                  className="lens-lr-row file-outline-item"
                  data-depth={item.depth}
                  data-active={active ? "true" : undefined}
                  aria-current={active ? "location" : undefined}
                  title={`${item.label} (line ${item.line})`}
                  onClick={() => onSelect(item)}
                  onKeyDown={(event) => onItemKeyDown(event, index)}
                >
                  {item.kind === "heading" ? (
                    <BookOpen aria-hidden="true" />
                  ) : (
                    <Hash aria-hidden="true" />
                  )}
                  <span>{item.label}</span>
                </button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
