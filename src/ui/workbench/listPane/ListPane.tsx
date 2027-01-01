import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ColumnMotion } from "@/ui/design/motion/ColumnMotion";
import { useWholeScreenActive, WholeScreenLeftTab } from "@/ui/workbench/wholeScreen";
import { PaneEdge } from "./PaneEdge";
import { usePaneAtLeast } from "./usePaneAtLeast";
import { USUAL_WIDTHS, type ListPaneState, type ListPaneWidths } from "./useListPane";
import "./ListPane.css";

const LIST_LEAST_PX = 180;
const CONTENT_LEAST_PX = 300;
/** What the content keeps between a list and an aside, to stay readable. */
const CONTENT_BETWEEN_PX = 420;
const ASIDE_LEAST_PX = 220;
/** A strip of the content always stays to press on. */
const DRAWER_MOST = 0.94;

/**
 * One pane in two sizes. With room the list stands beside the content and an
 * aside beside that, as long as the content between them stays readable. With
 * less room the aside, and with little the list too, is a drawer over the
 * content, under the bar, which stays in sight. With the whole screen the list
 * is a tab of the left rail, and the pane is the content's alone.
 */
export function ListPane({ pane, bar, list, listName, aside, asideName, onAsideClose, children }: {
  pane: ListPaneState;
  bar: ReactNode;
  list: ReactNode;
  /** What the list is called in "Width of …" and "Dismiss …". */
  listName: string;
  /** At the right: comments on the content, for instance. Null while it is shut. */
  aside?: ReactNode;
  asideName?: string;
  onAsideClose?: () => void;
  children: ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const { place: rawPlace, tab, hosted, wide, widths } = pane;
  const large = useWholeScreenActive();
  const place = hosted ? "hidden" : rawPlace;
  // The first picture stands still; only changes move.
  const [settled, setSettled] = useState(false);
  useEffect(() => setSettled(true), []);
  const live = (which: keyof ListPaneWidths) => (px: number) =>
    root.current?.style.setProperty(`--pane-${which}`, `${Math.round(px)}px`);
  const whole = () => root.current?.clientWidth ?? 0;
  const besidePx = () => place === "beside" ? widths.list : 0;
  const roomForAside = usePaneAtLeast(root, besidePx() + widths.aside + CONTENT_BETWEEN_PX);
  const asideBeside = wide && roomForAside;
  const which = wide ? "list" : "drawer";
  const reset = (part: keyof ListPaneWidths) => {
    live(part)(USUAL_WIDTHS[part]);
    pane.setWidth(part, USUAL_WIDTHS[part]);
  };
  const done = (part: keyof ListPaneWidths) => (px: number) => {
    live(part)(px);
    pane.setWidth(part, px);
  };
  return (
    <div
      ref={root}
      className="list-pane"
      data-list={place}
      data-wide={wide ? "" : undefined}
      data-aside={aside ? asideBeside ? "beside" : "drawer" : undefined}
      data-settled={settled ? "" : undefined}
      style={{
        "--pane-list": `${widths.list}px`, "--pane-drawer": `${widths.drawer}px`, "--pane-aside": `${widths.aside}px`,
      } as CSSProperties}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (place === "drawer") pane.leave();
        else if (aside && !asideBeside && onAsideClose && (event.target as Element).closest(".list-pane-aside")) onAsideClose();
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {large ? <WholeScreenLeftTab {...tab}>{list}</WholeScreenLeftTab> : null}
      {!hosted && (pane.visited || pane.shown) ? (
        <div className="list-pane-list" {...(pane.shown ? {} : { inert: "", "aria-hidden": true })}>{list}</div>
      ) : null}
      <div className="list-pane-work">
        {bar}
        <div ref={body} className="list-pane-body">
          <div className="list-pane-content" {...(place === "drawer" ? { inert: "" } : {})}>{children}</div>
          {aside ? (
            <aside className="list-pane-aside" aria-label={asideName}>
              <PaneEdge label={`Width of ${(asideName ?? "the column").toLowerCase()}`} side="end" className="list-pane-edge--aside"
                width={() => root.current?.querySelector(".list-pane-aside")?.clientWidth ?? widths.aside}
                limits={() => [ASIDE_LEAST_PX, asideBeside ? whole() - besidePx() - CONTENT_BETWEEN_PX : whole() * DRAWER_MOST]}
                onWidth={live("aside")} onDone={done("aside")} onReset={() => reset("aside")} onGone={() => onAsideClose?.()} />
              {aside}
            </aside>
          ) : null}
        </div>
        {place === "drawer" ? (
          <button type="button" className="list-pane-veil" tabIndex={-1} aria-label={`Dismiss ${listName}`} onClick={pane.leave} />
        ) : null}
      </div>
      <ColumnMotion within={root} column=".list-pane-list" at="left" open={place === "beside"} still={!settled || !wide} />
      <ColumnMotion within={body} column=".list-pane-aside" open={Boolean(aside)} still={!settled} />
      {place === "beside" || place === "drawer" ? (
        <PaneEdge label={`Width of ${listName}`} side="start" className="list-pane-edge--list"
          width={() => root.current?.querySelector(".list-pane-list")?.clientWidth ?? widths[which]}
          limits={() => [LIST_LEAST_PX, wide ? whole() - (aside && asideBeside ? widths.aside + CONTENT_BETWEEN_PX : CONTENT_LEAST_PX) : whole() * DRAWER_MOST]}
          onWidth={live(which)} onDone={done(which)} onReset={() => reset(which)} onGone={pane.hide} />
      ) : null}
    </div>
  );
}
