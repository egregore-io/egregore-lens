import { createContext, useContext, type CSSProperties } from "react";
import { Menu } from "lucide-react";
import type { PanePickerRow } from "@/ui/workbench/protocol/panePickerSource";
import { Picture, type PictureOf } from "@/ui/theme-views/Picture";
import { PaneRow } from "./PaneRow";
import type { WindowEntry } from "./windowEntry";

/** Not the id of a window: the place of all that do not fit. */
export const MORE = "more";

export type PileActions = Readonly<{
  raise(id: string): void;
  onOpen(entry: WindowEntry): void;
  onOpenRow(entry: WindowEntry, row: PanePickerRow): void;
  onEdit(): void;
}>;
export const PileActionsContext = createContext<PileActions | null>(null);
const useActions = () => useContext(PileActionsContext)!;

type Placed = { raised: boolean; style?: CSSProperties };

/** The name of a window. The first press brings it to the front, the next one opens it. Pointing at it changes nothing. */
export function WindowTab({ of, raised, style }: Placed & { of: WindowEntry }) {
  const { raise, onOpen } = useActions(), { Sign, facts, id, title, waits } = of;
  return (
    <button
      type="button"
      className="lens-new-pane-tab"
      data-folder-tab={id}
      style={style}
      disabled={Boolean(waits)}
      aria-busy={Boolean(waits) || undefined}
      title={waits ?? (raised ? `Open ${title}` : title)}
      aria-expanded={raised}
      onClick={() => (raised ? onOpen(of) : raise(id))}
    >
      <Sign className="lens-new-pane-icon" />
      <b>{title}</b>
      {facts.count ? <em>{facts.count}</em> : null}
    </button>
  );
}

/** What a window has to say: its first rows, and the line that opens all of it. */
export function WindowInside({ of, rows: seen, foot }: { of: WindowEntry; rows: number; foot?: CSSProperties }) {
  const { onOpen, onOpenRow } = useActions(), { Sign, facts, title, waits } = of, rows = facts.rows.slice(0, seen);
  return (
    <div className="lens-new-pane-inside">
      {rows.map((row) => (
        <button key={row.id} type="button" className="lens-new-pane-row" onClick={() => onOpenRow(of, row)}>
          <PaneRow row={row} Sign={Sign} />
        </button>
      ))}
      <button type="button" className="lens-new-pane-foot" style={foot} disabled={Boolean(waits)} onClick={() => onOpen(of)}>
        {waits ?? (rows.length && facts.all ? facts.all : `Open ${title}`)}
      </button>
    </div>
  );
}

export function MoreTab({ count, raised, style }: Placed & { count: number }) {
  const { raise } = useActions();
  return (
    <button type="button" className="lens-new-pane-tab" data-folder-tab={MORE} style={style} aria-expanded={raised} onClick={() => raise(MORE)}>
      <Menu className="lens-new-pane-icon" />
      <b>More</b>
      <em>{count}</em>
    </button>
  );
}

export function MoreInside({ of, rows, foot }: { of: readonly WindowEntry[]; rows: number; foot?: CSSProperties }) {
  const { onOpen, onEdit } = useActions();
  return (
    <div className="lens-new-pane-inside">
      <div className="lens-new-pane-names" data-long={of.length > rows * 3 + 1 || undefined}>
        {of.map((entry) => (
          <button key={entry.id} type="button" data-hue={entry.hue} title={entry.waits ?? entry.title} disabled={Boolean(entry.waits)} onClick={() => onOpen(entry)}>
            <entry.Sign className="lens-new-pane-icon" />
            <span>{entry.title}</span>
          </button>
        ))}
      </div>
      <button type="button" className="lens-new-pane-foot" style={foot} onClick={onEdit}>Choose what stands above</button>
    </div>
  );
}

const PICTURES: Readonly<Record<string, PictureOf>> = {
  agents: { kind: "peek", name: "agent" },
  channels: { kind: "peek", name: "channel" },
  files: { kind: "peek", name: "file" },
  board: { kind: "peek", name: "ticket" },
  projects: { kind: "project", index: 2 },
  browser: { kind: "section", name: "plans" },
  terminal: { kind: "section", name: "specs" },
  changes: { kind: "section", name: "rcas" },
  video: { kind: "stage", name: "done" },
  jobs: { kind: "stage", name: "in_progress" },
};
const OTHERS: readonly PictureOf[] = ["briefs", "reports", "documents", "decisions"].map((name) => ({ kind: "section", name }));

/** The picture of a window. One that Lens does not know gets one of four, always the same. */
export function WindowPicture({ of }: { of: WindowEntry | null }) {
  if (!of) return <Picture kind="stage" name="backlog" />;
  const known = Object.keys(PICTURES).find((name) => of.id.split(/[^a-z]+/i).includes(name));
  return <Picture {...(known ? PICTURES[known]! : OTHERS[[...of.id].reduce((sum, letter) => sum + letter.charCodeAt(0), 0) % OTHERS.length]!)} />;
}

export const WINDOW_PARTS = { WindowTab, WindowInside, MoreTab, MoreInside, WindowPicture };
