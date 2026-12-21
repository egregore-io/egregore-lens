// Project grouping, filters and attention indicators read the ticket store directly.
import { beforeEach, describe, expect, it } from "vitest";
import { __actionColumnsTest, builtInColumns } from "./actionBoardColumns";
import { installWindowReviewMetadata } from "@/ui/extensions/host";
import { EMPTY_DRAFT, type ActionItem } from "./actionBoardModel";
import {
  assigneeGroups,
  discussionState,
  filterListItems,
  filterOptions,
  listComparator,
  formatAge,
  isPersonAssignee,
  isStale,
  listSignals,
  needsYouReason,
  needsMockup,
  nowLine,
  updateLine,
  statusGroups,
  priorityGroups,
  summaryCounts,
  timeInStatusMs,
  EMPTY_LIST_FILTER,
  type ListContext,
} from "./actionBoardListModel";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;

it("requires approval for the current linked version, not a superseded or unversioned mock-up", () => {
  const item = ticket("todo", { metadata: { ui_part: "Both", mockup_approved_path:"view.html", mockup_approved_version:"v1" } });
  const link = {id:"link", kind:"documented_by", state:"active", fromId:item.id, toType:"document", toRef:"view.html",
    toVersion:"v2", metadata:{docType:"mockup", approved:true}, createdAt: 1, updatedAt:1};
  expect(needsMockup({...item, boardLinks:[link]})).toBe(false);
  expect(needsMockup({...item, boardLinks:[{...link, toVersion:null}]})).toBe(true);
  expect(needsMockup({...item, boardLinks:[{...link, metadata:{docType:"mockup"}}]})).toBe(true);
  expect(needsMockup({...item, boardLinks:[{...link, toVersion:"v1", metadata:{docType:"mockup"}}]})).toBe(true);
  expect(needsMockup({...item, boardLinks:[{...link, state:"pruned"}]})).toBe(true);
  expect(needsMockup({...item, boardLinks:[]})).toBe(true);
});

it("marks planned UI work until an approved version is linked", () => {
  const metadata = { ui_part: "Both", mockup_approved_path: "view.html" };
  expect(needsMockup(ticket("todo", { metadata }))).toBe(true);
  expect(needsMockup(ticket("todo", { metadata: { ...metadata, mockup_approved_version: "v2" } }))).toBe(false);
  expect(needsMockup(ticket("backlog", { metadata: { ui_part: "No UI" } }))).toBe(false);
  expect(needsMockup(ticket("done", { metadata }))).toBe(false);
});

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

it("keeps decision tickets out of default views and totals until Type explicitly includes them", () => {
  const question = ticket("todo", {labels:["type:decision"]});
  const task = ticket("todo", {labels:["type:bug"]});
  const rows = [question, task];
  expect(filterOptions(rows).types).toContain("decision");
  expect(filterListItems(rows, EMPTY_LIST_FILTER, ctx())).toEqual([task]);
  expect(summaryCounts(rows, ctx()).all).toBe(1);
  expect(filterListItems(rows, { ...EMPTY_LIST_FILTER, facets:{Status:new Set(["To do"])} }, ctx())).not.toContain(question);
  const decisions = { ...EMPTY_LIST_FILTER, types:new Set(["decision"]) };
  expect(filterListItems(rows, decisions, ctx())).toEqual([question]);
  expect(summaryCounts(rows, ctx(), decisions).all).toBe(2);
});

