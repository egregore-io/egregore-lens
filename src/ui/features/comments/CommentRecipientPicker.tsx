// Searchable two-section recipient picker for comment and review composers:
// 1. "In this project" — agents linked to the project, shown first by default (PM first, then A-Z)
// 2. "Everyone on Nexus" — all other agents and humans on the connected Nexus roster (A-Z, searchable)
// Never limits targets to the project; anyone on Nexus can be chosen.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Check, ChevronDown, Crown, Search, User } from "lucide-react";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { Identicon, Popover, PopoverContent, PopoverTrigger } from "@/ui/design/primitives";
import { agentFaceSeed } from "@/lib/ticketOwnerDisplay";
import "./comment-threads.css";

const faceOf = (target: CommentDeliveryTarget) =>
  // lens-id-allow: non-display avatar seed
  agentFaceSeed(target.label, target.direct?.agentId ?? target.recipient.targetId);

export type RecipientPickerEntry = {
  value: string;
  target: CommentDeliveryTarget;
  section: "project" | "nexus";
  pm: boolean;
};

export type CommentRecipientPickerProps = {
  ariaLabel: string;
  value: string;
  localValue: string;
  localLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  targets: readonly CommentDeliveryTarget[];
  keyOf: (target: CommentDeliveryTarget) => string;
  pmLinkId?: string | null;
  onChange: (value: string) => void;
};

function compareByLabel(left: CommentDeliveryTarget, right: CommentDeliveryTarget): number {
  return left.label.localeCompare(right.label, undefined, { sensitivity: "base" });
}

export function partitionRecipientTargets(
  targets: readonly CommentDeliveryTarget[],
  keyOf: (target: CommentDeliveryTarget) => string,
  pmLinkId: string | null = null,
): { project: RecipientPickerEntry[]; nexus: RecipientPickerEntry[] } {
  const projectRaw = targets.filter((target) => !target.direct && !target.unlinked);
  const nexusRaw = targets.filter((target) => Boolean(target.direct) || Boolean(target.unlinked));
  const pmTargets = pmLinkId ? projectRaw.filter((target) => target.linkId === pmLinkId) : [];
  const otherProjectTargets = projectRaw
    .filter((target) => !pmLinkId || target.linkId !== pmLinkId)
    .sort(compareByLabel);
  const sortedNexus = [...nexusRaw].sort(compareByLabel);

  const seenKeys = new Set<string>();
  const toEntries = (list: readonly CommentDeliveryTarget[], section: "project" | "nexus") => {
    const out: RecipientPickerEntry[] = [];
    for (const target of list) {
      const key = keyOf(target);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      out.push({
        value: key,
        target,
        section,
        pm: section === "project" && Boolean(pmLinkId && target.linkId === pmLinkId),
      });
    }
    return out;
  };
  return {
    project: toEntries([...pmTargets, ...otherProjectTargets], "project"),
    nexus: toEntries(sortedNexus, "nexus"),
  };
}

function filterEntries(entries: readonly RecipientPickerEntry[], query: string): RecipientPickerEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...entries];
  const prefix: RecipientPickerEntry[] = [];
  const contains: RecipientPickerEntry[] = [];
  for (const entry of entries) {
    const lower = entry.target.label.toLowerCase();
    if (lower.startsWith(q)) prefix.push(entry);
    else if (lower.includes(q)) contains.push(entry);
  }
  return [...prefix, ...contains];
}

