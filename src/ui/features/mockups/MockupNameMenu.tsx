import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Search } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives/overlays/Popover";
import type { MockupReviewState } from "./mockupApproval";
import { filterMockupCatalog, type MockupCatalogEntry } from "./mockupDiscovery";

export type MockupNameMenuProps = Readonly<{
  entries: readonly MockupCatalogEntry[];
  currentPath: string;
  onSelect: (entry: MockupCatalogEntry) => void;
  onShowAll: () => void;
}>;

function stateLabel(state: MockupReviewState): string {
  if (state === "approved") return "Approved";
  if (state === "superseded") return "Superseded";
  return "In review";
}

export function MockupNameMenu({ entries, currentPath, onSelect, onShowAll }: MockupNameMenuProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const filtered = useMemo(() => filterMockupCatalog(entries, query), [entries, query]);

  const selectEntry = (entry: MockupCatalogEntry) => {
    setOpen(false);
    onSelect(entry);
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (filtered.length === 0) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      itemRefs.current[filtered.length - 1]?.focus();
    } else if (event.key === "Enter") {
      event.preventDefault();
      selectEntry(filtered[0]!);
    }
  };

  const onItemKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      itemRefs.current[(index + 1) % filtered.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index === 0) inputRef.current?.focus();
      else itemRefs.current[index - 1]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      itemRefs.current[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      itemRefs.current[filtered.length - 1]?.focus();
    }
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setQuery("");
    }
  };

  return (
    <Popover onOpenChange={handleOpenChange} open={open}>
      <PopoverTrigger asChild>
        <button
          aria-label="Switch mock-up"
          className="lens-surface-frame-item-button mockups-switcher-trigger"
          title="Switch mock-up"
          type="button"
        >
          <ChevronDown aria-hidden="true" size={14} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="mockups-popover mockups-switcher-popover"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <div className="mockups-switcher-search">
          <Search aria-hidden="true" size={13} />
          <input
            aria-label="Filter mock-ups"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={onSearchKeyDown}
            placeholder="Open a mock-up by name, file or ticket…"
            ref={inputRef}
            type="search"
            value={query}
          />
        </div>
        <div className="mockups-switcher-list" role="list">
          {filtered.length === 0 ? (
            <p className="mockups-switcher-empty">No matching mock-ups.</p>
          ) : (
            filtered.map((entry, index) => (
              <div key={entry.id} role="listitem">
                <button
                  className="mockups-switcher-item"
                  data-current={entry.path === currentPath ? "true" : undefined}
                  onClick={() => selectEntry(entry)}
                  onKeyDown={(event) => onItemKeyDown(event, index)}
                  ref={(element) => {
                    itemRefs.current[index] = element;
                  }}
                  type="button"
                >
                  <span className="mockups-switcher-item-main">
                    <span className="mockups-switcher-item-name">{entry.name}</span>
                    <span className="mockups-switcher-item-meta">
                      {[entry.versionLabel, entry.ticket?.ref, entry.folder].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span className="mockups-state-badge" data-state={entry.state}>
                    {stateLabel(entry.state)}
                  </span>
                </button>
              </div>
            ))
          )}
        </div>
        <div className="mockups-switcher-footer">
          <button
            className="mockups-switcher-all"
            onClick={() => {
              setOpen(false);
              onShowAll();
            }}
            type="button"
          >
            All mock-ups
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
