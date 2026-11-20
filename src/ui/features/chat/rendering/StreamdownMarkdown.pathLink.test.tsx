// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import StreamdownMarkdown from "./StreamdownMarkdown";
import { parseLocalFileLink } from "./MarkdownPathLink";

vi.mock("@/stores/workbench/explorer", () => ({
  requestExplorerFileOpen: vi.fn(),
}));

vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: vi.fn(),
}));

vi.mock("@/runtime/implementations/tauriCommands", () => ({
  openExternalEditor: vi.fn(async () => ({
    command: ["xdg-open", "/home/developer/Projects/app/src/App.tsx"],
    ok: true,
    target: "/home/developer/Projects/app/src/App.tsx",
  })),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("StreamdownMarkdown local file links", () => {
  it("marks markdown links with Lens link classes for branded styling", () => {
    render(
      <StreamdownMarkdown
        content={
          "See [docs](https://example.com/docs) and [/home/developer/Projects/app/src/App.tsx:90:](/home/developer/Projects/app/src/App.tsx:90:)"
        }
      />,
    );

    const links = screen.getAllByRole("link");
    expect(links[0].className).toContain("lens-markdown-link");
    expect(links[0].className).not.toContain("lens-markdown-link-local");
    expect(links[1].className).toContain("lens-markdown-link");
    expect(links[1].className).toContain("lens-markdown-link-local");
  });

  it("parses full path and file URL targets with line metadata", () => {
    expect(
      parseLocalFileLink({
        href: "/home/developer/Projects/app/src/App.tsx:90:",
        text: "",
      }),
    ).toEqual({
      column: undefined,
      line: 90,
      path: "/home/developer/Projects/app/src/App.tsx",
      raw: "/home/developer/Projects/app/src/App.tsx:90:",
    });

    expect(
      parseLocalFileLink({
        href: "file:///home/developer/Projects/app/src/App.tsx#L12C4",
        text: "",
      }),
    ).toEqual({
      column: 4,
      line: 12,
      path: "/home/developer/Projects/app/src/App.tsx",
      raw: "file:///home/developer/Projects/app/src/App.tsx#L12C4",
    });

    expect(
      parseLocalFileLink({
        href: "https://example.com/src/App.tsx:90",
        text: "https://example.com/src/App.tsx:90",
      }),
    ).toBeNull();
  });

  it("shows the shared hover contract and routes both file actions", async () => {
    const { requestExplorerFileOpen } = await import(
      "@/stores/workbench/explorer"
    );
    const { requestPaneActivation } = await import("@/ui/workbench/routing");
    const { openExternalEditor } = await import(
      "@/runtime/implementations/tauriCommands"
    );

    render(
      <StreamdownMarkdown
        content={
          "See [/home/developer/Projects/app/src/App.tsx:90:](/home/developer/Projects/app/src/App.tsx:90:)"
        }
      />,
    );

    fireEvent.pointerEnter(screen.getByRole("link"), {
      pointerType: "mouse",
    });

    await waitFor(() =>
      expect(document.querySelector(".lens-path-link-hovercard")).toBeTruthy(),
    );

    const hovercard = document.querySelector(".lens-path-link-hovercard");
    expect(hovercard?.textContent).toContain(
      "/home/developer/Projects/app/src/App.tsx",
    );
    expect(hovercard?.textContent).toContain("line 90");

    fireEvent.click(screen.getByRole("button", { name: "Open in app" }));
    expect(requestPaneActivation).toHaveBeenCalledWith("files", { reveal: true });
    expect(requestExplorerFileOpen).toHaveBeenCalledWith(
      "/home/developer/Projects/app/src/App.tsx",
    );

    fireEvent.click(screen.getByRole("button", { name: "Open external" }));
    expect(openExternalEditor).toHaveBeenCalledWith(
      "/home/developer/Projects/app/src/App.tsx",
    );
  });

  it("formats bare absolute local paths into links that use the existing hover affordance", async () => {
    const { requestExplorerFileOpen } = await import(
      "@/stores/workbench/explorer"
    );
    const { requestPaneActivation } = await import("@/ui/workbench/routing");
    const path =
      "/home/developer/.config/superpowers/worktrees/egregore-nexus/dexter-durable-codex-resume-intent";

    render(<StreamdownMarkdown content={`Open ${path}`} />);

    const link = await screen.findByRole("link", { name: path });
    expect(link.className).toContain("lens-markdown-link-local");

    fireEvent.click(link);
    expect(requestPaneActivation).toHaveBeenCalledWith("files", { reveal: true });
    expect(requestExplorerFileOpen).toHaveBeenCalledWith(path);
  });

  it("does not rewrite local paths inside code spans", () => {
    const path =
      "/home/developer/.config/superpowers/worktrees/egregore-nexus/dexter-durable-codex-resume-intent";

    render(<StreamdownMarkdown content={`Keep \`${path}\` literal`} />);

    expect(screen.queryByRole("link", { name: path })).toBeNull();
    expect(screen.getByText(path)).toBeTruthy();
  });

  it("does not auto-link app-route shaped slash paths as files", () => {
    render(<StreamdownMarkdown content={"Route /admin/requests stays text"} />);

    expect(screen.queryByRole("link", { name: "/admin/requests" })).toBeNull();
    expect(screen.getByText(/\/admin\/requests/)).toBeTruthy();
  });
});
