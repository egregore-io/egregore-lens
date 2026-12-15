// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useState } from "react";
import type { LayoutPort } from "@/ports";
import {
  CompanionContent,
  MainRailOwner,
  RailCompanions,
} from "@/ui/workbench/RailCompanion";
import { WorkspaceRail } from "./WorkspaceRail";

vi.mock("@/plugin/workspaceTicketsDoor", () => ({
  WorkspaceTicketsSlot: () => null,
}));
vi.mock("@/stores/extensions", () => ({
  getExtensionSurface: (_: string, id: string) => ({
    surface: { railBehavior: id },
  }),
}));
const focusSurface = vi.fn();
function Fixture({
  current,
  focused = current,
  drawer,
}: {
  current: string;
  focused?: string;
  drawer?: { close(): void; settings(): void; search(): void };
}) {
  const [manual, select] = useState("workspace");
  const layout = {
    focusSurface,
    state: {
      activeSurfaceId: focused,
      surfaces: {
        a: {
          extensionId: "test",
          extensionSurfaceId: "available",
          title: "First",
        },
        b: {
          extensionId: "test",
          extensionSurfaceId: "follow",
          title: "Second",
        },
        c: { title: "Third" },
        d: { title: "Fourth" },
        e: { title: "Fifth" },
        doc: { kind: "files", title: "File" },
      },
      regions: {
        main: {
          tree: {
            type: "leaf",
            surfaceId: "a",
            tabSurfaceIds: drawer ? ["a", "b", "c", "d", "e"] : ["a", "b"],
          },
          activeSurfaceId: current,
        },
      },
    },
  } as unknown as LayoutPort;
  return (
    <RailCompanions>
      <WorkspaceRail
        layout={layout}
        desktopHead={<strong>Lens</strong>}
        drawer={drawer}
        plugins={
          new Map([
            ["test", { label: "Test", content: "Test tools" }],
            ["other", { label: "Other", content: "Other tools" }],
          ])
        }
        manual={manual}
        select={select}
        board={false}
        finish={() => {}}
        launcher={null}
        footer={null}
      />
      <MainRailOwner.Provider value="doc">
        <CompanionContent kind="files">
          <button>File tree</button>
        </CompanionContent>
      </MainRailOwner.Provider>
    </RailCompanions>
  );
}
afterEach(() => {
  cleanup();
  localStorage.clear();
});
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }));
it("uses Main only and returns to the manual selection when leaving a companion", () => {
  const view = render(<Fixture current="a" focused="doc" />);
  click("Second");
  expect(focusSurface).toHaveBeenCalledWith("b");
  click("Other");
  view.rerender(<Fixture current="b" />);
  expect(screen.getByText("Test tools")).toBeTruthy();
  view.rerender(<Fixture current="doc" />);
  expect(screen.getByText("File tree")).toBeTruthy();
  click("Files");
  view.rerender(<Fixture current="a" />);
  expect(screen.getByText("Other tools")).toBeTruthy();
  expect(screen.queryByText("File tree")).toBeNull();
});
it("keeps manual overrides across side focus and saves per-surface follow preferences", () => {
  const view = render(<Fixture current="b" />);
  click("Other");
  view.rerender(<Fixture current="b" focused="a" />);
  expect(screen.getByText("Other tools")).toBeTruthy();
  click("More tabs");
  click("Automatically follow Test");
  view.unmount();
  render(<Fixture current="b" />);
  expect(screen.getByText("Open tabs")).toBeTruthy();
});
it("combines the phone header and keeps the active tab in the compact list", () => {
  const drawer = { close: vi.fn(), search: vi.fn(), settings: vi.fn() };
  const view = render(<Fixture current="e" drawer={drawer} />);
  expect(screen.queryByText("Lens")).toBeNull();
  expect(screen.queryByText("More")).toBeNull();
  expect(screen.getByText("Workspace")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Fifth" }).getAttribute("aria-current"),
  ).toBe("page");
  expect(screen.queryByText("Third")).toBeNull();
  click("Show all 5 tabs");
  click("Third");
  expect(focusSurface).toHaveBeenCalledWith("c");
  click("Show fewer tabs");
  view.rerender(<Fixture current="d" drawer={drawer} />);
  expect(screen.queryByText("Fifth")).toBeNull();
  expect(screen.getByText("Fourth")).toBeTruthy();
  click("Search");
  click("More tabs");
  click("Settings");
  click("Close More drawer");
  for (const action of Object.values(drawer))
    expect(action).toHaveBeenCalledOnce();
});
