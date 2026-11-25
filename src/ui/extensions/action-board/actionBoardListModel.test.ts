// The Action Board list, redrawn (Earl approved 2026-11-25): what each row
// and group shows is derived from the store's real data only. Needs you,
// time in status and stale, the group order by attention, the summary
// strip, the three groupings, the subtask tree and the filters.
import { beforeEach, describe, expect, it } from "vitest";
import { __actionColumnsTest } from "./actionBoardColumns";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import {
  SUBTASK_PREVIEW,
  assigneeGroups,
  discussionState,
  filterListItems,
  formatAge,
  isPersonAssignee,
  isStale,
  needsYouReason,
  nowLine,
  updateLine,
  statusGroups,
  storyGroups,
  subtaskRows,
  summaryCounts,
  timeInStatusMs,
  EMPTY_LIST_FILTER,
  type ListContext,
} from "./actionBoardListModel";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;

let serial = 0;
function ticket(status: string, patch: Partial<ActionItem> = {}): ActionItem {
  serial += 1;
  return {
    ...EMPTY_DRAFT,
    id: patch.id ?? `t${serial}`,
    ref: `T-${serial}`,
    title: `Ticket ${serial}`,
    status,
    egregoreProjectId: "p1",
    createdAt: NOW - 10 * 24 * HOUR,
    updatedAt: NOW - HOUR,
    statusChangedAt: NOW - HOUR,
    ...patch,
  };
}
const owner = (id: string) => ({ assignee: { type: "user" as const, id } });
const ctx = (patch: Partial<ListContext> = {}): ListContext => ({ now: NOW, scope: "p1", discussions: new Map(), ...patch });

beforeEach(() => {
  __actionColumnsTest.reset();
  serial = 0;
});

describe("time in status", () => {
  it("counts from the store's time, and an older row from its last write", () => {
    expect(timeInStatusMs(ticket("todo", { statusChangedAt: NOW - 33 * MIN }), NOW)).toBe(33 * MIN);
    expect(timeInStatusMs(ticket("todo", { statusChangedAt: undefined, updatedAt: NOW - 2 * HOUR }), NOW)).toBe(2 * HOUR);
  });

  it("reads as minutes, hours, then days", () => {
    expect(formatAge(0)).toBe("1m");
    expect(formatAge(33 * MIN)).toBe("33m");
    expect(formatAge(4 * HOUR + 59 * MIN)).toBe("4h");
    expect(formatAge(52 * HOUR)).toBe("2d");
  });

  it("is stale in review past 4.5 h, in progress past a day, waiting on you past 4 h", () => {
    const at = (status: string, ms: number) => ticket(status, { statusChangedAt: NOW - ms });
    expect(isStale(at("in_review", 4 * HOUR), NOW, false)).toBe(false);
    expect(isStale(at("in_review", 5 * HOUR), NOW, false)).toBe(true);
    expect(isStale(at("in_progress", 23 * HOUR), NOW, false)).toBe(false);
    expect(isStale(at("in_progress", 25 * HOUR), NOW, false)).toBe(true);
    expect(isStale(at("todo", 30 * 24 * HOUR), NOW, false)).toBe(false);
    expect(isStale(at("todo", 5 * HOUR), NOW, true)).toBe(true);
    expect(isStale(at("done", 30 * 24 * HOUR), NOW, false)).toBe(false);
  });
});

