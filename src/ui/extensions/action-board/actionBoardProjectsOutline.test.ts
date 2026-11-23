import { describe, expect, it } from "vitest";
import type { ActionTrack } from "@/runtime/types/projects";
import { EMPTY_DRAFT, toDateKey, type ActionItem } from "./actionBoardModel";
import { buildProjectsOutline, type ProjectsOutlineInput } from "./actionBoardProjectsOutline";

function task(id: string, patch: Partial<ActionItem> = {}): ActionItem {
  return {
    ...EMPTY_DRAFT,
    id,
    title: id,
    project: "Alpha",
    egregoreProjectId: "pa",
    trackId: null,
    createdAt: 1,
    updatedAt: 1,
    ...patch,
  } as ActionItem;
}

function track(id: string, patch: Partial<ActionTrack> = {}): ActionTrack {
  return {
    id,
    ref: `TR-${id}`,
    project_id: "pa",
    name: id,
    summary: "",
    position: 0,
    state: "active",
    created_at: 1,
    updated_at: 1,
    ...patch,
  };
}

const PROJECTS = [
  { id: "pb", name: "Beta" },
  { id: "pa", name: "Alpha" },
  { id: "pc", name: "Gamma" },
];

function outline(patch: Partial<ProjectsOutlineInput> = {}) {
  return buildProjectsOutline({
    items: [],
    projects: PROJECTS,
    tracks: [],
    filter: "all",
    search: "",
    showArchived: new Set(),
    showEmpty: true,
    ...patch,
  });
}

const projectNames = (result: ReturnType<typeof outline>) => result.projects.map((group) => group.project.name);
const groupLabels = (result: ReturnType<typeof outline>, projectId: string) =>
  result.projects
    .find((group) => group.project.id === projectId)
    ?.groups.map((group) => (group.track ? group.track.name : "No track"));
const rowIds = (result: ReturnType<typeof outline>, projectId: string, groupIndex = 0) =>
  result.projects.find((group) => group.project.id === projectId)?.groups[groupIndex]?.items.map((item) => item.id);

describe("Projects outline: project, track, task", () => {
  it("groups projects in the given project order, tracks in track order, then No track", () => {
    const result = outline({
      items: [
        task("a-loose"),
        task("a-build", { trackId: "build" }),
        task("a-design", { trackId: "design" }),
        task("b-1", { egregoreProjectId: "pb", project: "Beta" }),
      ],
      tracks: [
        track("build", { position: 1 }),
        track("design", { position: 0 }),
        track("other", { project_id: "pb", position: 0 }),
      ],
    });
    expect(projectNames(result)).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(groupLabels(result, "pa")).toEqual(["design", "build", "No track"]);
    expect(rowIds(result, "pa", 0)).toEqual(["a-design"]);
    expect(rowIds(result, "pa", 1)).toEqual(["a-build"]);
    expect(rowIds(result, "pa", 2)).toEqual(["a-loose"]);
    // Beta's track is shown (show empty on) and its track-less task is under No track.
    expect(groupLabels(result, "pb")).toEqual(["other", "No track"]);
  });

  it("orders rows like the list view: status order, then priority, then most recently updated", () => {
    const result = outline({
      items: [
        task("todo-low", { status: "todo", priority: "low", updatedAt: 9 }),
        task("done", { status: "done", priority: "urgent" }),
        task("doing", { status: "in_progress" }),
        task("todo-high-old", { status: "todo", priority: "high", updatedAt: 1 }),
        task("todo-high-new", { status: "todo", priority: "high", updatedAt: 5 }),
        task("review", { status: "in_review" }),
      ],
    });
    expect(rowIds(result, "pa")).toEqual([
      "todo-high-new",
      "todo-high-old",
      "todo-low",
      "doing",
      "review",
      "done",
    ]);
  });

  it("shows No track only when it has tasks", () => {
    const result = outline({
      items: [task("a1", { trackId: "design" })],
      tracks: [track("design")],
    });
    expect(groupLabels(result, "pa")).toEqual(["design"]);
  });

  it("puts a task whose track is not known (yet) under No track rather than losing it", () => {
    const result = outline({ items: [task("a1", { trackId: "gone" })], tracks: [track("design")] });
    expect(groupLabels(result, "pa")).toEqual(["design", "No track"]);
    expect(rowIds(result, "pa", 1)).toEqual(["a1"]);
  });
});

describe("Projects outline: archived tracks", () => {
  const items = [task("live", { trackId: "design" }), task("old", { trackId: "attic" })];
  const tracks = [track("design", { position: 0 }), track("attic", { position: 1, state: "archived" })];

  it("hides archived tracks and their tasks by default and reports how many there are", () => {
    const result = outline({ items, tracks });
    const alpha = result.projects.find((group) => group.project.id === "pa")!;
    expect(groupLabels(result, "pa")).toEqual(["design"]);
    expect(alpha.archivedTracks).toBe(1);
    expect(alpha.showArchived).toBe(false);
    // The project's counts still cover every task it has.
    expect(alpha.counts).toEqual({ open: 2, done: 0, total: 2 });
  });

  it("shows archived tracks after the active ones when asked for that project", () => {
    const result = outline({ items, tracks, showArchived: new Set(["pa"]) });
    expect(groupLabels(result, "pa")).toEqual(["design", "attic"]);
    expect(rowIds(result, "pa", 1)).toEqual(["old"]);
    expect(result.projects.find((group) => group.project.id === "pa")!.showArchived).toBe(true);
  });
});

