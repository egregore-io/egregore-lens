// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  readProjectDocMock,
  tauriReadProjectDocMock,
  openChatFileInRailMock,
  openFileInAppMock,
  closeRailPeekMock,
  isPhoneWorkbenchMock,
  setPhoneFilesDrawerMock,
  navigationToMock,
} = vi.hoisted(() => ({
  readProjectDocMock: vi.fn(),
  tauriReadProjectDocMock: vi.fn(),
  openChatFileInRailMock: vi.fn(() => true),
  openFileInAppMock: vi.fn(),
  closeRailPeekMock: vi.fn(),
  isPhoneWorkbenchMock: vi.fn(() => false),
  setPhoneFilesDrawerMock: vi.fn(),
  navigationToMock: vi.fn(),
}));

vi.mock("@/runtime/implementations/tauriDomains", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/implementations/tauriDomains")>();
  return {
    ...actual,
    // Sentinel: the concrete Tauri reader must never be reached (T-1721).
    readProjectDoc: tauriReadProjectDocMock,
  };
});

vi.mock("@/stores/workbench/railShell", () => ({
  closeRailPeek: closeRailPeekMock,
}));

vi.mock("@/stores/workbench/layout/phoneFilesDrawer", () => ({
  isPhoneWorkbench: isPhoneWorkbenchMock,
  setPhoneFilesDrawer: setPhoneFilesDrawerMock,
}));

vi.mock("@/stores/workbench/navigation/NavigationProvider", () => ({
  useNavigationOptional: () => ({ to: navigationToMock }),
}));

vi.mock("@/ui/workbench/routing/openChatFile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/workbench/routing/openChatFile")>();
  return {
    ...actual,
    openChatFileInRail: openChatFileInRailMock,
  };
});

vi.mock("@/ui/features/references/chips/referenceSource", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/ui/features/references/chips/referenceSource")>();
  return {
    ...actual,
    openFileInApp: openFileInAppMock,
  };
});

vi.mock("@/stores/workbench/explorer", () => ({ requestExplorerFileOpen: vi.fn() }));
vi.mock("@/ui/workbench/routing", () => ({ requestPaneActivation: vi.fn() }));

import { installLensRuntime, type LensRuntimeContract } from "@/runtime";
import { projectsDashboardViewRef } from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { ChatTurn } from "@/ui/features/chat/rows/ChatTurn";
import { composeQuotedMessage, type ChatQuote } from "@/ui/features/chat/quotes/chatQuotes";
import { ChatFileOpenContext } from "@/ui/workbench/routing/openChatFile";
import {
  formatProjectPageLink,
  openProjectPageFromFilePath,
  parseProjectDataFilePath,
  parseProjectPageHref,
  parseProjectPageLink,
  projectPageRefHref,
  resolveProjectPageFromFilePath,
} from "./projectPageLink";

const PROJECT_ID = "a1e99d5f62ff425297dff6ae99a220c3";
const SLUG = "egregore-lens-screen-inventory";
const CANONICAL = `lens://project/${PROJECT_ID}/reports/${SLUG}`;
const REPRO_PATH = `/home/developer/.local/state/lens-projects-dev/projects/${PROJECT_ID}/reports/${SLUG}.md`;
const REPRO_FILE_URL = `file://${REPRO_PATH}`;

const REPRO_DOC = {
  project_id: PROJECT_ID,
  kind: "reports",
  slug: SLUG,
  title: "Egregore Lens — Complete Screen Inventory",
  section: "reports",
  path: REPRO_PATH,
  content: "# Egregore Lens — Complete Screen Inventory\n",
  updated_at: 1,
};

// A substitute (non-Tauri) runtime whose projects reader is the one under test.
const substituteRuntime = {
  projects: { readDoc: readProjectDocMock },
} as unknown as LensRuntimeContract;

beforeEach(() => {
  readProjectDocMock.mockReset();
  tauriReadProjectDocMock.mockReset();
  tauriReadProjectDocMock.mockRejectedValue(new Error("concrete Tauri reader used"));
  installLensRuntime(substituteRuntime);
  openChatFileInRailMock.mockReset();
  openFileInAppMock.mockReset();
  closeRailPeekMock.mockReset();
  isPhoneWorkbenchMock.mockReset();
  isPhoneWorkbenchMock.mockReturnValue(false);
  setPhoneFilesDrawerMock.mockReset();
  navigationToMock.mockReset();
});

