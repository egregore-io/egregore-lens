// @vitest-environment jsdom
import { render, screen, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectsHomeItemSurface, ProjectsHomeItemPortal } from "./ProjectsHomeItem";
import type { ExtensionSurfaceRenderProps } from "@/ports";

vi.mock("@/ui/extensions/host", () => ({ useNavigation: () => ({ to: vi.fn() }) }));
afterEach(cleanup);

it("mounts a live item's existing controls only in the requesting home's inspector", () => {
  const props = { contract: { params: { homePaneId: "a", itemKey: "ticket:7" } }, pane: { id: "side" } } as unknown as ExtensionSurfaceRenderProps;
  render(<><ProjectsHomeItemSurface {...props} />
    <ProjectsHomeItemPortal homePaneId="b" renderItem={() => <span>Wrong home</span>} />
    <ProjectsHomeItemPortal homePaneId="a" renderItem={key => <button>Act on {key}</button>} />
  </>);
  expect(screen.getByRole("button", { name: "Act on ticket:7" })).toBeTruthy();
  expect(screen.queryByText("Wrong home")).toBeNull();
});