describe("Projects outline: No project", () => {
  it("collects loose tasks and tasks with a project name but no project id, last", () => {
    const result = outline({
      items: [
        task("loose", { egregoreProjectId: "", project: "" }),
        task("named", { egregoreProjectId: "", project: "Gone project" }),
        task("a1"),
      ],
    });
    expect(result.noProject?.items.map((item) => item.id).sort()).toEqual(["loose", "named"]);
    expect(result.projects.flatMap((group) => group.groups.flatMap((g) => g.items.map((item) => item.id)))).toEqual([
      "a1",
    ]);
  });

  it("is absent when there are no loose tasks", () => {
    expect(outline({ items: [task("a1")] }).noProject).toBeNull();
  });

  it("keeps a task whose project id is not in the project list in a group of its own", () => {
    const result = outline({
      items: [task("orphan", { egregoreProjectId: "pz", project: "Zeta" })],
    });
    const zeta = result.projects.find((group) => group.project.id === "pz");
    expect(zeta?.project.name).toBe("Zeta");
    expect(zeta?.listed).toBe(false);
    expect(projectNames(result)).toEqual(["Beta", "Alpha", "Gamma", "Zeta"]);
    expect(result.noProject).toBeNull();
  });
});

describe("Projects outline: counts and progress", () => {
  it("counts open, done and total with cancelled tasks in none of them, and never shows cancelled rows", () => {
    const result = outline({
      items: [
        task("t1", { trackId: "design" }),
        task("t2", { trackId: "design", status: "done" }),
        task("t3", { trackId: "design", status: "cancelled" }),
        task("t4", { status: "cancelled" }),
      ],
      tracks: [track("design")],
    });
    const alpha = result.projects.find((group) => group.project.id === "pa")!;
    expect(alpha.counts).toEqual({ open: 1, done: 1, total: 2 });
    expect(alpha.groups[0].counts).toEqual({ open: 1, done: 1, total: 2 });
    expect(alpha.groups.map((group) => group.track?.id ?? "none")).toEqual(["design"]);
    expect(alpha.groups[0].items.map((item) => item.id)).toEqual(["t1", "t2"]);
  });

  it("treats a project whose only tasks are cancelled as empty", () => {
    const result = outline({ items: [task("t1", { status: "cancelled" })] });
    expect(result.projects.find((group) => group.project.id === "pa")?.empty).toBe("none");
  });
});

describe("Projects outline: filters and search", () => {
  const today = toDateKey(new Date());

  it("applies the board filter as the list view does", () => {
    const result = outline({
      items: [
        task("due", { dueDate: today, trackId: "design" }),
        task("later", { dueDate: "2999-01-01", trackId: "design" }),
        task("loose-due", { egregoreProjectId: "", project: "", dueDate: today }),
      ],
      tracks: [track("design")],
      filter: "today",
    });
    expect(result.filtering).toBe(true);
    expect(rowIds(result, "pa")).toEqual(["due"]);
    expect(result.noProject?.items.map((item) => item.id)).toEqual(["loose-due"]);
  });

  it("applies the search text as the list view does", () => {
    const result = outline({
      items: [task("a1", { title: "Ship the release" }), task("a2", { title: "Water plants" })],
      search: "SHIP",
    });
    expect(result.filtering).toBe(true);
    expect(rowIds(result, "pa")).toEqual(["a1"]);
  });

  it("the No project filter leaves only the loose tasks", () => {
    const result = outline({
      items: [task("a1"), task("loose", { egregoreProjectId: "", project: "Named" })],
      filter: "noproject",
      showEmpty: false,
    });
    expect(result.projects).toEqual([]);
    expect(result.noProject?.items.map((item) => item.id)).toEqual(["loose"]);
  });
});

describe("Projects outline: empty groups", () => {
  const items = [task("a1", { trackId: "design", title: "Ship it" }), task("b1", { egregoreProjectId: "pb", title: "Other" })];
  const tracks = [track("design"), track("idle", { position: 1 })];

  it("shows empty projects (a note) and empty tracks when show empty is on", () => {
    const result = outline({ items, tracks });
    const gamma = result.projects.find((group) => group.project.id === "pc")!;
    expect(gamma.empty).toBe("none");
    expect(gamma.groups).toEqual([]);
    expect(groupLabels(result, "pa")).toEqual(["design", "idle"]);
  });

  it("hides empty projects and empty tracks when show empty is off", () => {
    const result = outline({ items, tracks, showEmpty: false });
    expect(projectNames(result)).toEqual(["Beta", "Alpha"]);
    expect(groupLabels(result, "pa")).toEqual(["design"]);
  });

  it("hides groups whose tasks are all filtered out, unless show empty is on", () => {
    const hidden = outline({ items, tracks, search: "ship", showEmpty: false });
    expect(projectNames(hidden)).toEqual(["Alpha"]);
    expect(groupLabels(hidden, "pa")).toEqual(["design"]);

    const shown = outline({ items, tracks, search: "ship", showEmpty: true });
    expect(projectNames(shown)).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(shown.projects.find((group) => group.project.id === "pb")?.empty).toBe("filtered");
    expect(shown.projects.find((group) => group.project.id === "pc")?.empty).toBe("none");
  });
});

describe("Projects outline: identity", () => {
  it("passes task objects through unchanged so memoised rows keep their identity", () => {
    const item = task("a1");
    const result = outline({ items: [item] });
    expect(result.projects.find((group) => group.project.id === "pa")?.groups[0].items[0]).toBe(item);
  });
});
