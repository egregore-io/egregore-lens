// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CreateProjectModal } from "./CreateProjectModal";
import { pickFolderPath } from "./projectRailFolders";

const port = vi.hoisted(() => ({
  listProjects: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  linkProjectFolder: vi.fn(),
}));
vi.mock("@/stores/session/sessionArchive", () => ({ useSessionArchivePort: () => port }));
vi.mock("@/stores/workbench/windows", () => ({ useWindowPort: () => ({}) }));

beforeEach(() => {
  vi.resetAllMocks();
  port.listProjects.mockResolvedValue([]);
  port.createProject.mockResolvedValue({ id: "north", name: "North Star" });
  port.updateProject.mockResolvedValue({ id: "north", name: "North Star" });
  port.linkProjectFolder.mockResolvedValue({ already_linked: false });
});
afterEach(cleanup);

function create(suggestedFolder?: string) {
  const close = vi.fn();
  render(<CreateProjectModal overlayRef={{ kind: "create-project", suggestedFolder }} close={close} />);
  fireEvent.change(screen.getByPlaceholderText("Egregore Lens"), { target: { value: "  North  Star " } });
  return close;
}
const submit = () => fireEvent.click(screen.getByRole("button", { name: "Create" }));

describe("project creation", () => {
  it("stores purpose and art, links explicit folder choices once, never launches", async () => {
    const close = create("/work/app");
    expect(screen.getByDisplayValue("/work/app")).toBeTruthy();
    expect(port.linkProjectFolder).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Purpose"), { target: { value: "  Keep us on course. " } });
    fireEvent.click(screen.getByRole("button", { name: "Relay" }));
    fireEvent.change(screen.getByPlaceholderText(/Or paste paths/), { target: { value: "/work/app\n/work/api" } });
    submit();
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(port.createProject).toHaveBeenCalledWith("North Star", expect.objectContaining({ purpose: "Keep us on course.", cover: "Relay" }));
    expect(port.linkProjectFolder.mock.calls).toEqual([["north", "/work/app"], ["north", "/work/api"]]);
  });
  it("does not create twice on a repeated submission", async () => {
    const close = create();
    const form = screen.getByPlaceholderText("Egregore Lens").closest("form")!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(port.createProject).toHaveBeenCalledOnce();
    expect(port.linkProjectFolder).not.toHaveBeenCalled();
  });
  it("can cancel a suggested folder without writing anything", () => {
    const close = create("/work/app");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(close).toHaveBeenCalledOnce();
    expect(port.createProject).not.toHaveBeenCalled();
    expect(port.linkProjectFolder).not.toHaveBeenCalled();
  });
  it("settles cancellation of the fallback folder picker and releases its event handlers", async () => {
    const input = document.createElement("input");
    input.type = "file";
    input.click = () => input.dispatchEvent(new Event("cancel"));
    await expect(pickFolderPath(async () => undefined, input)).resolves.toBeNull();
    expect(input.oncancel).toBeNull();
    expect(input.onchange).toBeNull();
  });
  it("keeps a partial project and retries only missing links", async () => {
    const close = create();
    port.linkProjectFolder.mockResolvedValueOnce({ already_linked: false }).mockRejectedValueOnce(new Error("Folder not found"));
    fireEvent.change(screen.getByPlaceholderText(/Or paste paths/), { target: { value: "/work/app\n/bad" } });
    submit();
    expect((await screen.findByRole("alert")).textContent).toContain("Folder not found");
    expect(close).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText(/Or paste paths/), { target: { value: "/work/app\n/corrected" } });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(port.createProject).toHaveBeenCalledOnce();
    expect(port.updateProject).not.toHaveBeenCalled();
    expect(port.linkProjectFolder.mock.calls).toEqual([["north", "/work/app"], ["north", "/bad"], ["north", "/corrected"]]);
  });
  it("rejects a duplicate and keeps typed values on unavailable inventory", async () => {
    create();
    port.listProjects.mockResolvedValueOnce([{ name: "north star" }]).mockRejectedValueOnce(new Error("Offline"));
    submit();
    expect((await screen.findByRole("alert")).textContent).toContain("already exists");
    submit();
    await screen.findByText(/Offline/);
    expect((screen.getByPlaceholderText("Egregore Lens") as HTMLInputElement).value).toBe("  North  Star ");
    expect(port.createProject).not.toHaveBeenCalled();
  });
});
