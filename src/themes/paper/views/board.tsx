import { SquareKanban } from "lucide-react";
import type { BoardOffer } from "@/ui/extensions/action-board/BoardPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import "./views.css";
import "./board.css";

const { BoardScroll, NewTicket, Tickets, Toolbar, Tracks } = partsOfLens<BoardOffer>();

/** Every open stage is a pocket with its tickets in it. The others are folded away and lie below. On a project's own page the page has said the name. */
export default function Board({ project }: { project: string | null }) {
  return <>
    <BoardScroll look="paper" stageRoom={18} closedElsewhere>
      <header className="pp-board-head">{!project && <h1><span className="pp-sign" aria-hidden="true"><SquareKanban /></span>Board</h1>}<div><Toolbar /></div></header>
      <Tracks />
      <Tickets />
    </BoardScroll>
    <NewTicket />
  </>;
}
