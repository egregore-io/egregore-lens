import { useRef, useState, type ComponentProps, type CSSProperties, type FocusEvent, type KeyboardEvent, type RefObject } from "react";
import type { PanePickerRow } from "@/ui/workbench/protocol/panePickerSource";
import { drawingLines } from "./drawings";
import { ThemeView } from "@/ui/theme-views/ThemeView";
import { fitWindows, folderOutline, measurePile, spareWhenLastIsUp, STEP, tabSlot, type Fitted } from "./pileMeasures";
import { MORE, MoreInside, MoreTab, PileActionsContext, WINDOW_PARTS, WindowInside, WindowTab } from "./windowParts";
import type { WindowEntry } from "./windowEntry";

type Props = {
  entries: readonly WindowEntry[];
  width: number;
  room: number;
  narrow: boolean;
  /** The line to type on, above the first folder. */
  above: RefObject<HTMLInputElement>;
  onOpen(entry: WindowEntry): void;
  onOpenRow(entry: WindowEntry, row: PanePickerRow): void;
  onEdit(): void;
};

/** What a theme gets to draw the windows itself. The parts bring all that one can do with them. */
export type NewPaneView = Readonly<{
  width: number;
  room: number;
  narrow: boolean;
  /** Who stands in front. Null: nobody was pressed yet, so the first one. */
  raised: string | null;
  raise(id: string): void;
  /** How many of them fit, each `step` high, beside one that needs `around` and its rows. `beside`: they stand next to it. */
  fit(step: number, around: number, beside?: boolean): Fitted<WindowEntry>;
}>;
export type NewPaneParts = typeof WINDOW_PARTS;
const NO_PARTS = {};

export function FolderPile({ entries, width, room, narrow, above, onOpen, onOpenRow, onEdit }: Props) {
  const [raised, setRaised] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const keys = {
    ref: list,
    onFocus: (event: FocusEvent<HTMLElement>) => {
      const folder = event.target.closest<HTMLElement>("[data-folder]")?.dataset.folder;
      if (folder && event.target.matches(":focus-visible")) setRaised(folder);
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const folder = (event.target as Element).closest<HTMLElement>("[data-folder]");
      const tabs = [...list.current?.querySelectorAll<HTMLButtonElement>("[data-folder-tab]:enabled") ?? []];
      const from = tabs.findIndex((tab) => tab.dataset.folderTab === folder?.dataset.folder);
      if (from < 0) return;
      event.preventDefault();
      const to = from + (event.key === "ArrowDown" ? 1 : -1);
      (to < 0 ? above.current : tabs[to])?.focus();
    },
  };
  const given: NewPaneView = { width, room, narrow, raised, raise: setRaised, fit: (step, around, beside) => fitWindows(entries, room, step, around, beside) };
  return (
    <PileActionsContext.Provider value={{ raise: setRaised, onOpen, onOpenRow, onEdit }}>
      <ThemeView place="new-pane" given={given} components={WINDOW_PARTS} parts={NO_PARTS} frame={(drawn) => <div {...keys}>{drawn}</div>}>
        <Folders entries={entries} width={width} room={room} narrow={narrow} raised={raised} raise={setRaised} keys={keys} />
      </ThemeView>
    </PileActionsContext.Provider>
  );
}

/** As Lens draws them: folders, each with its tab. */
function Folders({ entries, width, room, narrow, raised, raise, keys }: Pick<Props, "entries" | "width" | "room" | "narrow"> & { raised: string | null; raise(id: string): void; keys: ComponentProps<"div"> & { ref: RefObject<HTMLDivElement> } }) {
  const pile = measurePile(entries.length, room);
  const own = entries.slice(0, pile.own);
  const rest = entries.slice(pile.own);
  const ids = [...own.map(({ id }) => id), ...(rest.length ? [MORE] : [])];
  const at = Math.max(0, raised === null ? 0 : ids.indexOf(raised));

  const shape = (index: number) => {
    const slot = tabSlot(index, width, narrow);
    return {
      frame: {
        "data-folder": ids[index],
        "data-raised": index === at || undefined,
        "data-last": index === ids.length - 1 || undefined,
        style: { transform: `translateY(${index * STEP + (index > at ? pile.push : 0)}px)`, height: pile.deep } as CSSProperties,
      },
      outline: (
        <svg className="lens-new-pane-outline" width={width} height={pile.deep} aria-hidden="true" onClick={() => raise(ids[index]!)}>
          <path d={folderOutline(slot, width, pile.deep)} />
        </svg>
      ),
      tab: { left: slot.left, width: slot.width } as CSSProperties,
      foot: (slot.last ? { right: 0 } : { left: slot.left, maxWidth: width - slot.left }) as CSSProperties,
    };
  };

  return (
    <div
      {...keys}
      className="lens-new-pane-folders"
      style={{
        height: pile.height,
        "--rows-seen": pile.rows,
        "--spare": `${at === ids.length - 1 ? spareWhenLastIsUp(pile) : 0}px`,
        "--end": `${pile.end}px`,
      } as CSSProperties}
    >
      {own.map((entry, index) => {
        const { frame, outline, tab, foot } = shape(index);
        return (
          <section key={entry.id} className="lens-new-pane-folder" aria-label={entry.title} data-hue={entry.hue} data-filled={entry.facts.rows.length > 0 || undefined} {...frame}>
            {outline}
            <svg className="lens-new-pane-drawing" viewBox="0 0 200 120" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
              <path d={drawingLines(entry.drawing)} />
            </svg>
            <WindowTab of={entry} raised={index === at} style={tab} />
            <WindowInside of={entry} rows={pile.rows} foot={foot} />
          </section>
        );
      })}
      {rest.length ? (() => {
        const { frame, outline, tab, foot } = shape(own.length);
        return (
          <section key={MORE} className="lens-new-pane-folder" aria-label="More" data-more="" {...frame}>
            {outline}
            <MoreTab count={rest.length} raised={at === own.length} style={tab} />
            <MoreInside of={rest} rows={pile.rows} foot={foot} />
          </section>
        );
      })() : null}
    </div>
  );
}
