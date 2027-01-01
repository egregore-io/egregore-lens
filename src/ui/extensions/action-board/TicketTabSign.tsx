import { StatusRing } from "./ActionBoardShared";
import { useCachedActionBoardItems } from "./actionBoardStore";

/** Where the ticket of a tab stands. */
export default function TicketTabSign({ params }: { params: Readonly<Record<string, unknown>> }) {
  const ref = params.taskRef, ticket = useCachedActionBoardItems().find((item) => item.ref === ref || item.id === ref);
  return ticket ? <StatusRing status={ticket.status} scope={ticket.egregoreProjectId} /> : null;
}
