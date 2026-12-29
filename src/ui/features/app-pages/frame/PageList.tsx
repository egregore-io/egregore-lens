import { Fragment, memo, useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ArrowLeft, ChevronDown, PanelLeft, Search, X } from "lucide-react";
import { ModalDialog } from "@/ui/design/patterns";
import { RowButton } from "@/ui/design/patterns/settingRows";
import { Input } from "@/ui/design/primitives/controls";
import "./pageFrame.css";

export type PageListItem = Readonly<{
  id: string;
  label: string;
  /** Secondary line shown beneath the label on a featured profile entry. */
  subtitle?: string;
  /** Renders at the top of the list as a taller identity entry followed by a divider. */
  featured?: boolean;
  icon?: ReactNode;
  /** A word at the end of the line, such as Off or Later. */
  note?: ReactNode;
  current?: boolean;
  /** Indented child entry sitting directly beneath its parent settings page. */
  indented?: boolean;
  /** Without it the line is there, but leads nowhere yet. */
  onOpen?: () => void;
  testid?: string;
}>;
export type PageListGroup = Readonly<{ id: string; label?: string; items: readonly PageListItem[] }>;
export type PageListHit = Readonly<{ key: string; label: string; page?: string; icon: ReactNode; onOpen: () => void }>;

export type PageListProps = Readonly<{
  title: string;
  /** The way back; left out where the list stands in a place that has its own. */
  back?: string;
  onBack?: () => void;
  groups: readonly PageListGroup[];
  /** Left out where the page itself has a search. */
  find?: string;
  search?: (query: string) => readonly PageListHit[];
  foot?: ReactNode;
  /** What the shortcut hint in the search field says. */
  shortcut?: string;
}>;

const PageListHitRow = memo(function PageListHitRow({
  hit,
  id,
  selected,
  onPick,
}: {
  hit: PageListHit;
  id: string;
  selected: boolean;
  onPick: (run: () => void) => void;
}) {
  return (
    <button
      id={id}
      type="button"
      role="option"
      aria-selected={selected}
      className="lens-page-line"
      data-hit=""
      data-testid={`settings-finder-hit-${hit.key}`}
      onClick={() => onPick(hit.onOpen)}
    >
      {hit.icon}<span>{hit.label}</span>{hit.page ? <small>{hit.page}</small> : null}
    </button>
  );
});

