import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType, type KeyboardEvent, type RefObject, type SVGProps } from "react";
import {
  ChevronLeft,
  FileDiff,
  FilePenLine,
  Globe,
  Hash,
  LayoutTemplate,
  MessageSquarePlus,
  Pencil,
  Puzzle,
  RefreshCw,
  SquareTerminal,
  Users,
} from "lucide-react";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import {
  isPanePickerEligible,
  listPanePickerContributions,
  panePickerOpenInput,
  pluginOwnerId,
  subscribePanePickerContributions,
  type PanePickerContribution,
  type PanePickerSnapshot,
} from "@/ui/workbench/protocol/panePickerContribution";
import {
  askPanePickerSource,
  NO_PANE_PICKER_FACTS,
  usePanePickerFacts,
  type PanePickerRow,
} from "@/ui/workbench/protocol/panePickerSource";
import { openPanePickerTarget } from "@/plugin/openPanePickerTarget";
import {
  registeredExtensionIsDisabled,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "@/stores/extensions/extensionHost";
import { Input } from "@/ui/design/primitives/controls/Input";
import { useLayoutPort } from "@/stores/workbench/layout";
import { openWorkspaceFilesPane } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { isLocalShellBinding, localShellsAvailable, withLocalShellCwd } from "@/ui/terminal/localShell";
import {
  LOCAL_SHELL_CWD_PENDING_REASON,
  useActiveShellProjectId,
  useLocalShellCwdFor,
} from "@/ui/terminal/useLocalShellCwd";
import { arrangeWindows, chooseWindows, moveWindow, useChosenWindows } from "./newPane/chosenWindows";
import { bestFound, findEntries, rowsOfEntry, type Found } from "./newPane/findEntries";
import { FolderEditor } from "./newPane/FolderEditor";
import { FolderPile } from "./newPane/FolderPile";
import { NARROW } from "./newPane/pileMeasures";
import { PaneRow } from "./newPane/PaneRow";
import type { WindowEntry } from "./newPane/windowEntry";
import "./new-pane-picker.css";

const ICONS: Record<string, ComponentType<SVGProps<SVGSVGElement>>> = {
  FileDiff,
  FilePenLine,
  Globe,
  Hash,
  LayoutTemplate,
  MessageSquarePlus,
  RefreshCw,
  SquareTerminal,
  Users,
};

/** What is around the folders: the line to type on and the edges of the page. */
const AROUND = 134;
const AROUND_NARROW = 128;
const EDGES = 28;
const WIDEST = 600;

/** The size of the page. Before it is measured: a usual pane. */
function usePageSize() {
  const page = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 430, height: 760 });
  useLayoutEffect(() => {
    const element = page.current;
    if (!element) return undefined;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      if (width && height) setSize((before) => (before.width === width && before.height === height ? before : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { page, ...size };
}

/** The page behind the "+" of the tabs: what this pane is to become. */
export function NewPanePicker(props: PaneContributionRenderProps) {
  const layout = useLayoutPort();
  // the Terminal's local shell starts in the active project's
  // folder (home only when there is none), stamped at click time. While the
  // folder is still being read it waits: opening now would pin a home
  // shell for good (one shell per folder).
  const shellCwd = useLocalShellCwdFor(layout);
  const projectId = useActiveShellProjectId(layout);
  // Capture the active-context snapshot ONCE from the picker's own pane (the
  // frozen render input). We never re-read focus/active-pane globals after this
  // — eligibility and materialization both use this same snapshot (C16 §2.5).
  const sourcePaneId = props.pane.surfaceId ?? props.pane.id;
  const snapshot: PanePickerSnapshot = {
    sourcePaneId,
    ...(props.pane.paneContextBinding !== undefined
      ? { paneContextBinding: props.pane.paneContextBinding }
      : {}),
    ...(props.pane.contextScopeBinding !== undefined
      ? { contextScopeBinding: props.pane.contextScopeBinding }
      : {}),
  };
  const registered = useSyncExternalStore(subscribePanePickerContributions, listPanePickerContributions, listPanePickerContributions);
  useSyncExternalStore(subscribeRegisteredExtensions, registeredExtensionsRevision, registeredExtensionsRevision);
  const options = registered.filter((option) => {
    const plugin = pluginOwnerId(option.owner);
    return !(plugin && registeredExtensionIsDisabled(plugin)) &&
      isPanePickerEligible(option, snapshot) &&
      (localShellsAvailable() || !isLocalShellBinding(option.open.terminalBinding));
  });
  const optionOf = new Map(options.map((option) => [option.id, option]));
  const ids = options.map(({ id }) => id);
  const facts = usePanePickerFacts(ids, projectId);
  const known = JSON.stringify(ids);
  const wake = useRef(options);
  wake.current = options;
  useEffect(() => { for (const option of wake.current) option.wake?.(); }, [known]);

  const chosen = useChosenWindows();
  const arranged = arrangeWindows(options, chosen);
  const entryOf = (option: PanePickerContribution): WindowEntry => ({
    id: option.id,
    title: option.title,
    Sign: option.Icon ?? ICONS[option.icon ?? ""] ?? Puzzle,
    hue: option.hue,
    drawing: option.drawing,
    facts: facts.get(option.id) ?? NO_PANE_PICKER_FACTS,
    ...(shellCwd.status === "pending" && isLocalShellBinding(option.open.terminalBinding)
      ? { waits: LOCAL_SHELL_CWD_PENDING_REASON }
      : {}),
  });
  const shown = arranged.shown.map(entryOf);
  const rest = arranged.rest.map(entryOf);

  const open = (entry: WindowEntry) => {
    const option = optionOf.get(entry.id);
    if (!option || entry.waits) return;
    const plugin = pluginOwnerId(option.owner);
    const target = askPanePickerSource(option.id, (source) => source.window?.({ projectId }) ?? null, null);
    if (plugin && target && openPanePickerTarget(layout, sourcePaneId, plugin, target)) return;
    // props.paneId is the CONTRIBUTION id ("new_pane"); the layout
    // needs the surface instance id carried on the pane.
    const input = panePickerOpenInput(option, snapshot);
    if (option.id === "core.files") {
      // One Files rail element (files-v5a): it opens on
      // All files; an open file is a sub-tab of the same pane.
      openWorkspaceFilesPane(layout, {
        pickerId: sourcePaneId,
        input,
        mode: "browse",
      });
      return;
    }
    // Other entries convert the picker in place in its rail.
    layout.convertSurface(
      sourcePaneId,
      withLocalShellCwd(input, shellCwd.status === "ready" ? shellCwd.cwd : null),
    );
  };
  const openRow = (entry: WindowEntry, row: PanePickerRow) => {
    const option = optionOf.get(entry.id);
    const plugin = option && pluginOwnerId(option.owner);
    // The row may have changed since it was drawn: the owner says where it leads now.
    const current = askPanePickerSource(entry.id, () => row.open(), null);
    if (plugin && current) openPanePickerTarget(layout, sourcePaneId, plugin, current);
  };

  const line = useRef<HTMLInputElement>(null);
  /** The window whose whole list stands here instead of the folders. */
  const [listed, setListed] = useState<string | null>(null);
  const listedEntry = [...shown, ...rest].find(({ id }) => id === listed) ?? null;
  const openFolder = (entry: WindowEntry) => {
    const choosesOne = !entry.waits && askPanePickerSource(entry.id, (source) =>
      Boolean(source.choosesOne && source.find?.("", { projectId }).length), false);
    if (!choosesOne) { open(entry); return; }
    setListed(entry.id);
    line.current?.focus({ preventScroll: true });
  };

  const { page, width, height } = usePageSize();
  const narrow = width < NARROW;
  const [arranging, setArranging] = useState(false);
  const [text, setText] = useState("");
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const pen = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  useEffect(() => {
    if (arranging || !back.current) return;
    back.current = false;
    pen.current?.focus({ preventScroll: true });
  }, [arranging]);

  const inner = Math.min(WIDEST, width) - EDGES;
  if (arranging) {
    // The first change writes down what stood there, then everything is as the person has it.
    const now = () => chosen ?? shown.map(({ id }) => id);
    return (
      <div ref={page} className="lens-new-pane">
        <div className="lens-new-pane-page">
          <FolderEditor
            shown={shown}
            rest={rest}
            width={inner}
            narrow={narrow}
            onMove={(id, to) => chooseWindows(moveWindow(now(), id, to))}
            onAdd={(id) => chooseWindows([...now().filter((other) => other !== id), id])}
            onTakeAway={(id) => chooseWindows(now().filter((other) => other !== id))}
            onReset={() => chooseWindows(null)}
            onDone={() => { back.current = true; setArranging(false); }}
          />
        </div>
      </div>
    );
  }
  return (
    <div ref={page} className="lens-new-pane">
      <div className="lens-new-pane-page">
        <Finder
          line={line}
          pen={pen}
          text={text}
          entries={[...shown, ...rest]}
          listed={listedEntry}
          onLeaveList={() => { setListed(null); setText(""); line.current?.focus({ preventScroll: true }); }}
          projectId={projectId}
          opened={opened}
          onText={(next) => { setText(next); setOpened(new Set()); }}
          onShowAll={(kind) => setOpened(new Set([...opened, kind]))}
          onOpen={({ entry, row }) => (row ? openRow(entry, row) : open(entry))}
          onEdit={() => setArranging(true)}
          onDown={() => page.current?.querySelector<HTMLElement>("[data-folder-tab]:enabled")?.focus()}
        />
        {text.trim() || listedEntry ? null : (
          <FolderPile
            entries={shown}
            width={inner}
            room={height - (narrow ? AROUND_NARROW : AROUND)}
            narrow={narrow}
            above={line}
            onOpen={openFolder}
            onOpenRow={openRow}
            onEdit={() => setArranging(true)}
          />
        )}
      </div>
    </div>
  );
}

type FinderProps = {
  line: RefObject<HTMLInputElement>;
  pen: RefObject<HTMLButtonElement>;
  text: string;
  entries: readonly WindowEntry[];
  /** Only what this window has. */
  listed: WindowEntry | null;
  projectId: string | null;
  opened: ReadonlySet<string>;
  onText(next: string): void;
  onShowAll(kind: string): void;
  onLeaveList(): void;
  onOpen(found: Found): void;
  onEdit(): void;
  /** Down on the empty line goes to the folders. */
  onDown(): void;
};

function Finder({ line, pen, text, entries, listed, projectId, opened, onText, onShowAll, onLeaveList, onOpen, onEdit, onDown }: FinderProps) {
  const list = useId();
  const ask = (entry: WindowEntry, wanted: string) =>
    askPanePickerSource(entry.id, (source) => source.find?.(wanted, { projectId }) ?? [], []);
  const kinds = listed ? rowsOfEntry(text, listed, ask) : findEntries(text, entries, ask, opened);
  const all = kinds.flatMap(({ seen }) => seen);
  /** The marked line. Null: nobody moved the mark yet. */
  const [marked, setMarked] = useState<string | null>(null);
  const moved = marked === null ? -1 : all.findIndex(({ key }) => key === marked);
  const at = moved >= 0 ? moved : bestFound(text, all);
  const typed = text.trim() !== "";
  const listing = typed || listed !== null;
  const idOf = (index: number) => `${list}-${index}`;
  useEffect(() => {
    if (marked !== null) document.getElementById(idOf(at))?.scrollIntoView({ block: "nearest" });
  });

  const press = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" && !listing) onDown();
    else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!all.length) return;
      setMarked(all[Math.max(0, Math.min(all.length - 1, at + (event.key === "ArrowDown" ? 1 : -1)))]!.key);
    } else if (event.key === "Enter") {
      if (all[at]) onOpen(all[at]);
    } else if (event.key === "Escape" && listing) {
      event.stopPropagation();
      if (typed) onText("");
      else onLeaveList();
    } else return;
    event.preventDefault();
  };

  let index = -1;
  return (
    <>
      <div className="lens-new-pane-line">
        <Input
          bare
          ref={line}
          type="text"
          role="combobox"
          aria-label="What do you want to open?"
          placeholder="What do you want to open?"
          autoComplete="off"
          spellCheck={false}
          aria-expanded={listing}
          aria-controls={listing ? list : undefined}
          aria-activedescendant={listing && all.length ? idOf(at) : undefined}
          value={text}
          onChange={(event) => { setMarked(null); onText(event.target.value); }}
          onKeyDown={press}
        />
        <button ref={pen} type="button" aria-label="Edit what stands here" title="Edit" onClick={onEdit}><Pencil /></button>
      </div>
      {listed ? (
        <button type="button" className="lens-new-pane-back" title="Back to the folders" onClick={onLeaveList}>
          <ChevronLeft aria-hidden="true" />{listed.title}
        </button>
      ) : null}
      {listing ? (
        <div id={list} className="lens-new-pane-found" role="listbox" aria-label="Found">
          {kinds.map((kind) => (
            <div key={kind.id} role="group" aria-label={kind.title}>
              {listed ? null : <h2 aria-hidden="true">{kind.title}</h2>}
              {kind.seen.map((found) => {
                index += 1;
                return (
                  <button
                    key={found.key}
                    id={idOf(index)}
                    type="button"
                    role="option"
                    aria-selected={index === at}
                    className="lens-new-pane-row"
                    data-hue={found.entry.hue}
                    disabled={Boolean(!found.row && found.entry.waits)}
                    onClick={() => onOpen(found)}
                  >
                    <PaneRow row={found.row ?? { id: found.key, label: found.label, open: () => null }} Sign={found.entry.Sign} />
                  </button>
                );
              })}
              {kind.seen.length < kind.total ? (
                <button type="button" className="lens-new-pane-every" onClick={() => { onShowAll(kind.id); line.current?.focus(); }}>
                  Show all {kind.total}
                </button>
              ) : null}
            </div>
          ))}
          {kinds.length ? null : <p>Nothing found.</p>}
        </div>
      ) : null}
    </>
  );
}
