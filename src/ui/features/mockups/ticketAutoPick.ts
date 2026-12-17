// T-1774: the ticket a mock-up's Approve preselects, and the order of the fallback picker.
import type { ActionItemDocument, PersistedActionItem } from "@/runtime/types/projects";
import { findTicketByIdOrRef, normalizeMockupPath, ticketMockupLinks } from "./mockupApproval";
import { mockupTopicFolder } from "./mockupPaths";

export type AutoPickSource = "design" | "folder-name" | "recorded";

export const AUTO_PICK_REASON: Record<AutoPickSource, string> = {
  "design": "Linked in its Design field",
  "folder-name": "Named in the folder",
  "recorded": "Recorded for this folder",
};

export type LikelyTicket = { ticket: PersistedActionItem; source: AutoPickSource };

export type MockupTicketPick = {
  /** The preselected ticket, or null when nothing matches (the picker is the fallback). */
  ticket: PersistedActionItem | null;
  source: AutoPickSource | null;
  /** Every match, in preselect order (the pick first); the picker lists these first. */
  likely: LikelyTicket[];
};

/** The folder whose mock-ups these are: a run's root, else the file's `<topic>-mockups` folder, else its parent. */
export function mockupFolderOf(path: string, runRoot?: string | null): string {
  if (runRoot) return normalizeMockupPath(runRoot);
  const norm = normalizeMockupPath(path);
  return mockupTopicFolder(norm) ?? norm.slice(0, Math.max(0, norm.lastIndexOf("/")));
}

/** `t1765-docked-notes-mockups` → `T-1765`. Only a leading `t<digits>-` counts. */
export function folderTicketRef(folder: string): string | null {
  const name = normalizeMockupPath(folder).split("/").pop() ?? "";
  const match = /^t(\d+)-/i.exec(name);
  return match ? `T-${Number(match[1])}` : null;
}

/** Folder links the brief parser writes (`documented_by` file, docKind folder): a ticket's Design folders. */
function designFolderLinks(ticket: PersistedActionItem) {
  return (ticket.boardLinks ?? []).filter((link) =>
    link.fromId === ticket.id && link.state === "active" && link.toRef.trim() &&
    link.kind === "documented_by" && (link.toType === "file" || link.toType === "folder") &&
    (link.metadata.docKind ?? link.metadata.docType) === "folder");
}

function byNewest(a: PersistedActionItem, b: PersistedActionItem) {
  return (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
}

/**
 * Step 1: tickets whose Design field links this file (exact), else its folder (the folder itself or
 * any file in it). Files attached on the board count as links. Newest-updated first.
 */
export function ticketsLinkingMockupDesign(
  path: string,
  folder: string,
  documents: readonly ActionItemDocument[],
  tickets: readonly PersistedActionItem[],
): PersistedActionItem[] {
  const refsOf = (ticket: PersistedActionItem) => [
    ...ticketMockupLinks(ticket).map((link) => link.toRef),
    ...designFolderLinks(ticket).map((link) => link.toRef),
    ...documents.filter((doc) => doc.kind === "file" && doc.item_id === ticket.id).map((doc) => doc.target),
  ].map((ref) => normalizeMockupPath(ref.trim()));
  const shown = normalizeMockupPath(path);
  const inFolder = (ref: string) => Boolean(folder) &&
    (ref === folder || ref.startsWith(`${folder}/`) || mockupTopicFolder(ref) === folder);
  const exact = tickets.filter((ticket) => refsOf(ticket).includes(shown));
  if (exact.length > 0) return [...exact].sort(byNewest);
  return tickets.filter((ticket) => refsOf(ticket).some(inFolder)).sort(byNewest);
}

/**
 * The ticket Approve preselects, in order: (1) the Design field links this file or folder (several:
 * newest updated), (2) the folder is named `t<N>-…` and T-N is on the board, (3) the folder's
 * recorded ticket. Only `tickets` (those Approve may record on) are ever picked.
 */
export function autoPickMockupTicket(params: {
  path: string;
  folder: string;
  documents: readonly ActionItemDocument[];
  tickets: readonly PersistedActionItem[];
  recorded?: PersistedActionItem | null;
}): MockupTicketPick {
  const { path, folder, documents, tickets, recorded } = params;
  const likely: LikelyTicket[] = [];
  const add = (ticket: PersistedActionItem | null | undefined, source: AutoPickSource) => {
    if (ticket && tickets.includes(ticket) && !likely.some((l) => l.ticket.id === ticket.id)) likely.push({ ticket, source });
  };
  for (const ticket of ticketsLinkingMockupDesign(path, folder, documents, tickets)) add(ticket, "design");
  const ref = folderTicketRef(folder);
  if (ref) add(findTicketByIdOrRef(ref, tickets), "folder-name");
  add(recorded, "recorded");
  const first = likely[0];
  return { ticket: first?.ticket ?? null, source: first?.source ?? null, likely };
}

export function isClosedTicket(ticket: PersistedActionItem): boolean {
  return ticket.status === "done" || ticket.status === "cancelled" || ticket.completedAt != null;
}

export type TicketPickerOption = {
  id: string;
  label: string;
  ref: string;
  title: string;
  group: "likely" | "open" | "closed";
  reason?: string;
};

/** The picker's rows: likely matches (preselect order), then open by newest update, then closed. */
export function orderTicketOptions(
  tickets: readonly PersistedActionItem[],
  likely: readonly LikelyTicket[],
): TicketPickerOption[] {
  const option = (ticket: PersistedActionItem, group: TicketPickerOption["group"], reason?: string): TicketPickerOption => {
    const ref = ticket.ref ?? ticket.id;
    return { id: ref, label: `${ref} · ${ticket.title}`, ref, title: ticket.title, group, ...(reason ? { reason } : {}) };
  };
  const seen = new Set(likely.map((l) => l.ticket.id));
  const rest = tickets.filter((t) => !seen.has(t.id)).sort(byNewest);
  return [
    ...likely.map((l) => option(l.ticket, "likely", AUTO_PICK_REASON[l.source])),
    ...rest.filter((t) => !isClosedTicket(t)).map((t) => option(t, "open")),
    ...rest.filter(isClosedTicket).map((t) => option(t, "closed")),
  ];
}

/**
 * The picker's search: a ref (`T-1765`, `t1765`, or `1765`; a prefix of the number matches) or
 * words that all appear in the title or ref. Order is kept.
 */
export function filterTicketOptions<T extends { ref: string; title: string }>(options: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  const refNumber = /^t?-?\s*(\d+)$/.exec(q)?.[1];
  if (refNumber) {
    return options.filter((o) => (/(\d+)$/.exec(o.ref)?.[1] ?? "").startsWith(refNumber) ||
      o.title.toLowerCase().includes(refNumber));
  }
  const words = q.split(/\s+/);
  return options.filter((o) => {
    const hay = `${o.ref} ${o.title}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