describe("Needs you (the Overview's Actionables rule, one source)", () => {
  it("takes tickets assigned to the person whose status is not terminal, the backlog too", () => {
    expect(isPersonAssignee("earl")).toBe(true);
    expect(isPersonAssignee("Earl")).toBe(true);
    expect(isPersonAssignee("paul")).toBe(false);
    expect(needsYouReason(ticket("in_review", owner("earl")), null)).toBe("owner");
    expect(needsYouReason(ticket("todo", owner("earl")), null)).toBe("owner");
    expect(needsYouReason(ticket("backlog", owner("earl")), null)).toBe("owner");
    expect(needsYouReason(ticket("done", owner("earl")), null)).toBeNull();
    expect(needsYouReason(ticket("cancelled", owner("earl")), null)).toBeNull();
    expect(needsYouReason(ticket("in_review", owner("paul")), null)).toBeNull();
  });

  // The real board, 2026-11-25: agents' progress lines moved into discussions made 50
  // rows of YOU. Only an entry sent TO the person, still the last word, is a question.
  it("takes a discussion only when its last entry was addressed to the person and they have not answered", () => {
    const at = { id: "e3", preview: "Is 4 GB per agent?", author: { kind: "agent", label: "neon" }, createdAt: NOW - HOUR };
    const note = discussionState({ taskId: "x", count: 3, state: "open", latest: at } as never)!;
    const asked = discussionState({ taskId: "x", count: 3, state: "open", latest: { ...at, addressedToPerson: true } } as never)!;
    const answered = discussionState({
      taskId: "x", count: 4, state: "open",
      latest: { id: "e4", preview: "Per agent.", author: { kind: "user", label: "You" }, createdAt: NOW - HOUR, addressedToPerson: true },
    } as never)!;
    const closed = discussionState({ taskId: "x", count: 3, state: "closed", latest: { ...at, addressedToPerson: true } } as never)!;
    expect(note.waitingOnYou).toBe(false);
    expect(asked.waitingOnYou).toBe(true);
    expect(answered.waitingOnYou).toBe(false);
    expect(closed.waitingOnYou).toBe(false);
    expect(needsYouReason(ticket("todo", owner("neon")), note)).toBeNull();
    expect(needsYouReason(ticket("backlog", owner("neon")), asked)).toBe("question");
    expect(needsYouReason(ticket("todo", owner("neon")), answered)).toBeNull();
    expect(needsYouReason(ticket("done", owner("neon")), asked)).toBeNull();
  });
});

describe("the latest-update line", () => {
  it("is the description's Now line, clean, and nothing when there is none", () => {
    expect(nowLine(ticket("todo", { description: "**Now:** Round 3 by peeta (41807fb) with paul\n\n**Left:**\n- review" })))
      .toBe("Round 3 by peeta (41807fb) with paul");
    expect(nowLine(ticket("todo", { description: "Now: In the backlog; not started." }))).toBe("In the backlog; not started.");
    expect(nowLine(ticket("todo", { description: "Just a description." }))).toBeNull();
    expect(nowLine(ticket("todo", { description: "" }))).toBeNull();
  });
});

describe("the second line (hand check 2026-11-25: raw discussion dumps running to the edge)", () => {
  const update = (body: string, auto = false) => ticket("todo", { latestUpdate: { id: "u", kind: "progress", body, author: "neon", auto, createdAt: NOW } } as never);
  it("is the latest real update from the Updates log, as one plain line", () => {
    expect(updateLine(update("2026-11-25 18:22 PHT — Packaged into immutable **Daemon r5** (`f75b5b71`)."))).toBe("Packaged into immutable Daemon r5 (f75b5b71).");
    expect(updateLine(update("## Revised 100% Standard ACP v1 Mapping\n\n- Per [Earl's rule](https://x.test) try 100%"))).toBe("Revised 100% Standard ACP v1 Mapping · Per Earl's rule try 100%");
    expect(updateLine(update("2026-11-25: Passed round 4"))).toBe("Passed round 4");
    expect(updateLine(update("2026-11-25 — Built, sealed"))).toBe("Built, sealed");
    expect(updateLine(update("> quoted\n\n\n  spaced   out  "))).toBe("quoted · spaced out");
  });
  it("is nothing without a real update: no log entry, an automatic one, or an empty body", () => {
    expect(updateLine(ticket("todo", { description: "**Now:** Round 3" }))).toBeNull();
    expect(updateLine(update("Moved to In Review", true))).toBeNull();
    expect(updateLine(update("  ## \n"))).toBeNull();
  });
});

