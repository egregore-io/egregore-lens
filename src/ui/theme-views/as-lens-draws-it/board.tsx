import { BoardScroll, NewTicket, Tickets, Toolbar, Tracks } from "lens";

export default function Board() {
  return <>
    <BoardScroll>
      <Toolbar />
      <Tracks />
      <Tickets />
    </BoardScroll>
    <NewTicket />
  </>;
}
