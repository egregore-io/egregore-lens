import { describe, expect, it } from "vitest";
import type { ActionItemDocument, PersistedActionItem } from "@/runtime/types/projects";
import {
  autoPickMockupTicket,
  filterTicketOptions,
  folderTicketRef,
  mockupFolderOf,
  orderTicketOptions,
} from "./ticketAutoPick";

const folder = "/work/repo/.git/internal-docs/mockups/t1765-docked-notes-mockups";
const file = `${folder}/notes-v2.html`;

function ticket(n: number, updatedAt: number, extra: Partial<PersistedActionItem> & { links?: object[] } = {}): PersistedActionItem {
  const { links = [], ...rest } = extra;
  return {
    id: `uuid-${n}`, ref: `T-${n}`, title: `Ticket ${n}`, egregoreProjectId: "p1", updatedAt, status: "todo",
    completedAt: null, boardLinks: links, ...rest,
  } as unknown as PersistedActionItem;
}
const designLink = (from: number, toRef: string, extra: object = {}) => ({
  id: `l-${from}-${toRef}`, fromId: `uuid-${from}`, kind: "approved_mockup", toType: "mockup", state: "active",
  createdAt: 1, updatedAt: 1, toRef, metadata: { docType: "mockup", docKind: "mockup", rule: "brief_parse" }, ...extra,
});
const folderLink = (from: number, toRef: string) => ({
  id: `f-${from}`, fromId: `uuid-${from}`, kind: "documented_by", toType: "file", state: "active",
  createdAt: 1, updatedAt: 1, toRef, metadata: { docKind: "folder" },
});
const pick = (tickets: PersistedActionItem[], opts: { path?: string; folder?: string; documents?: ActionItemDocument[]; recorded?: PersistedActionItem | null } = {}) =>
  autoPickMockupTicket({ path: opts.path ?? file, folder: opts.folder ?? folder, documents: opts.documents ?? [], tickets, recorded: opts.recorded ?? null });

describe("folderTicketRef", () => {
  it("reads only a leading t<digits>-", () => {
    expect(folderTicketRef("/a/t1765-docked-notes-mockups")).toBe("T-1765");
    expect(folderTicketRef("t1754-integrations-mockups")).toBe("T-1754");
    expect(folderTicketRef("/a/T42-x-mockups/")).toBe("T-42");
    expect(folderTicketRef("/a/notes-1765-mockups")).toBeNull();
    expect(folderTicketRef("/t1765-parent/notes-mockups")).toBeNull();
    expect(folderTicketRef("/a/xt1765-notes-mockups")).toBeNull();
    expect(folderTicketRef("/a/t1765notes-mockups")).toBeNull();
    expect(folderTicketRef("/a/docked-notes-mockups")).toBeNull();
  });

  it("the folder is a run's root, else the file's <topic>-mockups folder", () => {
    expect(mockupFolderOf(file)).toBe(folder);
    expect(mockupFolderOf(`${folder}/design-run.json`, "/w/run/")).toBe("/w/run");
    expect(mockupFolderOf("/a/mockups/page.html")).toBe("/a/mockups");
  });
});

