// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownPathLink } from "./MarkdownPathLink";
import { openLinkFromPhone, phoneLinkTarget } from "./phoneLinkOpener";
import { useConciergeWikiMarkdown } from "@/ui/features/chat/conciergeWikiLinks";
import { JiraChip } from "@/ui/extensions/action-board/jira/JiraChip";

const { requestPaneActivationMock, requestBrowserUrlOpenMock, openFileInAppMock, openSurfaceMock } = vi.hoisted(() => ({
  requestPaneActivationMock: vi.fn(),
  requestBrowserUrlOpenMock: vi.fn(),
  openFileInAppMock: vi.fn(),
  openSurfaceMock: vi.fn(),
}));

vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: requestPaneActivationMock }));
vi.mock("@/stores/workbench/browser", () => ({ requestBrowserUrlOpen: requestBrowserUrlOpenMock }));
vi.mock("@/stores/toasts", () => ({ toast: vi.fn() }));
vi.mock("@/runtime/implementations/tauriCommands", () => ({ openExternalEditor: vi.fn() }));
vi.mock("@/ui/features/references/chips/referenceSource", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  openFileInApp: openFileInAppMock,
}));
vi.mock("@/stores/extensions/extensionStore", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useOpenExtensionSurface: () => openSurfaceMock,
}));

let windowOpen: ReturnType<typeof vi.fn>;
const setPhone = (phone: boolean) => {
  if (phone) document.documentElement.dataset.lensMobile = "true";
  else delete document.documentElement.dataset.lensMobile;
};

/** A click the page would follow if nothing prevented it. */
function tap(element: Element) {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  fireEvent(element, event);
  return event;
}

beforeEach(() => {
  windowOpen = vi.fn(() => null);
  vi.stubGlobal("open", windowOpen);
  requestPaneActivationMock.mockReset();
  requestBrowserUrlOpenMock.mockReset();
  openFileInAppMock.mockReset();
  openSurfaceMock.mockReset();
});
afterEach(() => {
  cleanup();
  setPhone(false);
  vi.unstubAllGlobals();
});

describe("phoneLinkTarget", () => {
  it("opens web, mail and phone links outside the app, routes paths in-app and blocks the rest", () => {
    expect(phoneLinkTarget("https://example.com/a?b#c")).toEqual({ kind: "external", url: "https://example.com/a?b#c" });
    expect(phoneLinkTarget("HTTP://example.com")).toEqual({ kind: "external", url: "http://example.com/" });
    expect(phoneLinkTarget("mailto:host@example.com")).toMatchObject({ kind: "external" });
    expect(phoneLinkTarget("tel:+639171234567")).toMatchObject({ kind: "external" });
    for (const path of ["/home/operator/notes.md", "./plans/a.md", "../x", "#heading", "file:///tmp/a.md", "lens://projects/p/plans/x", "lens-wiki:page", ""]) {
      expect(phoneLinkTarget(path)).toEqual({ kind: "in-app" });
    }
    for (const bad of ["javascript:alert(1)", " JavaScript:alert(1)", "data:text/html,<b>x</b>", "vbscript:x", "intent://x", "blob:https://x/1"]) {
      expect(phoneLinkTarget(bad)).toEqual({ kind: "blocked" });
    }
  });

  it("is inert off the phone, so the caller keeps its desktop behaviour", () => {
    const preventDefault = vi.fn();
    expect(openLinkFromPhone({ preventDefault }, "https://example.com")).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(windowOpen).not.toHaveBeenCalled();
  });
});