export function CommentRecipientPicker({
  ariaLabel,
  value,
  localValue,
  localLabel = "Save here only",
  placeholder = "Choose recipient…",
  disabled = false,
  targets,
  keyOf,
  pmLinkId = null,
  onChange,
}: CommentRecipientPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const listId = useId();

  const { project, nexus } = useMemo(
    () => partitionRecipientTargets(targets, keyOf, pmLinkId),
    [targets, keyOf, pmLinkId],
  );
  const projectHits = useMemo(() => filterEntries(project, query), [project, query]);
  const nexusHits = useMemo(() => filterEntries(nexus, query), [nexus, query]);

  const showLocal = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return localLabel.toLowerCase().includes(q) || localValue.toLowerCase().includes(q);
  }, [localLabel, localValue, query]);

  const flatValues = useMemo<string[]>(() => {
    const values = [...projectHits, ...nexusHits].map((entry) => entry.value);
    if (showLocal) values.push(localValue);
    return values;
  }, [localValue, nexusHits, projectHits, showLocal]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setActiveIndex(0);
      return;
    }
    const idx = flatValues.indexOf(value);
    setActiveIndex(idx >= 0 ? idx : 0);
    const frame = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => searchRef.current?.focus())
      : null;
    if (frame === null) searchRef.current?.focus();
    return () => {
      if (frame !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
    };
    // Focus and reset active index only when opening or closing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (activeIndex >= flatValues.length) setActiveIndex(0);
  }, [activeIndex, flatValues.length]);

  const selectedEntry = useMemo(
    () => [...project, ...nexus].find((entry) => entry.value === value) ?? null,
    [nexus, project, value],
  );

  const pick = (nextValue: string) => {
    onChange(nextValue);
    setOpen(false);
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (!flatValues.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((current) => (current + step + flatValues.length) % flatValues.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const chosen = flatValues[Math.min(activeIndex, flatValues.length - 1)];
      if (chosen !== undefined) pick(chosen);
    }
  };

  const activeValue = flatValues[Math.min(activeIndex, Math.max(0, flatValues.length - 1))];

  const renderEntry = (entry: RecipientPickerEntry) => {
    const selected = entry.value === value;
    const highlighted = entry.value === activeValue;
    const seed = faceOf(entry.target);
    const isHuman = entry.target.memberKind === "human";
    const sub = entry.pm ? "PM" : isHuman ? "Human" : entry.target.state === "offline" ? "Offline" : null;
    return (
      <div
        key={entry.value}
        role="option"
        aria-selected={selected}
        className="lens-comments-mention-option"
        data-selected={highlighted || undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => pick(entry.value)}
      >
        <Identicon seed={seed} className="lens-comments-avatar" />
        <span className="lens-comments-mention-name">@{entry.target.label}</span>
        {entry.pm ? (
          <span role="img" aria-label="Project manager" title="Project manager" className="lens-comments-target-pm">
            <Crown aria-hidden="true" className="lens-comments-mark-icon" />
          </span>
        ) : null}
        {sub ? <span className="lens-comments-mention-sub">{sub}</span> : null}
        {selected ? <Check aria-hidden="true" className="lens-comments-recipient-check" /> : null}
      </div>
    );
  };

  return (
    <Popover open={open && !disabled} onOpenChange={(next) => { if (!disabled) setOpen(next); }}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className="lens-comments-recipient-trigger"
          aria-label={ariaLabel}
          aria-haspopup="listbox"
          aria-expanded={open && !disabled}
          aria-controls={open ? listId : undefined}
          disabled={disabled}
        >
          <span className="lens-comments-recipient-trigger-label">
            {selectedEntry ? (
              <>
                <Identicon
                  seed={faceOf(selectedEntry.target)}
                  className="lens-comments-avatar"
                />
                <span>@{selectedEntry.target.label}</span>
                {selectedEntry.pm ? (
                  <Crown aria-hidden="true" className="lens-comments-mark-icon lens-comments-target-pm" />
                ) : null}
              </>
            ) : value === localValue ? (
              <>
                <User aria-hidden="true" className="lens-comments-mark-icon" />
                <span>{localLabel}</span>
              </>
            ) : (
              <span className="lens-comments-recipient-placeholder">{placeholder}</span>
            )}
          </span>
          <ChevronDown aria-hidden="true" className="lens-comments-recipient-chevron" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        className="lens-comments-recipient-pop"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
      >
        <div className="lens-comments-recipient-search">
          <Search aria-hidden="true" className="lens-comments-recipient-search-icon" />
          <input
            ref={searchRef}
            type="search"
            aria-label="Search recipients"
            placeholder="Search people or agents…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={onSearchKeyDown}
          />
        </div>
        <div id={listId} role="listbox" aria-label={ariaLabel} className="lens-comments-mention-list">
          {projectHits.length ? (
            <div role="group" aria-label="In this project">
              <div className="lens-comments-mention-section" role="presentation">In this project</div>
              {projectHits.map(renderEntry)}
            </div>
          ) : null}
          {nexusHits.length ? (
            <div role="group" aria-label="Everyone on Nexus">
              <div className="lens-comments-mention-section" role="presentation">Everyone on Nexus</div>
              {nexusHits.map(renderEntry)}
            </div>
          ) : null}
          {showLocal ? (
            <div role="group" aria-label="Local">
              <div
                role="option"
                aria-selected={value === localValue}
                className="lens-comments-mention-option"
                data-selected={activeValue === localValue || undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(localValue)}
              >
                <User aria-hidden="true" className="lens-comments-mark-icon" />
                <span className="lens-comments-mention-name">{localLabel}</span>
                {value === localValue ? <Check aria-hidden="true" className="lens-comments-recipient-check" /> : null}
              </div>
            </div>
          ) : null}
          {!flatValues.length ? (
            <p className="lens-comments-mention-empty">No matching people or agents on Nexus</p>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