afterEach(cleanup);

describe("projectPageLink parsing and resolution", () => {
  it("parses and formats canonical lens://project/<id>/<kind>/<slug> links", () => {
    const parsed = parseProjectPageLink(CANONICAL);
    expect(parsed).toEqual({
      projectId: PROJECT_ID,
      kind: "reports",
      slug: SLUG,
    });
    expect(formatProjectPageLink(parsed!)).toBe(CANONICAL);
    expect(parseProjectPageHref(projectPageRefHref(parsed!))).toEqual(parsed);

    const withAnchorAndExt = parseProjectPageLink(
      `LENS://project/${PROJECT_ID}/docs/my-brief.md#nerve-center`,
    );
    expect(withAnchorAndExt).toEqual({
      projectId: PROJECT_ID,
      kind: "docs",
      slug: "my-brief",
      anchor: "nerve-center",
    });
    expect(formatProjectPageLink(withAnchorAndExt!)).toBe(
      `lens://project/${PROJECT_ID}/docs/my-brief#nerve-center`,
    );
  });

  it("rejects malformed, traversal, or non-page lens:// URIs", () => {
    expect(parseProjectPageLink(`lens://project/${PROJECT_ID}/templates/foo`)).toBeNull();
    expect(parseProjectPageLink(`lens://project/${PROJECT_ID}/plans/index`)).toBeNull();
    expect(parseProjectPageLink(`lens://project/${PROJECT_ID}/reports/../plans/foo`)).toBeNull();
    expect(parseProjectPageLink(`lens://project/${PROJECT_ID}/reports/foo?x=1`)).toBeNull();
    expect(parseProjectPageLink("lens://other/abc/reports/foo")).toBeNull();
  });

  it("parses raw project data file:// URLs and verifies backend ownership before resolving", async () => {
    expect(parseProjectDataFilePath(REPRO_FILE_URL)).toEqual({
      projectId: PROJECT_ID,
      kind: "reports",
      slug: SLUG,
      path: REPRO_PATH,
    });
    expect(parseProjectDataFilePath("file://evil.example/home/x/projects/p1/reports/a.md")).toBeNull();
    expect(parseProjectDataFilePath(`/home/x/projects/${PROJECT_ID}/plans/index.md`)).toBeNull();
    expect(parseProjectDataFilePath(`/home/x/projects/${PROJECT_ID}/reports/.hidden.md`)).toBeNull();

    readProjectDocMock.mockResolvedValueOnce(REPRO_DOC);
    await expect(resolveProjectPageFromFilePath(REPRO_FILE_URL, { readDoc: readProjectDocMock })).resolves.toEqual({
      projectId: PROJECT_ID,
      kind: "reports",
      slug: SLUG,
      section: "reports",
      title: "Egregore Lens — Complete Screen Inventory",
    });

    // Unrelated repo folder that happens to match /projects/<id>/reports/<slug>.md fails closed.
    readProjectDocMock.mockResolvedValueOnce(REPRO_DOC);
    const unrelated = `/home/developer/code/projects/${PROJECT_ID}/reports/${SLUG}.md`;
    await expect(resolveProjectPageFromFilePath(unrelated, { readDoc: readProjectDocMock })).resolves.toBeNull();
  });
});