describe("grouping by status", () => {
  const board = () => {
    const rows = [
      ticket("backlog"), ticket("backlog"),
      ticket("todo"), ticket("todo", owner("earl")),
      ticket("in_progress", { statusChangedAt: NOW - 30 * HOUR }),
      ticket("in_review", owner("paul")), ticket("in_review", owner("earl")),
      ticket("blocked"),
      ticket("done"), ticket("done"), ticket("cancelled"),
    ];
    return rows;
  };

  it("pins Needs you, then orders by attention; Done and Cancelled fold", () => {
    const rows = board();
    const groups = statusGroups(rows, rows, ctx());
    expect(groups.map((group) => [group.label, group.count, group.foldedByDefault])).toEqual([
      ["Needs you", 2, false],
      ["In Review", 1, false],
      ["In Progress", 1, false],
      ["Blocked", 1, false],
      ["Todo", 1, false],
      ["Backlog", 2, false],
      ["Done", 2, true],
      ["Cancelled", 1, true],
    ]);
  });

  it("moves Needs you rows out of their status group, so each shows once", () => {
    const rows = board();
    const groups = statusGroups(rows, rows, ctx());
    const shown = groups.flatMap((group) => group.rows.map((row) => row.id));
    expect(new Set(shown).size).toBe(shown.length);
    expect(groups[0]!.rows.map((row) => row.assignee.id)).toEqual(["earl", "earl"]);
    expect(groups[0]!.rows.map((row) => row.status).sort()).toEqual(["in_review", "todo"]);
  });

  it("counts blocked and stale in each header", () => {
    const rows = board();
    const groups = statusGroups(rows, rows, ctx());
    expect(groups.find((group) => group.label === "In Progress")!.marks).toMatchObject({ stale: 1, blocked: 0 });
    expect(groups.find((group) => group.label === "Blocked")!.marks).toMatchObject({ blocked: 1 });
  });

  it("puts a subtask that needs the person in Needs you only when its story does not", () => {
    const story = ticket("todo", { id: "s" });
    const kid = ticket("todo", { parent_id: "s", ...owner("earl") });
    const mineStory = ticket("todo", { id: "m", ...owner("earl") });
    const mineKid = ticket("todo", { parent_id: "m", ...owner("earl") });
    const all = [story, kid, mineStory, mineKid];
    const groups = statusGroups([story, mineStory], all, ctx());
    expect(groups[0]!.rows.map((row) => row.id)).toEqual(expect.arrayContaining([kid.id, mineStory.id]));
    expect(groups[0]!.rows).toHaveLength(2);
    // One number: the header counts every waiting ticket (the strip's chip counts the same), no second count.
    expect(groups[0]!.count).toBe(3);
    expect(groups[0]!.note).toBeUndefined();
  });
});

describe("the summary strip", () => {
  it("counts need you, in review, blocked and stale over every ticket, subtasks too", () => {
    const rows = [
      ticket("in_review", owner("earl")), ticket("in_review", { statusChangedAt: NOW - 6 * HOUR }),
      ticket("blocked"), ticket("blocked", { parent_id: "t1" }),
      ticket("in_progress", { statusChangedAt: NOW - 2 * 24 * HOUR }), ticket("done", owner("earl")),
    ];
    expect(summaryCounts(rows, ctx())).toEqual({ needYou: 1, inReview: 2, blocked: 2, stale: 2 });
  });
});

