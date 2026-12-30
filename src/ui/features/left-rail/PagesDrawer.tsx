// The pages at the foot of the rail. Shut: one line of icons. Open: their names, or all pages there are.
import { memo, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import { Check, ChevronDown, LayoutDashboard, Plus, Search } from "lucide-react";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/ui/design/primitives";
import { toast } from "@/stores/toasts";
import { restPair, setDrawerOpen, setPages, countPress, useLeftRail } from "./leftRailPreferences";
import { byUse, keepAbsent, MOST_PAGES, pagesInRail, placePage, suggestSwap, usesOf, type RailPage } from "./railPages";
import { useDrawerMotion } from "./useDrawerMotion";

const DRAGGED = "application/x-lens-rail-page";
const UNDO_FOR = 7000;

type Props = {
  pages: readonly RailPage[];
  folded: boolean;
  /** Opens the rail first: the names have no room in one column. */
  unfold(): void;
  /** The page that is open was pressed again: its half comes back. */
  again(): void;
};

const times = (count: number) => (count === 1 ? "once" : `${count} times`);

export const PagesDrawer = memo(function PagesDrawer({ pages, folded, unfold, again }: Props) {
  const { pages: chosen, drawerOpen, opened, rests } = useLeftRail();
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState("");
  const [onto, setOnto] = useState<string | null>(null);
  const dragged = useRef<string | null>(null);
  const icons = useRef<HTMLDivElement>(null);
  const view = folded ? "shut" : all ? "all" : drawerOpen ? "names" : "shut";
  const motion = useDrawerMotion(view);

  const inside = useMemo(() => pagesInRail(chosen, pages), [chosen, pages]);
  const outside = useMemo(() => pages.filter((page) => !inside.includes(page)), [pages, inside]);
  /** An open page that has no place of its own stands where More was, so one always sees where one is. */
  const kept = folded ? outside.filter((page) => page.folded?.kept) : [];
  const behind = outside.filter((page) => !kept.includes(page));
  const guest = behind.find((page) => page.current);
  const waits = !guest && behind.some((page) => page.waiting);
  const ids = inside.map((page) => page.id);

  const press = (page: RailPage) => {
    if (page.current) again();
    else countPress(page.id);
    motion.leave();
    setAll(false);
    setQuery("");
    page.open();
  };
  const change = (next: readonly string[], message: string) => {
    const before = chosen;
    setPages(keepAbsent(chosen, ids, next));
    toast({ message, actionLabel: "Undo", onAction: () => setPages(before), durationMs: UNDO_FOR });
  };
  const showAll = (next: boolean) => {
    motion.leave();
    if (folded) unfold();
    setQuery("");
    setAll(next);
  };
  const lift = () => {
    motion.leave();
    if (all) { setAll(false); setDrawerOpen(false); }
    else setDrawerOpen(!drawerOpen);
  };

  const drag = (page: RailPage) => ({
    draggable: true,
    onDragStart(event: DragEvent) {
      dragged.current = page.id;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(DRAGGED, page.id);
    },
    onDragEnd() { dragged.current = null; setOnto(null); },
  });
  const slot = (page: RailPage) => ({
    "data-into": onto === page.id || undefined,
    onDragOver(event: DragEvent) {
      if (!event.dataTransfer.types.includes(DRAGGED)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const next = dragged.current === page.id ? null : page.id;
      if (next !== onto) setOnto(next);
    },
    onDragLeave() { setOnto((now) => (now === page.id ? null : now)); },
    onDrop(event: DragEvent) {
      const from = event.dataTransfer.getData(DRAGGED);
      const moved = pages.find((other) => other.id === from);
      setOnto(null);
      if (!moved) return;
      event.preventDefault();
      const placed = placePage(ids, moved.id, page.id);
      if (!placed) return;
      change(placed.pages, placed.how === "moved" ? `${moved.label} moved`
        : placed.how === "replaced" ? `${moved.label} stands where ${page.label} was` : `${moved.label} is in your rail`);
    },
  });
  /** The same with the keyboard: Alt and an arrow. */
  const nudge = (page: RailPage) => (event: KeyboardEvent) => {
    const by = event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : 0;
    if (!event.altKey || !by) return;
    const other = ids[ids.indexOf(page.id) + by];
    const placed = other && placePage(ids, page.id, other);
    if (!placed) return;
    event.preventDefault();
    event.stopPropagation();
    setPages(keepAbsent(chosen, ids, placed.pages));
  };
  const alongIcons = (event: KeyboardEvent) => {
    if (event.altKey) return;
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    const buttons = [...(icons.current?.querySelectorAll("button") ?? [])];
    const at = buttons.indexOf(event.target as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : step ? (at + step + buttons.length) % buttons.length : -1;
    if (at < 0 || next < 0) return;
    event.preventDefault();
    buttons[next].focus();
  };

  const row = (page: RailPage, end: ReactNode, extra: object = {}) => keepable(page,
    <button key={page.id} type="button" className="lens-lr-row" title={page.label} data-page={page.id}
      aria-current={page.current ? "page" : undefined} onClick={() => press(page)} {...drag(page)} {...extra}>
      <i className="lens-lr-mark" aria-hidden><page.Icon /></i><span>{page.label}</span>{end}
    </button>);
  const MoreIcon = guest?.Icon ?? LayoutDashboard;
  const moreName = guest?.label ?? "All pages";

  const names = () => (
    <div className="lens-lr-names">
      {inside.map((page) => row(page, <>
        {page.waiting ? <i className="lens-lr-unseen" role="img" aria-label="Something there needs you" /> : null}
        {page.count ? <small>{page.count}</small> : null}
      </>, { ...slot(page), onKeyDown: nudge(page) }))}
      <button type="button" className="lens-lr-row lens-lr-more" aria-expanded={all} title={moreName}
        aria-current={guest ? "page" : undefined} onClick={() => showAll(!all)}>
        <i className="lens-lr-mark" aria-hidden><MoreIcon /></i><span>{guest?.label ?? "More"}</span>
        {waits ? <i className="lens-lr-unseen" role="img" aria-label="Something there needs you" /> : null}
        <small>{outside.length}</small><ChevronDown aria-hidden />
      </button>
    </div>
  );
  const every = () => <AllPages {...{ inside, outside, query, setQuery, row, slot, nudge, change }}
    uses={(id) => usesOf(opened, id, Date.now())} rests={rests} close={() => showAll(false)}
    put={(page) => setPages(keepAbsent(chosen, ids, ids.includes(page.id) ? ids.filter((id) => id !== page.id) : [...ids, page.id]))} />;

  return (
    <section className="lens-lr-drawer" aria-label="Pages" data-up={view !== "shut" || undefined} ref={motion.drawer}>
      <div className="lens-lr-lift" ref={motion.window} data-stands={motion.stands || undefined}>
        <div ref={motion.panel} className="lens-lr-panel">
          {motion.drawn === "all" ? every() : motion.drawn === "names" ? names() : null}
        </div>
      </div>
      <div className="lens-lr-base">
        <div className="lens-lr-icons" role="toolbar" aria-label="Pages" ref={icons} onKeyDown={alongIcons}>
          {[...inside, ...kept].map((page) => keepable(page,
            <button key={page.id} type="button" className="lens-lr-icon" title={page.count ? `${page.label}, ${page.count}` : page.label} aria-label={page.label}
              data-page={page.id} aria-current={page.current ? "page" : undefined} onClick={() => press(page)} {...drag(page)} {...(kept.includes(page) ? {} : { ...slot(page), onKeyDown: nudge(page) })}>
              <i className="lens-lr-mark" aria-hidden><page.Icon /></i>
              {page.waiting ? <i className="lens-lr-unseen" role="img" aria-label="Something there needs you" /> : null}
            </button>))}
          <button type="button" className="lens-lr-icon" title={moreName} aria-label={moreName} aria-current={guest ? "page" : undefined} onClick={() => showAll(true)}>
            <i className="lens-lr-mark" aria-hidden><MoreIcon /></i>
            {waits ? <i className="lens-lr-unseen" role="img" aria-label="Something there needs you" /> : null}
          </button>
        </div>
        <button type="button" className="lens-lr-pull" aria-expanded={view !== "shut"} title={view === "shut" ? "Show the names" : "Show icons only"}
          aria-label={view === "shut" ? "Show the names of the pages" : "Show icons only"} onClick={lift}>
          <span>{view === "all" ? "All pages" : "Pages"}</span><ChevronDown aria-hidden />
        </button>
      </div>
    </section>
  );
});

/** A page that can be kept in the folded rail says so in its menu. */
function keepable(page: RailPage, drawn: ReactElement): ReactElement {
  if (!page.folded) return drawn;
  return (
    <ContextMenu key={page.id}>
      <ContextMenuTrigger asChild>{drawn}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={page.folded.toggle}>{page.folded.kept ? "Unpin from collapsed rail" : "Pin to collapsed rail"}</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

function AllPages({ inside, outside, query, setQuery, uses, rests, row, slot, nudge, change, put, close }: {
  inside: readonly RailPage[];
  outside: readonly RailPage[];
  query: string;
  setQuery(query: string): void;
  uses(id: string): number;
  rests: Readonly<Record<string, number>>;
  row(page: RailPage, end: ReactNode, extra?: object): ReactNode;
  slot(page: RailPage): object;
  nudge(page: RailPage): (event: KeyboardEvent) => void;
  change(pages: readonly string[], message: string): void;
  put(page: RailPage): void;
  close(): void;
}) {
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => field.current?.focus({ preventScroll: true }), []);
  const words = query.trim().toLocaleLowerCase();
  const found = (list: readonly RailPage[]) => (words ? list.filter((page) => page.label.toLocaleLowerCase().includes(words)) : list);
  const most = Math.max(1, ...[...inside, ...outside].map((page) => uses(page.id)));
  const full = inside.length >= MOST_PAGES;
  const swap = words ? null : suggestSwap(inside, outside, uses, rests, Date.now());
  const best = byUse([...inside, ...outside], uses).slice(0, inside.length).map((page) => page.id);
  const line = (page: RailPage, stands: boolean) => {
    const count = uses(page.id);
    const say = stands ? "Take it out of the rail" : full ? "The rail is full: take one out first" : "Put it into the rail";
    return (
      <div key={page.id} className="lens-lr-choice">
        {row(page, <small title={`Opened ${times(count)} in 30 days`}>
          {page.waiting ? <i className="lens-lr-unseen" role="img" aria-label="Something there needs you" /> : null}
          {count ? <><i className="lens-lr-use" style={{ "--lr-share": Math.max(0.06, count / most) } as never} /><b>{count}</b></> : null}
        </small>, stands ? { ...slot(page), onKeyDown: nudge(page) } : {})}
        <button type="button" className="lens-lr-put" aria-pressed={stands} disabled={!stands && full} title={say}
          aria-label={stands ? `Take ${page.label} out of the rail` : `Put ${page.label} into the rail`} onClick={() => put(page)}>
          {stands ? <Check aria-hidden /> : <Plus aria-hidden />}
        </button>
      </div>
    );
  };
  const [others, own] = [found(byUse(outside, uses)), found(inside)];
  return (
    <div className="lens-lr-every" onKeyDown={(event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (query) setQuery("");
      else close();
    }}>
      <label className="lens-lr-find">
        <Search aria-hidden />
        <input ref={field} value={query} placeholder="Find a page" aria-label="Find a page" onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.closest(".lens-lr-every")?.querySelector<HTMLElement>(".lens-lr-choice > .lens-lr-row")?.click(); }} />
      </label>
      {swap ? (
        <div className="lens-lr-tip">
          You opened <b>{swap.outside.label}</b> {times(swap.outsideUses)} in 30 days, and <b>{swap.inside.label}</b> {swap.insideUses ? times(swap.insideUses) : "not at all"}.
          <div>
            <button type="button" onClick={() => change(inside.map((page) => (page === swap.inside ? swap.outside.id : page.id)), `${swap.outside.label} stands where ${swap.inside.label} was`)}>Swap them</button>
            <button type="button" onClick={() => restPair(swap.outside.id, swap.inside.id)}>Not now</button>
          </div>
        </div>
      ) : null}
      {others.length && !words ? <h3 className="lens-lr-heading"><span>Not in your rail</span><span>opened, 30 days</span></h3> : null}
      {others.map((page) => line(page, false))}
      {own.length && !words ? <h3 className="lens-lr-heading"><span>In your rail</span><span>{inside.length} of {MOST_PAGES}</span></h3> : null}
      {own.map((page) => line(page, true))}
      {others.length || own.length ? null : <p className="lens-lr-say">No page with that name.</p>}
      {words ? null : <button type="button" className="lens-lr-key" disabled={best.join() === inside.map((page) => page.id).join()}
        onClick={() => change(best, "Arranged by use")}>Arrange by use</button>}
    </div>
  );
}
