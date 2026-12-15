import { describe, expect, it } from "vitest";

import {
  EMPTY_DRAFT,
  actionDisplayTitle,
  filterActionItems,
  filterTitle,
  getActionBoardRouteState,
  normalizeActionItem,
  projectTracks,
  trackProgress,
  type ActionItem,
} from "./actionBoardModel";

it("treats only the untyped Board owner placeholder as an empty assignee", () => {
  const owner = (assignee: unknown) => normalizeActionItem({ id: "t", owner: "unassigned", assignee })?.assignee;
  const placeholder = { id: "unassigned", name: "unassigned" };
  expect(owner(placeholder)).toEqual({ type: "user", id: "" });
  expect(owner({ ...placeholder, type: "profile" })).toEqual({ type: "profile", id: "unassigned" });
  expect(owner("unassigned")).toEqual({ type: "user", id: "unassigned" });
  expect(owner({ id: "Timber", name: "Timber" })).toEqual({ type: "user", id: "Timber" });
});

it("matches projected work references and update text but not removed documents", () => {
  const item = normalizeActionItem({ id: "t", title: "Work",
    latestUpdate: { id: "u", kind: "note", body: "Staging verified", author: "bravo", createdAt: 23, auto: false },
    boardLinks: [{ fromId:"t", state:"active", toRef:"specs/board.md" },
      { fromId:"t", state:"pruned", toRef:"obsolete.md" }],
  })!;
  const find = (search: string) => filterActionItems([item], {
    search, filter:"all", routeProject:"", routeProjectId:"",
  });
  expect(find("board.md")).toEqual([item]);
  expect(find("staging")).toEqual([item]);
  expect(find("obsolete")).toEqual([]);
});

describe("action item track normalisation", () => {
  it("keeps a stored trackId", () => {
    expect(normalizeActionItem({ id: "a1", trackId: "track-1" })?.trackId).toBe("track-1");
  });

  it("normalises items without a track to null", () => {
    expect(normalizeActionItem({ id: "a1" })?.trackId).toBeNull();
    expect(normalizeActionItem({ id: "a1", trackId: null })?.trackId).toBeNull();
    expect(normalizeActionItem({ id: "a1", trackId: "" })?.trackId).toBeNull();
    expect(normalizeActionItem({ id: "a1", trackId: 7 })?.trackId).toBeNull();
  });

  it("keeps a served display alias and normalises a missing one to null", () => {
    expect(normalizeActionItem({ id: "a1", ref: "T-12" })?.ref).toBe("T-12");
    expect(normalizeActionItem({ id: "a1" })?.ref).toBeNull();
    expect(normalizeActionItem({ id: "a1", ref: 12 })?.ref).toBeNull();
  });

  it("leaves every other field as before", () => {
    const legacy = { id: "a1", title: "Old row", egregoreProjectId: "p1", createdAt: 1, updatedAt: 2 };
    const { trackId, ref, latestUpdate, updateCount, ...rest } = normalizeActionItem(legacy) as ActionItem;
    expect(trackId).toBeNull();
    expect(ref).toBeNull();
    expect(latestUpdate).toBeNull();
    expect(updateCount).toBe(0);
    // Adapted (board successor 3, Bravo ruling (a)): a missing status stays missing (""), never an invented "todo".
    // A row from before time in status reads it from its last write (as the store does).
    expect(rest).toEqual({ ...EMPTY_DRAFT, ...legacy, title: "Old row", status: "", statusChangedAt: 2, currentStep: null, sortOrder: null });
  });

  it("preserves derived association fields when served by the backend", () => {
    const item = normalizeActionItem({
      id: "a2",
      blocked: true,
      blockedByCount: 1,
      blockedByRefs: ["T-156"],
      documentCount: 3,
      linkCount: 2,
    });
    expect(item?.blocked).toBe(true);
    expect(item?.blockedByCount).toBe(1);
    expect(item?.blockedByRefs).toEqual(["T-156"]);
    expect(item?.documentCount).toBe(3);
    expect(item?.linkCount).toBe(2);
  });
});

describe("action board views", () => {
  // Adapted (iteration 2, C-094): the Projects view is retired; its old route opens the List. Ideas is a view.
  it("restores a view from its route param and falls back to the list", () => {
    expect(getActionBoardRouteState({ view: "projects" }).view).toBe("list");
    expect(getActionBoardRouteState({ view: "ideas" }).view).toBe("ideas");
    expect(getActionBoardRouteState({ view: "kanban" }).view).toBe("kanban");
    expect(getActionBoardRouteState({ view: "outline" }).view).toBe("list");
    expect(getActionBoardRouteState({}).view).toBe("list");
  });
});

describe("action board display labels", () => {
  it("derives a visible action title without persisting placeholder copy", () => {
    expect(
      actionDisplayTitle(
        action({
          title: "",
          description: "Review the Projects dashboard labels\nand trim repeats.",
        }),
      ),
    ).toBe("Review the Projects dashboard labels");

    expect(
      actionDisplayTitle(
        action({
          title: "   ",
          description: "",
          linearKey: "LENS-42",
        }),
      ),
    ).toBe("LENS-42");

    expect(actionDisplayTitle(action({ title: "", description: "" }))).toBe(
      "Untitled action",
    );
  });

  it("takes an untitled task's title from its description as clean text, past a leading Now: label", () => {
    const fourPart = "**Now:** The references open in the Control Center; not started.\n\n**Left:**\n- wire the links\n\n**What it is:** a check.";
    expect(actionDisplayTitle(action({ title: "Untitled action", description: fourPart })))
      .toBe("The references open in the Control Center; not started.");
    expect(actionDisplayTitle(action({ title: "", description: "- `lens_thread.py` reads **one** [thread](https://x.example)" })))
      .toBe("lens_thread.py reads one thread");
    expect(actionDisplayTitle(action({ title: "", description: "Now: start with the daemon" }))).toBe("start with the daemon");
    expect(actionDisplayTitle(action({ title: "", description: "**Now:**\nThe second line" }))).toBe("The second line");
  });
});