describe("autoPickMockupTicket", () => {
  it("first fallback: the ticket whose Design field links this file", () => {
    const linked = ticket(1800, 1, { links: [designLink(1800, file)] });
    const result = pick([ticket(1765, 9), linked]);
    expect(result.ticket?.ref).toBe("T-1800");
    expect(result.source).toBe("design");
    // The folder-name ticket stays one click away.
    expect(result.likely.map((l) => [l.ticket.ref, l.source])).toEqual([["T-1800", "design"], ["T-1765", "folder-name"]]);
  });

  it("first fallback: a Design link to the folder itself or to another page in it counts", () => {
    expect(pick([ticket(1765, 9), ticket(1800, 1, { links: [folderLink(1800, `${folder}/`)] })]).ticket?.ref).toBe("T-1800");
    expect(pick([ticket(1765, 9), ticket(1801, 1, { links: [designLink(1801, `${folder}/other-v1.html`)] })]).ticket?.ref).toBe("T-1801");
  });

  it("first fallback: an attached file on the board counts as a link", () => {
    const documents = [{ id: "d", item_id: "uuid-1802", kind: "file", target: file } as unknown as ActionItemDocument];
    expect(pick([ticket(1765, 9), ticket(1802, 1)], { documents }).ticket?.ref).toBe("T-1802");
  });

  it("first fallback: an exact file link beats one to the folder", () => {
    const result = pick([
      ticket(1800, 99, { links: [folderLink(1800, folder)] }),
      ticket(1801, 1, { links: [designLink(1801, file)] }),
    ]);
    expect(result.ticket?.ref).toBe("T-1801");
  });

  it("first fallback tie: the most recently updated wins, the others stay listed", () => {
    const result = pick([
      ticket(1800, 10, { links: [designLink(1800, file)] }),
      ticket(1801, 30, { links: [designLink(1801, file)] }),
      ticket(1802, 20, { links: [designLink(1802, file)] }),
    ]);
    expect(result.ticket?.ref).toBe("T-1801");
    expect(result.likely.map((l) => l.ticket.ref)).toEqual(["T-1801", "T-1802", "T-1800"]);
  });

  it("first fallback ignores removed links and links from other tickets", () => {
    const removed = ticket(1800, 1, { links: [{ ...designLink(1800, file), state: "removed" }, designLink(1999, file)] });
    expect(pick([removed]).ticket).toBeNull();
  });

  it("second fallback: the folder name's ticket when no Design field links it", () => {
    const result = pick([ticket(1900, 99), ticket(1765, 1)]);
    expect(result.ticket?.ref).toBe("T-1765");
    expect(result.source).toBe("folder-name");
  });

  it("second fallback: a ref to a ticket not on the board is skipped", () => {
    const recorded = ticket(1700, 1);
    const result = pick([ticket(1900, 99), recorded], { recorded });
    expect(result.ticket?.ref).toBe("T-1700");
    expect(result.source).toBe("recorded");
  });

  it("third fallback: the folder's recorded ticket; a folder with no ref and no links picks nothing", () => {
    const recorded = ticket(1700, 1);
    const plain = "/work/docked-notes-mockups";
    expect(pick([ticket(1900, 99), recorded], { folder: plain, path: `${plain}/a.html`, recorded }).source).toBe("recorded");
    const none = pick([ticket(1900, 99), ticket(1765, 1)], { folder: plain, path: `${plain}/a.html` });
    expect(none.ticket).toBeNull();
    expect(none.likely).toEqual([]);
  });

  it("never picks a ticket Approve cannot record on", () => {
    const elsewhere = ticket(1765, 1);
    expect(pick([ticket(1900, 99)], { recorded: elsewhere }).ticket).toBeNull();
  });
});

describe("the picker's order and search", () => {
  const open1 = ticket(1, 10);
  const open2 = ticket(2, 30);
  const done = ticket(3, 99, { status: "done" });
  const cancelled = ticket(4, 98, { status: "cancelled" });
  const likely = ticket(5, 1);

  it("likely first, then open by newest update, then closed and done", () => {
    const options = orderTicketOptions([open1, done, open2, cancelled, likely], [{ ticket: likely, source: "folder-name" }]);
    expect(options.map((o) => [o.ref, o.group])).toEqual([
      ["T-5", "likely"], ["T-2", "open"], ["T-1", "open"], ["T-3", "closed"], ["T-4", "closed"],
    ]);
    expect(options[0]!.reason).toBe("Named in the folder");
  });

  it("filters by ref (1765, a number prefix) and by title words", () => {
    const options = [
      { ref: "T-1765", title: "Docked notes" }, { ref: "T-1754", title: "Integrations page" },
      { ref: "T-176", title: "Old notes bug" }, { ref: "T-9", title: "Notes for 1765 follow-up" },
    ];
    expect(filterTicketOptions(options, "T-1765").map((o) => o.ref)).toEqual(["T-1765", "T-9"]);
    expect(filterTicketOptions(options, "1765").map((o) => o.ref)).toEqual(["T-1765", "T-9"]);
    expect(filterTicketOptions(options, "t1754").map((o) => o.ref)).toEqual(["T-1754"]);
    expect(filterTicketOptions(options, "176").map((o) => o.ref)).toEqual(["T-1765", "T-176", "T-9"]);
    expect(filterTicketOptions(options, "notes docked").map((o) => o.ref)).toEqual(["T-1765"]);
    expect(filterTicketOptions(options, "NOTES").map((o) => o.ref)).toEqual(["T-1765", "T-176", "T-9"]);
    expect(filterTicketOptions(options, "  ")).toHaveLength(4);
  });
});
