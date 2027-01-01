import type { BoardOffer } from "@/ui/extensions/action-board/BoardPlace";
import { partsOfLens } from "@/ui/theme-views/lens";
import { Sculpture } from "../Sculpture";
import "./views.css";
import "./board.css";

const { BoardScroll, NewTicket, Tickets, Toolbar, Tracks } = partsOfLens<BoardOffer>();

/** The stages lie at their depths: the nearer to the end, the nearer to the person. The closed ones lie further down. On a project's own page the page has said the name. */
export default function Board({ project }: { project: string | null }) {
  return <>
    <BoardScroll look="deep-sea" closedElsewhere cards={3}>
      <header className="ds-board-head">{!project && <h1>Board</h1>}<div><Toolbar /></div></header>
      <div className="ds-board-over" aria-hidden="true"><Sculpture form="manta" at={22} zoom={1.5} x={.72} y={.04} moves="never" /></div>
      <Tracks />
      <Tickets />
    </BoardScroll>
    <NewTicket />
  </>;
}
