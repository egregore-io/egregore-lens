// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Project } from "@/runtime/types/projects";
import { DEFAULT_APPEARANCE } from "./projectAppearance";
import { ProjectThemes } from "./ProjectThemes";

const port = vi.hoisted(() => ({ getProject: vi.fn(), updateProject: vi.fn() }));
vi.mock("@/ui/extensions/host", () => ({ ...port, currentActionItemsVisit: () => 1 }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const project = { id: "p", updated_at: 1, name: "First", metadata: { cover: "Relay" } } as unknown as Project;

function Gallery() {
  const [preview, change] = useState(DEFAULT_APPEARANCE);
  return <ProjectThemes project={project} preview={preview} change={change} active="control"
    navigate={vi.fn()} onSaved={vi.fn()} close={vi.fn()} />;
}

it("never accepts the previous proposal after its JSON becomes invalid", () => {
  render(<Gallery />);
  fireEvent.click(screen.getByText("Import"));
  const field = screen.getByLabelText("Theme JSON");
  fireEvent.change(field, { target: { value: JSON.stringify({ name: "Test", version: 1, appearance: DEFAULT_APPEARANCE }) } });
  fireEvent.click(screen.getByText("Preview edits"));
  expect(screen.getByText("Accept appearance")).toBeTruthy();
  fireEvent.change(field, { target: { value: "{}" } });
  fireEvent.click(screen.getByText("Preview edits"));
  expect((screen.getByText("Accept appearance").closest("button") as HTMLButtonElement).disabled).toBe(true);
  expect(port.updateProject).not.toHaveBeenCalled();
});

it("refuses a project switch during preview and preserves the draft", async () => {
  port.getProject.mockResolvedValue({ project: { ...project, id: "other" } });
  render(<Gallery />);
  fireEvent.click(screen.getByText("Create theme"));
  fireEvent.click(screen.getByText("Team"));
  fireEvent.click(screen.getByText("Apply"));
  await screen.findByText(/This project changed/);
  expect(port.updateProject).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Team" }).getAttribute("aria-pressed")).toBe("true");
});

it("saves the chosen widget order without changing the library or cover", async () => {
  port.getProject.mockResolvedValue({ project });
  port.updateProject.mockResolvedValue(project);
  render(<Gallery />);
  fireEvent.click(screen.getByText("Create theme"));
  fireEvent.click(screen.getByText("Widget order and width"));
  fireEvent.click(screen.getByLabelText("Move Needs you up"));
  fireEvent.click(screen.getByLabelText("Half width for Needs you"));
  fireEvent.click(screen.getByText("Apply"));
  await waitFor(() => expect(port.updateProject).toHaveBeenCalledOnce());
  const { metadata } = port.updateProject.mock.calls[0][1];
  expect(metadata.cover).toBe("Relay");
  expect(metadata.appearance.nerve).toEqual(DEFAULT_APPEARANCE.nerve);
  expect(metadata.appearance.control.widgets[0]).toEqual({ id: "needs", size: "half" });
});

it("offers each layout in both centers and restores the saved layout on leaving preview", () => {
  for (const active of ["control", "nerve"] as const) {
    const change = vi.fn();
    const view = render(<ProjectThemes project={project} active={active} change={change}
      preview={DEFAULT_APPEARANCE} navigate={vi.fn()} onSaved={vi.fn()} close={vi.fn()} />);
    const cards = screen.getAllByRole("article");
    expect(cards).toHaveLength(11);
    expect(cards[0].textContent).toContain("Obsidian Starlight");
    for (const card of cards) expect(card.querySelector("img")?.getAttribute("src")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Preview Gallery" }));
    expect(change).toHaveBeenCalledWith({ ...DEFAULT_APPEARANCE,
      [active]: { ...DEFAULT_APPEARANCE[active], layout: "gallery" } });
    fireEvent.click(screen.getByRole("button", { name: "Back to themes" }));
    expect(change).toHaveBeenLastCalledWith(DEFAULT_APPEARANCE);
    expect(port.updateProject).not.toHaveBeenCalled();
    view.unmount();
  }
});

it("applies a cross-center layout directly without changing the other center", async () => {
  port.getProject.mockResolvedValue({ project });
  port.updateProject.mockResolvedValue(project);
  render(<Gallery />);
  fireEvent.click(screen.getByRole("button", { name: "Apply Spotlight" }));
  await waitFor(() => expect(port.updateProject).toHaveBeenCalledOnce());
  expect(port.updateProject.mock.calls[0][1].metadata.appearance).toEqual({
    ...DEFAULT_APPEARANCE, control: { ...DEFAULT_APPEARANCE.control, layout: "spotlight" },
  });
});

it("previews project defaults and resets just the tab accent to inherit", async () => {
  port.getProject.mockResolvedValue({ project });
  port.updateProject.mockResolvedValue(project);
  render(<Gallery />);
  fireEvent.click(screen.getByText("Create theme"));
  fireEvent.click(screen.getByText(/^Project defaults ·/));
  const choose = (group: string, name: string) =>
    fireEvent.click(within(screen.getByRole("group", { name: group })).getByRole("button", { name }));
  choose("Project accent", "Gold");
  choose("Project card style", "Glass");
  choose("Accent", "Coral");
  choose("Card style", "Outline");
  choose("Accent", "Inherit Gold");
  expect(port.updateProject).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Apply"));
  await waitFor(() => expect(port.updateProject).toHaveBeenCalledOnce());
  expect(port.updateProject.mock.calls[0][1].metadata.appearance).toEqual({
    ...DEFAULT_APPEARANCE, defaults: { accent: "Gold", finish: "Glass" },
    control: { ...DEFAULT_APPEARANCE.control, finish: "Outline" },
  });
});

it("previews Deco locally and keeps explicit tab designs when saving a project default", async () => {
  const appearance = { ...DEFAULT_APPEARANCE, jobs: { ...DEFAULT_APPEARANCE.jobs, design: "starlight" } } as const;
  const record = { ...project, metadata: { ...project.metadata, appearance } };
  port.getProject.mockResolvedValue({ project: record });
  port.updateProject.mockResolvedValue(record);
  const change = vi.fn();
  render(<ProjectThemes project={record} active="control" change={change}
    preview={appearance} navigate={vi.fn()} onSaved={vi.fn()} close={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Preview Obsidian Deco on Control Center" }));
  expect(change).toHaveBeenLastCalledWith({ ...appearance, control: { ...appearance.control, design: "deco" } });
  fireEvent.click(screen.getByRole("button", { name: "Back to themes" }));
  expect(change).toHaveBeenLastCalledWith(appearance);
  expect(port.updateProject).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Obsidian Deco" }));
  await waitFor(() => expect(port.updateProject).toHaveBeenCalledOnce());
  expect(port.updateProject.mock.calls[0][1].metadata.appearance).toEqual({ ...appearance, defaults: { design: "deco" } });
});
