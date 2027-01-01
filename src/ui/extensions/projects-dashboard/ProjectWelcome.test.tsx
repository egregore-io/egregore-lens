// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ProjectWelcome } from "./ProjectWelcome";

const test = vi.hoisted(() => {
  const discover = vi.fn();
  const nexus = { id: "lens.nexus", name: "Nexus", description: "Talk to agents", surfaces: [{ id: "nexus", preferredSlot: "main" }] };
  return {
    discover, nexus, to: vi.fn(), open: vi.fn(), openProject: vi.fn(),
    runtime: { info: { kind: "electron-python" }, projects: { discover } },
  };
});

vi.mock("@/runtime", () => ({ useLensRuntime: () => test.runtime }));
vi.mock("@/ui/extensions/host", () => ({
  useNavigationOptional: () => ({ to: test.to }), useNavigationOnPress: () => ({ to: test.to }),
  registeredExtensionsRevision: () => 1,
  subscribeRegisteredExtensions: () => () => {},
  registeredExtensionIsDisabled: () => false,
  listRegisteredExtensions: () => [test.nexus],
  listRegisteredProjectIntegrations: () => [{ extension: test.nexus, integration: { id: "nexus" } }],
  openOverlay: test.open,
}));

beforeEach(() => {
  window.localStorage.clear();
  vi.resetAllMocks();
  test.runtime.info.kind = "electron-python";
  test.discover.mockResolvedValue({ folders: ["/work/North"], harnesses: ["codex"] });
});
afterEach(cleanup);

function mount(existing = false) {
  return render(<ProjectWelcome projects={existing ? [{ id: "p", name: "North" }] : []} onOpenProject={test.openProject} />);
}
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

it("Hop on keeps the workspace usable, discovers once, and never links automatically", async () => {
  const first = mount();
  expect(test.discover).not.toHaveBeenCalled();
  click("Hop on");
  await waitFor(() => expect(test.discover).toHaveBeenCalledOnce());
  expect(test.open).not.toHaveBeenCalled();
  expect(screen.queryByText("Set it up")).toBeNull();
  first.unmount();
  mount();
  expect(screen.queryByText("Hop on")).toBeNull();
  click("Link your work");
  await screen.findByRole("button", { name: "/work/North" });
  expect(test.open).not.toHaveBeenCalled();
  click("/work/North");
  expect(test.open).toHaveBeenCalledWith({ kind: "create-project", suggestedFolder: "/work/North" });
});

it("offers manual setup, launcher and installed plugin destinations with a clear exit", async () => {
  mount();
  click("Set it up");
  await screen.findByRole("button", { name: "codex" });
  click("codex");
  expect(test.to).toHaveBeenCalledWith(expect.objectContaining({ extensionId: "lens.nexus", extensionSurfaceId: "nexus", params: { view: "harness-status", harness: "codex" } }));
  click("Nexus");
  expect(test.to).toHaveBeenCalledWith(expect.objectContaining({ extensionId: "lens.nexus", extensionSurfaceId: "nexus", params: {} }));
  click("Create project");
  expect(test.open).toHaveBeenCalledWith({ kind: "create-project" });
  click("Done");
  expect(screen.queryByText("Set it up")).toBeNull();
});

it("keeps the guide and real project settings usable even when discovery fails", async () => {
  test.discover.mockRejectedValue(new Error("No desktop"));
  mount(true);
  expect(screen.queryByText("Hop on")).toBeNull();
  click("What can Lens do?");
  await screen.findByText(/suggestions are unavailable/i);
  click("Open North");
  expect(test.openProject).toHaveBeenCalledWith("p");
  click("North settings");
  expect(test.to).toHaveBeenCalledWith(expect.objectContaining({ params: { projectId: "p" }, subView: { tab: "roles" } }));
});

it("never asks the desktop to discover folders from a phone", () => {
  test.runtime.info.kind = "remote";
  mount();
  click("Set it up");
  expect(test.discover).not.toHaveBeenCalled();
  click("Done");
  expect(screen.queryByText("What can Lens do?")).toBeNull();
  expect(screen.getByRole("button", { name: "Link your work" })).toBeTruthy();
});

it("keeps the first project action available after Hop on without fabricating projects", () => {
  mount();
  expect(screen.getByRole("heading", { name: "Create your first project" })).toBeTruthy();
  click("Hop on");
  expect(screen.getByRole("heading", { name: "Set up your library" })).toBeTruthy();
  click("New project");
  expect(test.open).toHaveBeenCalledWith({ kind: "create-project" });
});
