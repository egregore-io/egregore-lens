import type { BoardOffer } from "@/ui/extensions/action-board/BoardPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./board.css";

const { BoardScroll, NewTicket, Tickets, Toolbar, Tracks } = partsOfLens<BoardOffer>();

/** The board under its name, with a place over every stage, and every open one wide enough for its name. On a project's own page the page has said the name. */
export default function Board({ project }: { project: string | null }) {
  return <>
    <BoardScroll look="obsidian-starlight" stageRoom={13.75}>
      <header className="sl-board-head">{!project && <h1>Board</h1>}<div><Toolbar /></div></header>
      <Tracks />
      <Tickets />
    </BoardScroll>
    <NewTicket />
  </>;
}
