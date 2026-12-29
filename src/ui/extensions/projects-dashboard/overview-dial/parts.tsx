// The small pieces the cards are made of.
import { humanDisplayName } from "@/lib/humanLabels";
import { Rolls } from "@/ui/design/motion/Rolls";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { humanLocalActorName, isGenericLocalActor, useTicketOwnerDisplay } from "@/ui/extensions/host";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";

export type Part = "needs" | "tickets" | "changes" | "agents" | "pages" | "threads";
export type Stage = "blocked" | "review" | "active" | "done" | "new";

const SHAPES: Record<Stage, ReactNode> = {
  active: <><circle cx="8" cy="8" r="6" opacity=".35" /><path d="M8 2a6 6 0 0 1 0 12" /></>,
  review: <><circle cx="8" cy="8" r="6" /><circle cx="8" cy="8" r="2" fill="currentColor" /></>,
  blocked: <><circle cx="8" cy="8" r="6" /><path d="M4 12 12 4" /></>,
  done: <><circle cx="8" cy="8" r="6" /><path d="m5.3 8.2 2 2 3.5-4" /></>,
  new: <path d="M8 4v8M4 8h8" />,
};

export function StageSign({ stage }: { stage: Stage }) {
  return <svg className="od-stage" data-stage={stage} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">{SHAPES[stage]}</svg>;
}

export function ageOf(at: number, now: number) {
  return formatRelativeTime(at, { now, dateFallbackAfterDays: 7, shortDateFallback: true });
}

/** How a person or an agent is called here. A stored id is never shown. */
export function usePersonName(projectId: string) {
  const owner = useTicketOwnerDisplay();
  return (raw: string | null | undefined): string | null => {
    const id = raw?.trim();
    if (!id || /^(unassigned|unknown)$/i.test(id)) return null;
    if (isGenericLocalActor(id)) return humanLocalActorName(id);
    const { name } = owner(projectId, id);
    return humanDisplayName(name, "An agent", id);
  };
}

/**
 * Lines that fit whole. In a closed card what has no room is left out, the
 * number above says how many there are; an opened card shows all and scrolls.
 */
export function Lines({ rows, all = false }: { rows: readonly ReactNode[]; all?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(1);
  const some = rows.length > 0;
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || all || !some) return;
    const measure = () => {
      const line = node.firstElementChild?.getBoundingClientRect().height;
      if (line) setRoom(Math.floor((node.getBoundingClientRect().height + 1) / line));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [all, some]);
  return <div ref={box} className="od-lines" data-none={!all && room < 1 ? "" : undefined}>{all ? rows : rows.slice(0, Math.max(1, room))}</div>;
}

export function Line({ sign, title, detail, end, face, onClick }: {
  sign?: ReactNode; title: ReactNode; detail?: ReactNode; end?: ReactNode; face?: ReactNode; onClick?(): void;
}) {
  return <button type="button" className="od-line" data-two={detail ? "" : undefined} disabled={!onClick} onClick={onClick}
    title={typeof title === "string" ? title : undefined}>
    {sign && <span className="od-line-sign">{sign}</span>}
    <span className="od-line-text"><b>{title}</b>{detail && <small>{detail}</small>}</span>
    {end && <span className="od-line-end">{end}</span>}
    {face && <span className="od-line-face">{face}</span>}
  </button>;
}

export type Count = { key: string; count: number; word: string; stage?: Stage; go?(): void };
export function Counts({ items }: { items: readonly Count[] }) {
  return <div className="od-counts">{items.map(({ key, count, word, stage, go }) =>
    <button key={key} type="button" disabled={!go} onClick={go}>{stage && <StageSign stage={stage} />}<b><Rolls>{count}</Rolls></b>{word}</button>)}</div>;
}

export function Quiet({ children }: { children: ReactNode }) {
  return <p className="od-quiet" role="status">{children}</p>;
}

/** One card. It keeps its place; opened it lies over the whole room below the big card. */
export function Card({ part, count, words, open, turn, link, children }: {
  part: Part; count: ReactNode; words: string; open: boolean; turn(part: Part): void;
  link?: { label: string; go(): void; always?: boolean }; children: ReactNode;
}) {
  return <section className="od-card" data-card={part} data-part={part} data-open={open ? "" : undefined} aria-label={`${typeof count === "string" || typeof count === "number" ? count : ""} ${words}`.trim()}>
    <div className="od-plate" aria-hidden="true" />
    <div className="od-body">
      <header>
        <h2><b>{typeof count === "number" || typeof count === "string" ? <Rolls>{count}</Rolls> : count}</b><span>{words}</span></h2>
        {link && (open || link.always) && <button type="button" className="od-link" onClick={link.go}>{link.label}</button>}
        <button type="button" className="od-turn" data-turn aria-expanded={open} aria-label={open ? "Back to the overview" : `Open ${words}`}
          title={open ? "Back" : "Open"} onClick={() => turn(part)}>{open ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}</button>
      </header>
      {children}
    </div>
  </section>;
}