describe("MarkdownPathLink on the phone never navigates the PWA", () => {
  it("a web link opens a new tab with noopener, not the in-app browser", () => {
    setPhone(true);
    render(<MarkdownPathLink href="https://example.com/docs">docs</MarkdownPathLink>);
    const event = tap(screen.getByText("docs"));
    expect(event.defaultPrevented).toBe(true);
    expect(windowOpen).toHaveBeenCalledExactlyOnceWith("https://example.com/docs", "_blank", "noopener,noreferrer");
    expect(requestBrowserUrlOpenMock).not.toHaveBeenCalled();
  });

  it("mailto/tel open through window.open; javascript:/data: do nothing", () => {
    setPhone(true);
    render(
      <>
        <MarkdownPathLink href="mailto:host@example.com">mail</MarkdownPathLink>
        <MarkdownPathLink href="tel:+639171234567">call</MarkdownPathLink>
        <MarkdownPathLink href="javascript:alert(1)">js</MarkdownPathLink>
        <MarkdownPathLink href="data:text/html,hi">data</MarkdownPathLink>
      </>,
    );
    expect(tap(screen.getByText("mail")).defaultPrevented).toBe(true);
    expect(tap(screen.getByText("call")).defaultPrevented).toBe(true);
    expect(windowOpen.mock.calls.map((call) => call[0])).toEqual(["mailto:host@example.com", "tel:+639171234567"]);
    expect(tap(screen.getByText("js")).defaultPrevented).toBe(true);
    expect(tap(screen.getByText("data")).defaultPrevented).toBe(true);
    expect(windowOpen).toHaveBeenCalledTimes(2);
  });

  it("an unknown lens: route is prevented and stays in the app", () => {
    setPhone(true);
    render(<MarkdownPathLink href="lens://somewhere/else">route</MarkdownPathLink>);
    expect(tap(screen.getByText("route")).defaultPrevented).toBe(true);
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("desktop keeps the in-app Browser for web links and leaves mailto to the platform", () => {
    setPhone(false);
    render(
      <>
        <MarkdownPathLink href="https://example.com/docs">docs</MarkdownPathLink>
        <MarkdownPathLink href="mailto:host@example.com">mail</MarkdownPathLink>
      </>,
    );
    tap(screen.getByText("docs"));
    expect(requestBrowserUrlOpenMock).toHaveBeenCalledWith("https://example.com/docs");
    expect(tap(screen.getByText("mail")).defaultPrevented).toBe(false);
    expect(windowOpen).not.toHaveBeenCalled();
  });
});

describe("concierge author links", () => {
  function Concierge({ href, label }: { href: string; label: string }) {
    const { assistantMarkdownComponents } = useConciergeWikiMarkdown("p1");
    const Anchor = (assistantMarkdownComponents as { a: (props: { href?: string; children?: React.ReactNode }) => React.ReactElement }).a;
    return <Anchor href={href}>{label}</Anchor>;
  }

  it("on the phone a web link opens a new tab and a file path opens in Files, never by href", () => {
    setPhone(true);
    render(
      <>
        <Concierge href="https://example.com/x" label="web" />
        <Concierge href="/home/operator/plan.md" label="file" />
        <Concierge href="javascript:alert(1)" label="js" />
      </>,
    );
    expect(tap(screen.getByText("web")).defaultPrevented).toBe(true);
    expect(windowOpen).toHaveBeenCalledExactlyOnceWith("https://example.com/x", "_blank", "noopener,noreferrer");
    expect(tap(screen.getByText("file")).defaultPrevented).toBe(true);
    expect(openFileInAppMock).toHaveBeenCalledWith("/home/operator/plan.md", null, undefined);
    expect(tap(screen.getByText("js")).defaultPrevented).toBe(true);
    expect(windowOpen).toHaveBeenCalledTimes(1);
  });

  it("on desktop the author's link is untouched", () => {
    setPhone(false);
    render(<Concierge href="https://example.com/x" label="web" />);
    expect(tap(screen.getByText("web")).defaultPrevented).toBe(false);
    expect(windowOpen).not.toHaveBeenCalled();
  });
});

describe("Jira chip", () => {
  const sync = {
    state: "linked",
    link: { url: "https://jira.example.com/browse/LENS-1", issueKey: "LENS-1", syncState: "synced", error: null },
  } as unknown as Parameters<typeof JiraChip>[0]["sync"];

  it("opens Jira in a new tab on the phone and keeps the desktop opener otherwise", () => {
    const openExternal = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal("lensElectron", { openExternal });
    setPhone(true);
    const { unmount } = render(<JiraChip sync={sync} />);
    tap(screen.getByText("LENS-1"));
    expect(windowOpen).toHaveBeenCalledExactlyOnceWith("https://jira.example.com/browse/LENS-1", "_blank", "noopener,noreferrer");
    expect(openExternal).not.toHaveBeenCalled();
    unmount();
    setPhone(false);
    render(<JiraChip sync={sync} />);
    tap(screen.getByText("LENS-1"));
    expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://jira.example.com/browse/LENS-1");
    expect(windowOpen).toHaveBeenCalledTimes(1);
  });
});
