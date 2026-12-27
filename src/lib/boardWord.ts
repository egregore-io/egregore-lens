export type BoardWord = "ticket" | "task";

/** The board holds tasks; only inside a project is one called a ticket. This is the one place that says which. */
export const wordOf = (projectId: string | null | undefined): BoardWord => projectId ? "ticket" : "task";

/** A sentence written about tickets, in the word that is right there. Not for text with somebody's own words in it. */
export const said = (projectId: string | null | undefined, text: string): string =>
  projectId ? text : text.replace(/ticket/g, "task").replace(/Ticket/g, "Task");
