// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/ui/workbench/frame/SurfaceFrame", () => ({
  SurfaceFrame: ({ quietRow, children }: { quietRow?: boolean; children?: ReactNode }) => (
    <section data-testid="frame" data-quiet={String(quietRow)}>{children}</section>
  ),
}));

import { TileFrame } from "./TileFrame";

afterEach(() => { cleanup(); delete document.documentElement.dataset.lensTheme; });

const page = {
  surface: { id: "page", kind: "extension", title: "Projects Center" },
  placement: "main", seat: "tile", dropLeafId: "main", children: "the page",
} as unknown as ComponentProps<typeof TileFrame>;

it("keeps a page open when the theme arrives after it, and drops its bar then", async () => {
  render(<TileFrame {...page} />);
  expect(screen.getByTestId("frame").dataset.quiet).toBe("false");
  await act(async () => { document.documentElement.dataset.lensTheme = "obsidian-deco"; await Promise.resolve(); });
  expect(screen.getByTestId("frame").dataset.quiet).toBe("true");
  expect(screen.getByText("the page")).toBeTruthy();
});
