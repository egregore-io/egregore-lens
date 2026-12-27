import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { LineFigure, type LineSheet } from "@/ui/design/primitives";
import { makerNames, MakerFace } from "./changesParts";
import { drawBranches, drawRings, faceSizeOf, placeFaces, placeRings, ringsSizeOf, type BranchesDrawing } from "./changesLines";
import type { ChangeSummary, GateDef, GateKind } from "./changesStore";

const HEIGHT = { wide: 500, middle: 500, small: 290 } as const;

/** The width it is shown in. */
function useWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1116);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => { if (node.clientWidth) setWidth(node.clientWidth); });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
}

/**
 * A ring for each stage with the makers' faces, and beside it the list of the
 * stage that is open. A press on a stage opens its list.
 */
export function StageRings({ gates, byGate, open, onOpenStage, hoveredKey, onHover, onOpenChange, seedOf, children }: {
  gates: readonly GateDef[];
  byGate: ReadonlyMap<string, readonly ChangeSummary[]>;
  open: GateDef;
  onOpenStage(gateId: string): void;
  hoveredKey: string | null;
  onHover(changeKey: string | null): void;
  onOpenChange(change: ChangeSummary): void;
  seedOf(name: string): string | undefined;
  /** The list of the open stage. */
  children: ReactNode;
}) {
  const [frame, width] = useWidth();
  const size = ringsSizeOf(width);
  const rings = useMemo(
    () => placeRings(gates.map(({ id, kind }) => ({ id, kind, count: byGate.get(id)?.length ?? 0 })), width, HEIGHT[size], size),
    [byGate, gates, size, width],
  );
  // The colours of the stages are read again only when the theme gives other ones.
  const inks = useRef<{ of: string; by: Map<GateKind, string> }>({ of: "", by: new Map() });
  const draw = useCallback((sheet: LineSheet) => {
    if (inks.current.of !== sheet.ink) inks.current = { of: sheet.ink, by: new Map() };
    const { by } = inks.current;
    drawRings(sheet, rings, open.id, size, (kind) => {
      const known = by.get(kind);
      if (known) return known;
      const ink = getComputedStyle(sheet.canvas).getPropertyValue(`--changes-ring-${kind}`).trim() || sheet.ink;
      by.set(kind, ink);
      return ink;
    });
  }, [open.id, rings, size]);
  const face = faceSizeOf(size);

  return (
    <section className="changes-rings" ref={frame} data-size={size} onMouseLeave={() => onHover(null)}>
      <div className="changes-rings-sky" style={{ height: HEIGHT[size] }}>
        <LineFigure draw={draw} className="changes-rings-lines" />
        {rings.map((ring) => {
          const all = byGate.get(ring.id) ?? [];
          // What waits for the person is never one of those left out.
          const mine = (change: ChangeSummary) => change.gate?.turn === "You";
          const items = [...all.filter(mine), ...all.filter((change) => !mine(change))];
          return placeFaces(ring, size, width).map((place, n) => {
            const change = items[n]!;
            const maker = change.makers[0] ?? "?";
            return (
              // The list says the same in words: the faces are only a shorter way for the pointer.
              <button
                key={change.changeKey}
                type="button"
                tabIndex={-1}
                aria-hidden="true"
                className="changes-ring-face"
                data-stopped={change.gate?.stopped || undefined}
                data-dim={ring.id !== open.id || undefined}
                data-lit={hoveredKey === change.changeKey || undefined}
                style={{ left: place.left, top: place.top, width: face, height: face }}
                title={`${change.title}\n${makerNames(change.makers)}`}
                onMouseEnter={() => onHover(change.changeKey)}
                onClick={() => onOpenChange(change)}
              >
                <MakerFace name={maker} seed={change.agents.find(({ name }) => name === maker)?.avatarSeed ?? seedOf(maker)} />
              </button>
            );
          });
        })}
        <div className="changes-ring-names" role="group" aria-label="Stages">
          {rings.map((ring, n) => (
            <button
              key={ring.id}
              type="button"
              aria-pressed={ring.id === open.id}
              style={{ left: ring.x - ring.across }}
              onClick={() => onOpenStage(ring.id)}
            >
              {gates[n]!.name} <i>{ring.count}</i>
            </button>
          ))}
        </div>
      </div>
      <div className="changes-rings-list" key={open.id}>{children}</div>
    </section>
  );
}

/** A way to the branches that stand beside the stages, with a drawing of its own. */
export function BranchesTile({ name, says, drawing, open, onPress }: {
  name: string; says: string; drawing: BranchesDrawing;
  /** Absent where it leads to another page. */
  open?: boolean;
  onPress(): void;
}) {
  const draw = useCallback((sheet: LineSheet) => drawBranches(sheet, drawing), [drawing]);
  return (
    <button type="button" className="changes-tile" data-drawing={drawing} aria-expanded={open} onClick={onPress}>
      <LineFigure draw={draw} />
      <b>{name}</b>{" "}
      <small>{says}</small>
    </button>
  );
}