function action(patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id: "a1",
    createdAt: 1,
    updatedAt: 2,
    ...patch,
  };
}

describe("loose tasks and project tracks", () => {
  const base = { ...EMPTY_DRAFT, createdAt: 1, updatedAt: 1 };
  const items = [
    { ...base, id: "loose", title: "Chore" },
    { ...base, id: "named", title: "Named only", project: "Old project" },
    { ...base, id: "p1-a", title: "A", project: "One", egregoreProjectId: "p1", trackId: "t1", status: "done" },
    { ...base, id: "p1-b", title: "B", project: "One", egregoreProjectId: "p1", trackId: "t1" },
    { ...base, id: "p1-c", title: "C", project: "One", egregoreProjectId: "p1", trackId: "t1", status: "cancelled" },
    { ...base, id: "p1-d", title: "D", project: "One", egregoreProjectId: "p1" },
    { ...base, id: "p2-a", title: "E", project: "Two", egregoreProjectId: "p2", trackId: "t9" },
  ] as ActionItem[];
  const route = { routeProject: "", routeProjectId: "", search: "" };

  it("shows every task without a project id under No project, a project name alone included", () => {
    const ids = filterActionItems(items, { ...route, filter: "noproject" }).map((item) => item.id);
    expect(ids).toEqual(["loose", "named"]);
    // The inbox keeps its meaning (no project name); a name-only task is no
    // longer in neither list.
    expect(filterActionItems(items, { ...route, filter: "inbox" }).map((item) => item.id)).toEqual([
      "loose",
    ]);
    expect(filterTitle("noproject")).toBe("No project");
    expect(getActionBoardRouteState({ filter: "noproject" }).filter).toBe("noproject");
  });

  it("filters a selected project's tasks by track tab", () => {
    const inProject = { ...route, filter: "all" as const, routeProjectId: "p1" };
    expect(filterActionItems(items, { ...inProject, track: "all" }).map((item) => item.id)).toEqual([
      "p1-a",
      "p1-b",
      "p1-c",
      "p1-d",
    ]);
    expect(filterActionItems(items, { ...inProject, track: "overview" })).toHaveLength(4);
    expect(filterActionItems(items, { ...inProject, track: "t1" }).map((item) => item.id)).toEqual([
      "p1-a",
      "p1-b",
      "p1-c",
    ]);
    expect(filterActionItems(items, { ...inProject, track: "none" }).map((item) => item.id)).toEqual([
      "p1-d",
    ]);
    expect(getActionBoardRouteState({ projectId: "p1", track: "t1" }).routeTrack).toBe("t1");
    expect(getActionBoardRouteState({ projectId: "p1" }).routeTrack).toBe("all");
  });

  it("matches a project by id when the route has one, whatever the task's stored label", () => {
    const relabelled = [
      ...items,
      { ...base, id: "p1-old-label", title: "F", project: "One (old name)", egregoreProjectId: "p1" },
      { ...base, id: "name-only", title: "G", project: "One" },
    ] as ActionItem[];
    // The route names the project's current name; the id decides.
    const byId = filterActionItems(relabelled, {
      ...route,
      filter: "all",
      routeProject: "One renamed",
      routeProjectId: "p1",
    }).map((item) => item.id);
    expect(byId).toEqual(["p1-a", "p1-b", "p1-c", "p1-d", "p1-old-label"]);
    // A task without a project id never joins a project's board (No project
    // keeps it), even when its label is the project's name.
    expect(byId).not.toContain("name-only");
    expect(
      filterActionItems(relabelled, { ...route, filter: "all", routeProject: "One", routeProjectId: "p1" }).map(
        (item) => item.id,
      ),
    ).toEqual(["p1-a", "p1-b", "p1-c", "p1-d", "p1-old-label"]);
  });

  it("keeps the name-only match for a route without a project id", () => {
    const relabelled = [
      ...items,
      { ...base, id: "p1-old-label", title: "F", project: "One (old name)", egregoreProjectId: "p1" },
    ] as ActionItem[];
    expect(
      filterActionItems(relabelled, { ...route, filter: "all", routeProject: "One" }).map((item) => item.id),
    ).toEqual(["p1-a", "p1-b", "p1-c", "p1-d"]);
    expect(
      filterActionItems(relabelled, { ...route, filter: "all", routeProject: "Old project" }).map((item) => item.id),
    ).toEqual(["named"]);
  });

  it("counts a track's progress as done over its tasks, cancelled ones left out", () => {
    expect(trackProgress(items, "t1")).toEqual({ done: 1, total: 2 });
    expect(trackProgress(items, "t-empty")).toEqual({ done: 0, total: 0 });
  });

  it("orders a project's tracks by position", () => {
    const track = (id: string, position: number, project_id = "p1") => ({
      id,
      ref: `TR-${id}`,
      project_id,
      name: id,
      summary: "",
      position,
      state: "active" as const,
      created_at: 1,
      updated_at: 1,
    });
    expect(
      projectTracks([track("b", 1), track("x", 0, "p2"), track("a", 0)], "p1").map((entry) => entry.id),
    ).toEqual(["a", "b"]);
  });
});
