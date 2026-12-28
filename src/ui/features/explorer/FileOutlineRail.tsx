import { useMemo, useState } from "react";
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

  return (
    <div className="file-outline-rail" role="navigation" aria-label="Outline">
      <label className="lens-lr-find">
        <Search aria-hidden="true" />
        <input
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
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
          {visible.map((item) => {
            const active = item.id === activeId;
            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className="lens-lr-row file-outline-item"
                data-depth={item.depth}
                data-active={active ? "true" : undefined}
                aria-current={active ? "location" : undefined}
                title={`${item.label} (line ${item.line})`}
                onClick={() => onSelect(item)}
              >
                {item.kind === "heading" ? (
                  <BookOpen aria-hidden="true" />
                ) : (
                  <Hash aria-hidden="true" />
                )}
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