describe("chat routing for canonical and raw file:// Nerve Center links", () => {
  it("opens authored Markdown canonical links directly in Nerve Center without blocking", () => {
    const view = render(
      <StreamdownMarkdown
        mode="static"
        content={`See [Egregore Lens — Complete Screen Inventory](${CANONICAL}).`}
      />,
    );
    expect(view.container.textContent).not.toContain("[blocked]");
    const link = view.container.querySelector<HTMLAnchorElement>(
      `a[data-lens-project-page-link="${CANONICAL}"]`,
    );
    expect(link).not.toBeNull();
    expect(link!.textContent).toContain("Egregore Lens — Complete Screen Inventory");

    fireEvent.click(link!);
    expect(closeRailPeekMock).toHaveBeenCalledTimes(1);
    expect(navigationToMock).toHaveBeenCalledWith(
      projectsDashboardViewRef(PROJECT_ID, {
        tab: "nerve-center",
        page: { kind: "reports", slug: SLUG },
        section: "reports",
      }),
    );
  });

  it("opens bare canonical lens:// links in prose and dismisses phone drawer on phone", async () => {
    isPhoneWorkbenchMock.mockReturnValue(true);
    const view = render(
      <StreamdownMarkdown mode="static" content={`Open ${CANONICAL} directly.`} />,
    );
    const link = await waitFor(() => {
      const el = view.container.querySelector<HTMLAnchorElement>(
        `a[data-lens-project-page-link="${CANONICAL}"]`,
      );
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(link);
    expect(closeRailPeekMock).toHaveBeenCalledTimes(1);
    expect(setPhoneFilesDrawerMock).toHaveBeenCalledWith(null);
    expect(navigationToMock).toHaveBeenCalledWith(
      projectsDashboardViewRef(PROJECT_ID, {
        tab: "nerve-center",
        page: { kind: "reports", slug: SLUG },
        section: "reports",
      }),
    );
  });

  it("routes raw file:// project report links (authored and bare) to Nerve Center instead of Files", async () => {
    readProjectDocMock.mockResolvedValue(REPRO_DOC);

    for (const content of [
      `Read [Egregore Lens — Complete Screen Inventory](${REPRO_FILE_URL}).`,
      `The link I sent was ${REPRO_FILE_URL} .`,
    ]) {
      navigationToMock.mockReset();
      openChatFileInRailMock.mockReset();
      const view = render(
        <ChatFileOpenContext.Provider value={true}>
          <StreamdownMarkdown mode="static" content={content} />
        </ChatFileOpenContext.Provider>,
      );
      const link = view.container.querySelector<HTMLAnchorElement>("a[data-lens-local-path-link='true']");
      expect(link).not.toBeNull();
      fireEvent.click(link!);
      await waitFor(() => {
        expect(navigationToMock).toHaveBeenCalledWith(
          projectsDashboardViewRef(PROJECT_ID, {
            tab: "nerve-center",
            page: { kind: "reports", slug: SLUG },
            section: "reports",
          }),
        );
      });
      expect(openChatFileInRailMock).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("falls back to Files when a /projects/... file:// path is not owned by the project", async () => {
    readProjectDocMock.mockRejectedValueOnce(new Error("project not found"));
    const unrelatedUrl = "file:///home/developer/code/projects/not-a-lens-project/reports/notes.md";
    const view = render(
      <ChatFileOpenContext.Provider value={true}>
        <StreamdownMarkdown mode="static" content={`See [notes](${unrelatedUrl}).`} />
      </ChatFileOpenContext.Provider>,
    );
    const link = view.container.querySelector<HTMLAnchorElement>("a[data-lens-local-path-link='true']");
    expect(link).not.toBeNull();
    fireEvent.click(link!);
    await waitFor(() => {
      expect(openChatFileInRailMock).toHaveBeenCalledWith(
        "/home/developer/code/projects/not-a-lens-project/reports/notes.md",
        { sourceAgent: null },
      );
    });
    expect(navigationToMock).not.toHaveBeenCalled();
  });

  it("routes canonical and raw file:// links clicked from a quoted message (desktop and phone)", async () => {
    readProjectDocMock.mockResolvedValue(REPRO_DOC);
    isPhoneWorkbenchMock.mockReturnValue(true);

    const canonicalQuote: ChatQuote = {
      id: "q-canon",
      rowId: "r-canon",
      text: `Inventory ready: [Egregore Lens — Complete Screen Inventory](${CANONICAL})`,
      author: "Timber",
      authorKind: "agent",
      timestamp: Date.UTC(2026, 11, 15, 3, 10),
      messageId: "m_1",
      where: { kind: "dm", peer: "Timber" },
    };
    const fileQuote: ChatQuote = {
      id: "q-file",
      rowId: "r-file",
      text: `The link I sent was ${REPRO_FILE_URL} .`,
      author: "Timber",
      authorKind: "agent",
      timestamp: Date.UTC(2026, 11, 15, 3, 11),
      messageId: "m_2",
      where: { kind: "dm", peer: "Timber" },
    };

    const view = render(
      <ChatFileOpenContext.Provider value={true}>
        <ChatTurn
          role="user"
          content={composeQuotedMessage([canonicalQuote, fileQuote], "please check both")}
          timestamp={1}
        />
      </ChatFileOpenContext.Provider>,
    );

    // Quoted words render through the lazy Markdown renderer (T-1798).
    const canonicalLink = await waitFor(() => {
      const found = view.container.querySelector<HTMLAnchorElement>(
        `blockquote.lens-chat-quote-text a[data-lens-project-page-link="${CANONICAL}"]`,
      );
      expect(found).not.toBeNull();
      return found;
    });
    fireEvent.click(canonicalLink!);
    expect(setPhoneFilesDrawerMock).toHaveBeenCalledWith(null);
    expect(navigationToMock).toHaveBeenCalledWith(
      projectsDashboardViewRef(PROJECT_ID, {
        tab: "nerve-center",
        page: { kind: "reports", slug: SLUG },
        section: "reports",
      }),
    );

    navigationToMock.mockReset();
    const quotedFileLink = view.container.querySelector<HTMLAnchorElement>(
      "blockquote.lens-chat-quote-text a[data-lens-local-path-link='true']",
    );
    expect(quotedFileLink).not.toBeNull();
    fireEvent.click(quotedFileLink!);
    await waitFor(() => {
      expect(navigationToMock).toHaveBeenCalledWith(
        projectsDashboardViewRef(PROJECT_ID, {
          tab: "nerve-center",
          page: { kind: "reports", slug: SLUG },
          section: "reports",
        }),
      );
    });
  });

  it("openProjectPageFromFilePath uses custom frontmatter section from doc", async () => {
    readProjectDocMock.mockResolvedValueOnce({
      ...REPRO_DOC,
      kind: "docs",
      slug: "review-brief",
      section: "briefs",
      path: `/home/developer/.local/state/lens-projects-dev/projects/${PROJECT_ID}/docs/review-brief.md`,
    });
    const opened = await openProjectPageFromFilePath(
      `file:///home/developer/.local/state/lens-projects-dev/projects/${PROJECT_ID}/docs/review-brief.md`,
      { navigation: { to: navigationToMock }, readDoc: readProjectDocMock },
    );
    expect(opened).toBe(true);
    expect(navigationToMock).toHaveBeenCalledWith(
      projectsDashboardViewRef(PROJECT_ID, {
        tab: "nerve-center",
        page: { kind: "docs", slug: "review-brief" },
        section: "briefs",
      }),
    );
  });

  it("resolves raw file:// links through the active runtime's projects reader, not the Tauri default", async () => {
    readProjectDocMock.mockResolvedValue(REPRO_DOC);
    const view = render(
      <ChatFileOpenContext.Provider value={true}>
        <StreamdownMarkdown mode="static" content={`Read [inventory](${REPRO_FILE_URL}).`} />
      </ChatFileOpenContext.Provider>,
    );
    const link = view.container.querySelector<HTMLAnchorElement>("a[data-lens-local-path-link='true']");
    expect(link).not.toBeNull();
    fireEvent.click(link!);
    await waitFor(() => {
      expect(navigationToMock).toHaveBeenCalledWith(
        projectsDashboardViewRef(PROJECT_ID, {
          tab: "nerve-center",
          page: { kind: "reports", slug: SLUG },
          section: "reports",
        }),
      );
    });
    expect(readProjectDocMock).toHaveBeenCalledWith(PROJECT_ID, "reports", SLUG);
    expect(tauriReadProjectDocMock).not.toHaveBeenCalled();
    expect(openChatFileInRailMock).not.toHaveBeenCalled();
  });

  it("fails closed without a runtime reader instead of reaching a concrete runtime", async () => {
    await expect(resolveProjectPageFromFilePath(REPRO_FILE_URL, {})).resolves.toBeNull();
    expect(tauriReadProjectDocMock).not.toHaveBeenCalled();
  });
});