/** The list beside a page: the way back, one search field, and the pages. What is typed takes the place of the pages. */
export function PageList({ title, back, onBack, find, groups, search, foot, shortcut, focusFind, onClose, onPicked }: PageListProps & {
  focusFind?: boolean;
  /** Set while the list covers a narrow window. */
  onClose?: () => void;
  onPicked?: () => void;
}) {
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [at, setAt] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const list = useId();
  useEffect(() => { if (focusFind) field.current?.focus(); }, [focusFind]);
  const asked = query.trim();
  const deferredAsked = deferredQuery.trim();
  const hits = useMemo(
    () => (deferredAsked ? search?.(deferredAsked) ?? [] : []),
    [deferredAsked, search],
  );
  const clampedAt = hits.length ? Math.min(at, hits.length - 1) : 0;
  const open = useCallback((run?: () => void) => {
    if (!run) return;
    setQuery("");
    onPicked?.();
    run();
  }, [onPicked]);
  function onKeyDown(event: KeyboardEvent) {
    if (!asked) return;
    if (event.key === "Escape") {
      event.stopPropagation();
      setQuery("");
    } else if (event.key === "Enter") {
      event.preventDefault();
      // Resolve current hits synchronously so immediate Enter never opens a stale deferred result.
      const currentHits = deferredAsked === asked ? hits : search?.(asked) ?? [];
      const targetAt = currentHits.length ? Math.min(at, currentHits.length - 1) : 0;
      open(currentHits[targetAt]?.onOpen);
    } else if (hits.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const next = (clampedAt + (event.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length;
      setAt(next);
      document.getElementById(`${list}-${next}`)?.scrollIntoView?.({ block: "nearest" });
    }
  }
  return (
    <div className="lens-set lens-page-list">
      {onBack || onClose ? <div className="lens-page-list-head">
        {onBack ? <RowButton kind="icon" aria-label={back} title={back} onClick={onBack}><ArrowLeft aria-hidden="true" /></RowButton> : null}
        <h2>{title}</h2>
        {onClose ? <RowButton kind="icon" aria-label="Close the list" onClick={onClose}><X aria-hidden="true" /></RowButton> : null}
      </div> : null}
      {search ? <label className="lens-page-find">
        <Search aria-hidden="true" />
        <Input bare ref={field} type="search" role="combobox" aria-label={find} aria-expanded={!!asked} aria-controls={list}
          aria-activedescendant={hits.length ? `${list}-${clampedAt}` : undefined} placeholder={find} value={query}
          onChange={(event) => { setQuery(event.target.value); setAt(0); }} onKeyDown={onKeyDown} />
        {shortcut && !asked ? <kbd>{shortcut}</kbd> : null}
      </label> : null}
      {asked ? (
        <div className="lens-page-list-body" id={list} role="listbox" aria-label="Found">
          {hits.map((hit, index) => (
            <PageListHitRow
              key={hit.key}
              id={`${list}-${index}`}
              hit={hit}
              selected={index === clampedAt}
              onPick={open}
            />
          ))}
          {hits.length ? null : <p>Nothing found for “{asked}”.</p>}
        </div>
      ) : (
        <nav className="lens-page-list-body" id={list} aria-label={title}>
          {groups.map((group) => (
            <div key={group.id} data-group={group.id} className="lens-page-group">
              {group.label ? <h3>{group.label}</h3> : null}
              {group.items.map((item) => item.onOpen ? (
                <Fragment key={item.id}>
                  <button
                    type="button"
                    className={item.featured ? "lens-page-line lens-page-me" : "lens-page-line"}
                    aria-current={item.current ? "page" : undefined}
                    data-indented={item.indented ? "true" : undefined}
                    data-testid={item.testid}
                    onClick={() => open(item.onOpen)}
                  >
                    {item.icon}
                    {item.featured ? (
                      <span className="lens-page-me-text">
                        <span className="lens-page-me-name">{item.label}</span>
                        {item.subtitle ? <small className="lens-page-me-sub">{item.subtitle}</small> : null}
                      </span>
                    ) : (
                      <>
                        <span>{item.label}</span>
                        {item.note ? <small>{item.note}</small> : null}
                      </>
                    )}
                  </button>
                  {item.featured ? <hr className="lens-page-me-sep" /> : null}
                </Fragment>
              ) : (
                <div key={item.id} className="lens-page-line" data-later="" data-indented={item.indented ? "true" : undefined}>
                  {item.icon}<span>{item.label}</span>{item.note ? <small>{item.note}</small> : null}
                </div>
              ))}
            </div>
          ))}
        </nav>
      )}
      {foot ? <div className="lens-page-list-foot">{foot}</div> : null}
    </div>
  );
}

/** What a narrow window has in place of the list: where one is, which opens the list, and the search. */
export function PageBar({ here, shown, ...list }: PageListProps & { here: string; /** Also where there is room for the list. */ shown?: boolean }) {
  const [open, setOpen] = useState<"pages" | "find" | null>(null);
  const close = () => setOpen(null);
  return (
    <div className="lens-page-bar lens-set" data-shown={shown || undefined}>
      <button type="button" className="lens-page-where" aria-haspopup="dialog" aria-label={`${list.title}, all pages. Now: ${here}`}
        data-testid="settings-section-switcher" onClick={() => setOpen("pages")}>
        <PanelLeft aria-hidden="true" /><span>{list.title} <b>{here}</b></span><ChevronDown aria-hidden="true" />
      </button>
      {list.search ? <RowButton kind="icon" aria-label={list.find} data-testid="settings-compact-search" onClick={() => setOpen("find")}><Search aria-hidden="true" /></RowButton> : null}
      {open ? (
        <ModalDialog ariaLabel={list.title} header={<></>} layout="own" placement="sheet" closeOnOverlayMouseDown onClose={close}
          overlayClassName="lens-page-sheet-overlay" panelClassName="lens-page-sheet">
          <PageList {...list} focusFind={open === "find"} onClose={close} onPicked={close} />
        </ModalDialog>
      ) : null}
    </div>
  );
}
