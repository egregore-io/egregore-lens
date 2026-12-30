import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { wantsStill } from "../playing";
import { Drawing } from "./Drawing";
import { OverviewContext, overviewReducer, planIn, startOf } from "./state";
import { sheetsOf, WRITE_UP } from "./story";
import { openingSeen } from "./useOpening";
import "./overview.css";

const SECTIONS = new Set(WRITE_UP.sections.map(section => section.id));
/** Below this the window stands above the text. The same width is in overview.css. */
const NARROW = 940;

/** The write-up and, beside it, the window that shows what one reads. Both are about one state. */
export function OverviewFrame({ children, onPage }: { children: ReactNode; onPage(id: string): void }) {
  const [state, dispatch] = useReducer(overviewReducer, null, () => startOf(!openingSeen() && !wantsStill(), wantsStill()));
  const { way, agent, fault, large, section } = state, plan = useMemo(() => planIn(state), [way, agent, fault]), sheets = useMemo(() => sheetsOf(way, agent), [way, agent]);
  const frame = useRef<HTMLDivElement>(null), start = useRef<HTMLElement>(null), [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const box = frame.current!, read = () => setNarrow(box.closest(".kb-page")!.clientWidth <= NARROW);
    read();
    const size = new ResizeObserver(read); size.observe(box);
    return () => size.disconnect();
  }, []);
  // The section that has come up to the line one reads at. The large window covers the text, so nobody reads then.
  useEffect(() => {
    const root = frame.current?.closest(".kb-page");
    if (large || !root || typeof IntersectionObserver === "undefined") return;
    const all = [...frame.current!.querySelectorAll<HTMLElement>("section[data-part]")].filter(part => SECTIONS.has(part.dataset.part!)), seen = new Map<Element, boolean>();
    let latest: string | null = null;
    const watch = new IntersectionObserver(entries => {
      for (const entry of entries) seen.set(entry.target, entry.isIntersecting);
      const reached = all.filter(part => seen.get(part)).at(-1);
      if (reached) latest = reached.dataset.part!;
      dispatch({ type: "read", section: seen.get(start.current!) ? null : latest });
    }, { root, rootMargin: `0px 0px -${narrow ? 22 : 58}% 0px` });
    all.forEach(part => watch.observe(part)); watch.observe(start.current!);
    return () => watch.disconnect();
  }, [large, narrow]);
  useLayoutEffect(() => { frame.current!.querySelectorAll<HTMLElement>("section[data-part]").forEach(part => part.toggleAttribute("data-here", part.dataset.part === section)); }, [section]);
  const overview = useMemo(() => ({ state, plan, sheets, dispatch, onPage }), [state, plan, sheets, onPage]);
  return <OverviewContext.Provider value={overview}>
    <div ref={frame} className="kbo kbo-skin" data-reads={section !== null || undefined} data-large={large || undefined}><i ref={start} className="kbo-start" />{children}<aside><Drawing /></aside></div>
  </OverviewContext.Provider>;
}