it("orders tickets by priority by default and supports update time and natural title order", () => {
  const urgent = ticket("todo", {title:"Fix 10", priority:"urgent", updatedAt:10});
  const recent = ticket("todo", {title:"Fix 2", priority:"low", updatedAt:20});
  expect([recent, urgent].sort(listComparator("triage"))).toEqual([urgent, recent]);
  expect([urgent, recent].sort(listComparator("updated"))).toEqual([recent, urgent]);
  expect([urgent, recent].sort(listComparator("title"))).toEqual([recent, urgent]);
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
  it("keeps approved and deferred installs open without re-asking until the captured window", () => {
    const item = ticket("todo", { ...owner("operator"), description: "**Now:** Install the reviewed build",
      scheduledStart: new Date(NOW + HOUR).toISOString(), scheduledEnd: new Date(NOW + 2 * HOUR).toISOString() });
    const deferred = { ...item, metadata: installWindowReviewMetadata(item, "deferred") };
    expect(listSignals(ctx()).needsYou(deferred)).toBeNull();
    expect(listSignals(ctx({ now: NOW + HOUR })).needsYou(deferred)).toBe("owner");
    expect(listSignals(ctx({ now: NOW + HOUR })).needsYou({ ...item,
      metadata: installWindowReviewMetadata(item, "approved") })).toBeNull();
    expect(item.status).toBe("todo");
  });

  it("takes tickets assigned to the person whose status is not terminal, the backlog too", () => {
    expect(isPersonAssignee("operator")).toBe(true);
    expect(isPersonAssignee("Operator")).toBe(true);
    expect(isPersonAssignee("peer")).toBe(false);
    expect(needsYouReason(ticket("in_review", owner("operator")), null)).toBe("owner");
    expect(needsYouReason(ticket("todo", owner("operator")), null)).toBe("owner");
    expect(needsYouReason(ticket("backlog", owner("operator")), null)).toBe("owner");
    expect(needsYouReason(ticket("done", owner("operator")), null)).toBeNull();
    expect(needsYouReason(ticket("cancelled", owner("operator")), null)).toBeNull();
    expect(needsYouReason(ticket("in_review", owner("peer")), null)).toBeNull();
  });

  // The real board, agents' progress lines moved into discussions made 50
  // rows of YOU. Only an entry sent TO the person, still the last word, is a question.
  it("takes a discussion only when its last entry was addressed to the person and they have not answered", () => {
    const at = { id: "e3", preview: "Is 4 GB per agent?", author: { kind: "agent", label: "navigator" }, createdAt: NOW - HOUR };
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
    expect(needsYouReason(ticket("todo", owner("navigator")), note)).toBeNull();
    expect(needsYouReason(ticket("backlog", owner("navigator")), asked)).toBe("question");
    expect(needsYouReason(ticket("todo", owner("navigator")), answered)).toBeNull();
    expect(needsYouReason(ticket("done", owner("navigator")), asked)).toBeNull();
  });
});

describe("the latest-update line", () => {
  it("is the description's Now line, clean, and nothing when there is none", () => {
    expect(nowLine(ticket("todo", { description: "**Now:** Round 3 by pilot (41807fb) with peer\n\n**Left:**\n- review" })))
      .toBe("Round 3 by pilot (41807fb) with peer");
    expect(nowLine(ticket("todo", { description: "Now: In the backlog; not started." }))).toBe("In the backlog; not started.");
    expect(nowLine(ticket("todo", { description: "Just a description." }))).toBeNull();
    expect(nowLine(ticket("todo", { description: "" }))).toBeNull();
  });
});

describe("the second line", () => {
  const update = (body: string, auto = false) => ticket("todo", { latestUpdate: { id: "u", kind: "progress", body, author: "navigator", auto, createdAt: NOW } } as never);
  it("is the latest real update from the Updates log, as one plain line", () => {
    expect(updateLine(update("2026-11-25 18:22 PHT — Packaged into immutable **Daemon r5** (`f75b5b71`)."))).toBe("Packaged into immutable Daemon r5 (f75b5b71).");
    expect(updateLine(update("## Revised 100% Standard ACP v1 Mapping\n\n- Per [Host's rule](https://x.test) try 100%"))).toBe("Revised 100% Standard ACP v1 Mapping · Per Host's rule try 100%");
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
      ticket("todo"), ticket("todo", owner("operator")),
      ticket("in_progress", { statusChangedAt: NOW - 30 * HOUR }),
      ticket("in_review", owner("peer")), ticket("in_review", owner("operator")),
      ticket("blocked"),
      ticket("done"), ticket("done"), ticket("cancelled"),
    ];
    return rows;
  };

  it("keeps each ticket in its own column and folds finished columns", () => {
    const rows = [...board(), ticket("in_review", { parent_id: "t1" })];
    const groups = statusGroups(rows, ctx());
    expect(groups.map(group => group.id)).toEqual(["in_review", "in_progress", "blocked", "todo", "backlog", "done", "cancelled"]);
    expect(groups.flatMap(group => group.rows)).toHaveLength(rows.length);
    for (const group of groups) {
      expect(group.rows.every(row => row.status === group.status)).toBe(true);
      expect(group.foldedByDefault).toBe(["done", "cancelled"].includes(group.id));
    }
    expect(statusGroups([], ctx(), true).map(group => group.id)).toContain("todo");
  });

  it("preserves a project's explicitly reordered columns", () => {
    const defaults = builtInColumns("p1");
    const ordered = [...defaults.columns].reverse().map((column, index) => ({ ...column, position: index }));
    __actionColumnsTest.publish({ ...defaults, columns: ordered });
    expect(statusGroups([], ctx(), true).map(group => group.id)).toEqual(ordered.map(column => column.id));
  });
});

