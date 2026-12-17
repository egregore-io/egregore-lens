// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectThemes } from "./ProjectThemes";
import { DEFAULT_APPEARANCE } from "./projectAppearance";
import type { Project } from "@/runtime/types/projects";

const { read, update, template } = vi.hoisted(() => ({ read: vi.fn(), update: vi.fn(), template: vi.fn() }));
vi.mock("@/ui/extensions/host", () => ({
  currentActionItemsVisit: () => "visit", getProject: read, updateProject: update, writeProjectDoc: template,
}));
const project = { id: "first", name: "First", updated_at: 5, metadata: { other: true } } as unknown as Project;
const change = vi.fn(), saved = vi.fn();
function host() {
  return render(<ProjectThemes project={project} active="control" preview={DEFAULT_APPEARANCE}
    change={change} onSaved={saved} navigate={vi.fn()} close={vi.fn()} />);
}
const button = (name: string) => screen.getByRole("button", { name });
afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  read.mockResolvedValue({ project });
  update.mockResolvedValue(project);
});
it("drops a pending save if the visit ends before the refresh returns", async () => {
  let resolve!: (data: { project: Project }) => void;
  read.mockImplementation(() => new Promise(r => { resolve = r; }));
  const view = host();
  fireEvent.click(button("Create theme"));
  fireEvent.click(button("Apply"));
  view.unmount();
  await act(async () => resolve({ project }));
  expect(update).not.toHaveBeenCalled();
});
it("refuses stale settings and never patches a replacement project", async () => {
  read.mockResolvedValue({ project: { ...project, updated_at: 9 } });
  host();
  fireEvent.click(button("Create theme"));
  fireEvent.click(button("Apply"));
  expect(await screen.findByText(/project changed/)).toBeTruthy();
  expect(update).not.toHaveBeenCalled();
});
it("preserves unrelated fields and serializes double clicks", async () => {
  host();
  fireEvent.click(button("Create theme"));
  const apply = button("Apply");
  fireEvent.click(apply);
  fireEvent.click(apply);
  await waitFor(() => expect(saved).toHaveBeenCalledWith(project));
  expect(update).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledWith("first", expect.objectContaining({ expected_metadata: project.metadata, metadata: { other: true, appearance: DEFAULT_APPEARANCE } }));
});
it("previews a bundle without activating its templates and stages only on request", async () => {
  host();
  fireEvent.click(button("Create theme"));
  const draft = { slug: "weekly", content: "# {{title}}" };
  const bundle = JSON.stringify({ version: 1, name: "Team", appearance: DEFAULT_APPEARANCE, templates: [draft] });
  fireEvent.click(screen.getByText("Create, share or review a theme"));
  fireEvent.change(screen.getByLabelText("Theme JSON"), { target: { value: bundle } });
  fireEvent.click(button("Preview edits"));
  expect(change).toHaveBeenCalledWith(DEFAULT_APPEARANCE);
  expect(update).not.toHaveBeenCalled();
  expect(template).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Template · weekly"));
  fireEvent.click(button("Stage for separate review"));
  await waitFor(() => expect(template).toHaveBeenCalledWith("first", "templates", "weekly", draft.content, { create_only: true }));
  expect(update).not.toHaveBeenCalled();
});

it.each([
  ["board", "Compact", "compact"],
  ["jobs", "Cards", "cards"],
  ["threads", "Focus", "focus"],
] as const)("previews and applies the %s layout only for this project", async (active, label, layout) => {
  const navigate = vi.fn();
  const snapshot = { ...DEFAULT_APPEARANCE, nerve: { ...DEFAULT_APPEARANCE.nerve, accent: "Gold" as const } };
  const record = { ...project, metadata: { ...project.metadata, appearance: snapshot } };
  read.mockResolvedValue({ project: record });
  render(<ProjectThemes project={record} active={active} preview={snapshot}
    change={change} navigate={navigate} onSaved={saved} close={vi.fn()} />);
  expect(screen.getAllByRole("article")).toHaveLength(3);
  expect(screen.getByText("Lens default")).toBeTruthy();
  fireEvent.click(button("Preview " + label));
  const choice = { ...snapshot, [active]: { ...snapshot[active], layout } };
  expect(change).toHaveBeenCalledWith(choice);
  expect(navigate).toHaveBeenCalledWith(active);
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(button("Back to themes"));
  expect(change).toHaveBeenLastCalledWith(snapshot);
  fireEvent.click(button("Apply " + label));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(update).toHaveBeenCalledWith("first", expect.objectContaining({
    metadata: { ...record.metadata, appearance: choice }, expected_metadata: record.metadata,
  }));
});

it("restores only Jobs to Lens default while retaining Board, Threads and the project cover", async () => {
  const appearance = {
    ...DEFAULT_APPEARANCE,
    board: { layout: "compact", accent: "Green", finish: "Outline" },
    jobs: { layout: "cards", accent: "Coral", finish: "Outline" },
    threads: { layout: "compact", accent: "Blue", finish: "Glass" },
  } as const;
  const record = { ...project, metadata: { cover: "Sail", appearance } };
  read.mockResolvedValue({ project: record });
  render(<ProjectThemes project={record} active="jobs" preview={appearance}
    change={change} navigate={vi.fn()} onSaved={saved} close={vi.fn()} />);
  fireEvent.click(button("Use Lens default"));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  expect(update.mock.calls[0][1].metadata).toEqual({
    cover: "Sail", appearance: { ...appearance, jobs: DEFAULT_APPEARANCE.jobs },
  });
});

it("opens Action Board and Jobs independently in the project tab order", () => {
  const navigate = vi.fn();
  render(<ProjectThemes project={project} active="control" preview={DEFAULT_APPEARANCE}
    change={change} navigate={navigate} onSaved={saved} close={vi.fn()} />);
  const tabs = within(screen.getByRole("group", { name: "Theme tabs" })).getAllByRole("button").filter(el => el.hasAttribute("aria-pressed"));
  expect(tabs.map(el => el.textContent)).toEqual(["Control Center", "Nerve Center", "Action Board", "Jobs", "Threads"]);
  fireEvent.click(button("Action Board"));
  fireEvent.click(button("Jobs"));
  expect(navigate.mock.calls).toEqual([["board"], ["jobs"]]);
});
