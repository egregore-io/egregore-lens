// T-981 r2.1: the names a board view shows for task owners. Shared through
// `../ticketOwnerNames` so Projects and Action Board surfaces share one owner
// cache without crossing the Projects -> Action Board seam.
export { TicketOwnerNamesSource, useTicketOwnerDisplay } from "../ticketOwnerNames";