describe("the summary strip", () => {
  it("counts need you, in review, blocked and stale over every ticket, subtasks too", () => {
    const rows = [
      ticket("in_review", owner("operator")), ticket("in_review", { statusChangedAt: NOW - 6 * HOUR }),
      ticket("blocked"), ticket("blocked", { parent_id: "t1" }),
      ticket("in_progress", { statusChangedAt: NOW - 2 * 24 * HOUR }), ticket("done", owner("operator")),
    ];
    // C-097: "All" counts the stories and tickets every total counts (the subtask is under its story).
    expect(summaryCounts(rows, ctx())).toEqual({ all: 5, uncounted: 0, needYou: 1, inReview: 2, blocked: 2, stale: 2 });
  });
});

describe("grouping by assignee", () => {
  it("includes every owner's finished and open tickets, with unassigned tickets last", () => {
    const rows = [ticket("todo", owner("operator")), ticket("done", owner("navigator")), ticket("todo")];
    expect(assigneeGroups(rows).map(group => group.label)).toEqual(["You", "navigator", "No one"]);
  });
});

describe("grouping by priority", () => {
  it("includes every priority in order, including unspecified priorities", () => {
    const rows = [ticket("todo", { priority: "none" }), ticket("done", { priority: "urgent" })];
    expect(priorityGroups(rows).map(group => group.label)).toEqual(["Urgent", "None"]);
  });
});

describe("filters", () => {
  it("keep tickets by type, assignee and priority, and the summary chips filter too", () => {
    const bug = ticket("todo", { labels: ["type:bug"], priority: "urgent", ...owner("peer") });
    const feature = ticket("todo", { labels: ["type:feature"], priority: "low", ...owner("navigator") });
    const mine = ticket("in_review", { ...owner("operator") });
    const all = [bug, feature, mine];
    const ids = (filter: Partial<typeof EMPTY_LIST_FILTER>) =>
      filterListItems(all, { ...EMPTY_LIST_FILTER, ...filter }, ctx()).map((row) => row.id);
    expect(ids({})).toEqual([bug.id, feature.id, mine.id]);
    expect(ids({ types: new Set(["bug"]) })).toEqual([bug.id]);
    expect(ids({ assignees: new Set(["navigator", "operator"]) })).toEqual([feature.id, mine.id]);
    expect(ids({ priorities: new Set(["urgent", "low"] as const) })).toEqual([bug.id, feature.id]);
    expect(ids({ summary: "you" })).toEqual([mine.id]);
    expect(ids({ summary: "review" })).toEqual([mine.id]);
    expect(ids({ facets: { Mine: new Set(["Yes"]) } })).toEqual([mine.id]);
  });

  it("intersects reviewer, HOLD and stuck signals from the current review only", () => {
    const held = ticket("in_progress", {
      activeReview: { roundRef: "r3", round: 3, reviewerId: "navigator", verdict: "HOLD" },
    });
    const passed = ticket("in_review", {
      activeReview: { roundRef: "r4", round: 4, reviewerId: "navigator", verdict: "PASS" },
    });
    const facets = { Reviewer: new Set(["navigator"]), "Has HOLD": new Set(["Yes"]), "Possibly stuck": new Set(["Yes"]) };
    expect(filterListItems([held, passed], { ...EMPTY_LIST_FILTER, facets }, ctx())).toEqual([held]);
  });
});
