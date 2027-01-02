// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { X } from "lucide-react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { LayoutPort } from "@/ports";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { SurfaceTabStripMenu } from "../SurfaceTabMenu";

vi.mock("../surfaceFrameLayout", async (original) => ({
  ...await original<typeof import("../surfaceFrameLayout")>(),
  placementOfTiledSurface: () => "rail",
  surfaceFramePolicyFor: () => ({ placement: "rail" }),
}));
vi.mock("../surfaceFrameActions", async (original) => ({
  ...await original<typeof import("../surfaceFrameActions")>(),
  surfaceFrameMenuActions: () => [{ id: "close", key: "close", label: "Close", icon: X, enabled: true, inRow: false, group: 3, run: () => {} }],
}));

const surface = (id: string) => ({ id, kind: "files", title: id }) as unknown as SurfaceInstance;
const port = {} as LayoutPort;

function Strip({ ids }: { ids: string[] }) {
  const strip = useRef<HTMLDivElement>(null);
  return (
    <SurfaceTabStripMenu surfaces={ids.map(surface)} port={port} stripRef={strip}>
      <div ref={strip}>{ids.map(id => <button key={id} role="tab" data-pane-tab-id={id}>{id}</button>)}</div>
    </SurfaceTabStripMenu>
  );
}

beforeEach(() => vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("does not show the menu again when a tab that left with its menu open comes back", async () => {
  const view = render(<Strip ids={["files", "browser"]} />);
  fireEvent.contextMenu(screen.getByRole("tab", { name: "files" }));
  await screen.findByRole("menu");
  await act(async () => view.rerender(<Strip ids={["browser"]} />));
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.body.style.pointerEvents).toBe("");
  await act(async () => view.rerender(<Strip ids={["files", "browser"]} />));
  expect(screen.queryByRole("menu")).toBeNull();
  // And the next right click opens it as ever.
  fireEvent.contextMenu(screen.getByRole("tab", { name: "browser" }));
  expect(await screen.findByRole("menu")).toBeTruthy();
});

it("opens the menu of a tab that a theme draws outside the strip", async () => {
  render(<Strip ids={["files", "browser"]} />);
  const tab = screen.getByRole("tab", { name: "browser" });
  tab.parentElement!.getBoundingClientRect = () => new DOMRect(0, 40, 300, 30);
  tab.getBoundingClientRect = () => new DOMRect(40, 0, 200, 20);
  Object.assign(document, { elementFromPoint: () => tab });
  fireEvent.contextMenu(tab, { clientX: 54, clientY: 10 });
  delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  expect(await screen.findByRole("menu")).toBeTruthy();
});
