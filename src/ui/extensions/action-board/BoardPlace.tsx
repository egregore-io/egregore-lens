import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useTicketOwnerDisplay } from "@/ui/extensions/host";
import { namedParts, ThemeView } from "@/ui/theme-views/ThemeView";
import { useThemeViews } from "@/ui/theme-views/themeViews";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { captureBoardIntent, itemKind, itemScope, reportBoardGesture, useActionColumnsRevision, type BoardIntent } from "./actionBoardColumns";
import { useListContext } from "./ActionBoardList";
import { filterListItems, type ListFilter } from "./actionBoardListModel";
import { actionDisplayTitle, statusLabel, type ActionItem, type ActionStatus } from "./actionBoardModel";
import { backendRefusalText } from "./actionBoardStore";
import { globalDropTarget, statusColumns, UNPLACED } from "./BoardColumnsViewport";
import { takesMove } from "./manualMove";
import { CLOSED_STAGE, StageRoom } from "./stageRoom";
import { inLibraryStage, type LibraryStage } from "./boardLibraryModel";

const PARTS = namedParts("Toolbar", "Tracks", "Tickets", "NewTicket");
export type BoardParts = Record<keyof typeof PARTS, ReactNode>;

const Scroll = createContext("");
/** The part of the board that scrolls. With `stageRoom` no open stage is narrower than so many rem: as many stay open as fit, the others close to their number and name. With `closedElsewhere` the view lays those out of the row. With `cards` a stage shows so many at once, and a key for all. `look` names the view for its own styles. */
const BoardScroll = ({ stageRoom = 0, closedElsewhere = false, cards = 0, look, children }: { look?: string; stageRoom?: number; closedElsewhere?: boolean; cards?: number; children?: ReactNode }) => {
  const room = useMemo(() => ({ open: stageRoom, closed: closedElsewhere ? 0 : CLOSED_STAGE, cards }), [stageRoom, closedElsewhere, cards]);
  return <StageRoom.Provider value={room}><div className={useContext(Scroll)} data-look={look}>{children}</div></StageRoom.Provider>;
};
const COMPONENTS = { ...PARTS, BoardScroll };
export type BoardOffer = typeof COMPONENTS;

type Shown = {
  scroll: string;
  items: ActionItem[];
  /** A project's own board, or null for the board of all projects. */
  scope: string | null;
  filter: ListFilter;
  stage: LibraryStage;
  project: string | null;
  projectNames: ReadonlyMap<string, string>;
  open(id: string): void;
  move(id: string, status: ActionStatus, intent: BoardIntent): Promise<void>;
  create(): void;
};
/** A ticket as a view gets it. */
type ShownTicket = Readonly<{ id: string; ref: string | null; title: string; stage: { id: string; name: string; kind: string }; owner: string | null; priority: string | null; project: string | null }>;

/** The board, drawn by the theme when it brings a view for it. On the phone it has one form in every theme. */
export function BoardPlace({ shown, parts, children }: { shown: Shown; parts: BoardParts; children: ReactNode }) {
  // Without a view nothing below is worked out.
  const phone = usePhoneLayout(), themed = Boolean(useThemeViews().views.board);
  return themed && !phone ? <Themed shown={shown} parts={parts}>{children}</Themed> : <>{children}</>;
}

function Themed({ shown, parts, children }: { shown: Shown; parts: BoardParts; children: ReactNode }) {
  const { scope, items, filter, stage, projectNames } = shown;
  const ctx = useListContext(scope);
  const revision = useActionColumnsRevision();
  const ownerOf = useTicketOwnerDisplay();
  const [error, setError] = useState<string | null>(null);
  const visible = useMemo(() => filterListItems(items, filter, ctx).filter((item) => inLibraryStage(item, stage)), [items, filter, ctx, revision, stage]);
  const { tickets, stages } = useMemo(() => {
    const ticket = (item: ActionItem): ShownTicket => ({
      id: item.id, ref: item.ref ?? null, title: actionDisplayTitle(item),
      stage: { id: item.status, name: statusLabel(item.status, item), kind: itemKind(item) ?? "" },
      owner: item.assignee?.id ? ownerOf(itemScope(item) || null, item.assignee.id).name : null,
      priority: item.priority && item.priority !== "none" ? item.priority : null,
      project: projectNames.get(itemScope(item)) ?? null,
    });
    const byId = new Map(visible.map((item) => [item.id, ticket(item)]));
    return {
      tickets: [...byId.values()],
      stages: statusColumns(visible, scope).map((column) => ({
        id: column.status, name: column.column?.name ?? column.label ?? statusLabel(column.status), tickets: column.items.map((item) => byId.get(item.id)!),
      })),
    };
  }, [visible, scope, projectNames, ownerOf, revision]);

  // A refusal belongs to the tickets it was about.
  useEffect(() => setError(null), [visible]);
  /** The stage meant: by its id, or one on ("next") or back ("back"). */
  const meant = (item: ActionItem, to: string): string | null => {
    if (to !== "next" && to !== "back") return scope === null ? globalDropTarget(item, to) : to;
    const order = statusColumns([], itemScope(item)).map((column) => column.status).filter((status) => status !== UNPLACED);
    return order[order.indexOf(item.status) + (to === "next" ? 1 : -1)] ?? null;
  };
  const itemOf = (ticket: { id: string }) => visible.find((one) => one.id === ticket.id);
  /** Whether Lens lets the person move it there by hand. */
  const canMove = (ticket: { id: string }, to: string) => {
    const item = itemOf(ticket);
    return Boolean(item && takesMove(item, meant(item, to), items));
  };
  const move = (ticket: { id: string }, to: string) => {
    const item = itemOf(ticket);
    const wanted = item && meant(item, to);
    setError(null);
    if (!item || !wanted || wanted === item.status) return;
    const intent = captureBoardIntent(itemScope(item), wanted);
    reportBoardGesture(intent, shown.move(item.id, wanted, intent), setError, backendRefusalText);
  };
  return (
    <Scroll.Provider value={shown.scroll}>
      <ThemeView place="board" components={COMPONENTS} parts={parts}
        given={{ tickets, stages, project: shown.project, canMove, move, open: (ticket: { id: string }) => shown.open(ticket.id), create: shown.create }}
        frame={(view) => <>{view}{error ? <p className="lens-view-refused" role="alert">{error}</p> : null}</>}>
        {children}
      </ThemeView>
    </Scroll.Provider>
  );
}
