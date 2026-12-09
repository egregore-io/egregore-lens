// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installLensRuntime, LensRuntimeProvider } from "@/runtime";
import { MarkdownPathLink } from "./MarkdownPathLink";

const { requestPaneActivationMock, requestBrowserUrlOpenMock, toastMock } = vi.hoisted(
  () => ({
    requestPaneActivationMock: vi.fn(),
    requestBrowserUrlOpenMock: vi.fn(),
    toastMock: vi.fn(),
  }),
);

vi.mock("@/ui/workbench/routing", () => ({
  requestPaneActivation: requestPaneActivationMock,
}));

vi.mock("@/stores/workbench/browser", () => ({
  requestBrowserUrlOpen: requestBrowserUrlOpenMock,
}));

vi.mock("@/stores/toasts", () => ({
  toast: toastMock,
}));

vi.mock("@/runtime/implementations/tauriCommands", () => ({
  openExternalEditor: vi.fn(),
}));

describe("MarkdownPathLink web links (popover Open in Browser uses system default browser)", () => {
  beforeEach(() => {
    requestPaneActivationMock.mockReset();
    requestBrowserUrlOpenMock.mockReset();
    toastMock.mockReset();
  });
  afterEach(() => {
    cleanup();
    installLensRuntime(null as unknown as Parameters<typeof installLensRuntime>[0]);
    vi.unstubAllGlobals();
  });

  it("default click opens the URL in the in-app browser, not the OS browser", () => {
    render(
      <MarkdownPathLink href="https://example.com/docs">
        docs link
      </MarkdownPathLink>,
    );
    fireEvent.click(screen.getByText("docs link"));
    expect(requestPaneActivationMock).toHaveBeenCalledWith("browser", { reveal: true });
    expect(requestBrowserUrlOpenMock).toHaveBeenCalledWith(
      "https://example.com/docs",
    );
  });

  it("non-http(s) links stay plain anchors", () => {
    const { container } = render(
      <MarkdownPathLink href="mailto:owner@example.com">mail</MarkdownPathLink>,
    );
    fireEvent.click(screen.getByText("mail"));
    expect(requestBrowserUrlOpenMock).not.toHaveBeenCalled();
    expect(container.querySelector("a")).toBeTruthy();
  });

  it("popover Open in Browser routes through runtime openDefaultApplication (system browser), not the in-app Browser pane", async () => {
    const openDefaultApplication = vi.fn(async () => ({
      ok: true,
      target: "https://example.com/docs",
      command: ["shell.openExternal", "https://example.com/docs"],
    }));
    const runtime = { workspace: { openDefaultApplication } } as unknown as Parameters<typeof LensRuntimeProvider>[0]["runtime"];
    render(
      <LensRuntimeProvider runtime={runtime}>
        <MarkdownPathLink href="https://example.com/docs">docs</MarkdownPathLink>
      </LensRuntimeProvider>,
    );
    fireEvent.pointerEnter(screen.getByRole("link"), { pointerType: "mouse" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Open in Browser" })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Open in Browser" }));

    expect(openDefaultApplication).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
    expect(requestPaneActivationMock).not.toHaveBeenCalled();
    expect(requestBrowserUrlOpenMock).not.toHaveBeenCalled();
  });

  it("popover Open in Browser falls back to window.lensElectron.openExternal when rendered without a runtime provider and surfaces errors", async () => {
    const openExternal = vi.fn(async () => {
      throw new Error("no default browser");
    });
    vi.stubGlobal("lensElectron", { openExternal });
    render(<MarkdownPathLink href="https://example.com/docs">docs</MarkdownPathLink>);
    fireEvent.pointerEnter(screen.getByRole("link"), { pointerType: "mouse" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Open in Browser" })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Open in Browser" }));

    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ kind: "error", message: "no default browser" }));
    expect(requestPaneActivationMock).not.toHaveBeenCalled();
  });

  it("popover Open in rail still activates the in-app Browser in the right rail", async () => {
    render(<MarkdownPathLink href="https://example.com/docs">docs</MarkdownPathLink>);
    fireEvent.pointerEnter(screen.getByRole("link"), { pointerType: "mouse" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Open in rail" })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "Open in rail" }));

    expect(requestPaneActivationMock).toHaveBeenCalledWith("browser", { reveal: true, slot: "right" });
    expect(requestBrowserUrlOpenMock).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
  });

  it("opens web links in the system browser when webLinkTarget='external' and prevents default on click/middle-click", () => {
    const openDefaultApplication = vi.fn(async () => ({
      ok: true,
      target: "https://example.com/docs",
      command: ["shell.openExternal", "https://example.com/docs"],
    }));
    const runtime = { workspace: { openDefaultApplication } } as unknown as Parameters<typeof LensRuntimeProvider>[0]["runtime"];
    render(
      <LensRuntimeProvider runtime={runtime}>
        <MarkdownPathLink href="https://example.com/docs" webLinkTarget="external">
          docs link
        </MarkdownPathLink>
      </LensRuntimeProvider>,
    );
    const link = screen.getByRole("link", { name: "docs link" });
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(openDefaultApplication).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
    expect(requestPaneActivationMock).not.toHaveBeenCalled();
    expect(requestBrowserUrlOpenMock).not.toHaveBeenCalled();

    const auxEvent = new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 });
    link.dispatchEvent(auxEvent);
    expect(auxEvent.defaultPrevented).toBe(true);
    expect(openDefaultApplication).toHaveBeenCalledTimes(2);
  });

  it("handles same-document #heading links without target=_blank, prevents default, and scrolls heading into view", () => {
    const scrollIntoView = vi.fn();
    render(
      <div className="markdown-file-preview">
        <MarkdownPathLink href="#section-two" target="_blank" rel="noopener noreferrer">
          Jump
        </MarkdownPathLink>
        <h2>Section Two</h2>
      </div>,
    );
    const heading = screen.getByRole("heading", { name: "Section Two" });
    heading.scrollIntoView = scrollIntoView;
    const link = screen.getByRole("link", { name: "Jump" });
    expect(link.getAttribute("target")).toBeNull();

    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true });
    link.dispatchEvent(clickEvent);
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(requestBrowserUrlOpenMock).not.toHaveBeenCalled();
  });
});