describe("grouping by assignee", () => {
  it("puts the person first, then load, then no one folded; done tickets are not listed", () => {
    const rows = [
      ticket("todo", owner("bob")),
      ticket("in_progress", owner("peeta")), ticket("in_progress", owner("peeta")), ticket("todo", owner("peeta")),
      ticket("in_review", owner("paul")),
      ticket("todo", owner("earl")),
      ticket("todo"), ticket("done", owner("bob")),
    ];
    const groups = assigneeGroups(rows, ctx());
    expect(groups.map((group) => [group.label, group.count, group.foldedByDefault, group.marks.tag ?? null])).toEqual([
      ["You", 1, false, null],
      ["peeta", 3, false, null],
      ["paul", 1, false, "reviewing"],
      ["bob", 1, false, "idle"],
      ["No one", 1, true, null],
    ]);
    const peeta = groups[1]!;
    expect(peeta.rows.map((row) => row.status)).toEqual(["in_progress", "in_progress"]);
    expect(peeta.rest.map((row) => row.status)).toEqual(["todo"]);
  });
});

describe("grouping by story", () => {
  it("groups by track, stories first, the tickets without a story folded behind one line", () => {
    const tracks = [
      { id: "tr2", ref: "TR-2", name: "Daemon", project_id: "p1", position: 0 },
      { id: "tr1", ref: "TR-1", name: "SDK hooks", project_id: "p1", position: 1 },
    ] as never;
    const story = ticket("in_progress", { id: "st", trackId: "tr2" });
    const kid = ticket("todo", { parent_id: "st", trackId: "tr2" });
    const loose = ticket("todo", { trackId: "tr2" });
    const sdk = ticket("todo", { trackId: "tr1" });
    const none = ticket("todo");
    const all = [story, kid, loose, sdk, none];
    const groups = storyGroups([story, loose, sdk, none], all, tracks, ctx());
    expect(groups.map((group) => [group.trackRef ?? null, group.label, group.count])).toEqual([
      ["TR-2", "Daemon", 2],
      ["TR-1", "SDK hooks", 1],
      [null, "No track", 1],
    ]);
    expect(groups[0]!.rows.map((row) => row.id)).toEqual(["st"]);
    expect(groups[0]!.rest.map((row) => row.id)).toEqual([loose.id]);
    expect(groups[1]!.rows.map((row) => row.id)).toEqual([sdk.id]);
  });
});

describe("a story's subtasks", () => {
  it("shows six active first; the rest, the done and the dropped fold", () => {
    const kids = [
      ...Array.from({ length: 9 }, (_, index) => ticket(index < 3 ? "in_progress" : "todo")),
      ticket("done"), ticket("done"), ticket("cancelled"),
    ];
    expect(kids).toHaveLength(12);
    const rows = subtaskRows(kids.reverse());
    expect(rows.live).toHaveLength(SUBTASK_PREVIEW);
    expect(rows.live.slice(0, 3).every((row) => row.status === "in_progress")).toBe(true);
    expect(rows.more).toHaveLength(3);
    expect(rows.done).toHaveLength(2);
    expect(rows.dropped).toHaveLength(1);
  });
});

describe("filters", () => {
  it("keep tickets by type, assignee and priority, and the summary chips filter too", () => {
    const bug = ticket("todo", { labels: ["type:bug"], priority: "urgent", ...owner("paul") });
    const feature = ticket("todo", { labels: ["type:feature"], priority: "low", ...owner("neon") });
    const mine = ticket("in_review", { ...owner("earl") });
    const all = [bug, feature, mine];
    const ids = (filter: Partial<typeof EMPTY_LIST_FILTER>) =>
      filterListItems(all, { ...EMPTY_LIST_FILTER, ...filter }, ctx()).map((row) => row.id);
    expect(ids({})).toEqual([bug.id, feature.id, mine.id]);
    expect(ids({ types: new Set(["bug"]) })).toEqual([bug.id]);
    expect(ids({ assignees: new Set(["neon", "earl"]) })).toEqual([feature.id, mine.id]);
    expect(ids({ priorities: new Set(["urgent", "low"] as const) })).toEqual([bug.id, feature.id]);
    expect(ids({ summary: "you" })).toEqual([mine.id]);
    expect(ids({ summary: "review" })).toEqual([mine.id]);
  });
});
