// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestRuntime, LensRuntimeProvider } from "@/runtime";
import { FileViewer } from "./FileViewer";

const artifactUrlForPath = vi.fn();
const registerArtifactRoot = vi.fn();

const testRuntime = createTestRuntime({
  artifacts: {
    ...createTestRuntime().artifacts,
    artifactUrlForPath,
    registerArtifactRoot,
  },
});

function renderWithRuntime(ui: ReactElement) {
  const result = render(<LensRuntimeProvider runtime={testRuntime}>{ui}</LensRuntimeProvider>);
  return {
    ...result,
    rerender: (nextUi: ReactElement) =>
      result.rerender(<LensRuntimeProvider runtime={testRuntime}>{nextUi}</LensRuntimeProvider>),
  };
}

const baseProps = {
  openPaths: [],
  loading: false,
  error: null,
  treeOpen: false,
  onToggleTree: vi.fn(),
  onSelectFile: vi.fn(),
  onCloseFile: vi.fn(),
};

function makeHtmlFile(path: string, contents: string) {
  return {
    path,
    contents,
    lines: contents.split("\n").length,
    tokens: 10,
    size_bytes: contents.length,
    truncated: false,
    binary: false,
  };
}

describe("FileViewer HTML preview relative images", () => {
  beforeEach(() => {
    artifactUrlForPath.mockReset();
    registerArtifactRoot.mockReset();
    registerArtifactRoot.mockResolvedValue({
      scope: "project",
      root: "/repo",
      port: 17632,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("keeps sandbox empty and rewrites local relative images via artifactUrlForPath confined to projectRoot", async () => {
    artifactUrlForPath.mockImplementation(async (_scope: string, filePath: string, root?: string) => {
      return `http://127.0.0.1:17632/files/${encodeURIComponent(filePath)}?root=${encodeURIComponent(root ?? "")}`;
    });

    renderWithRuntime(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/docs/demo.html", '<img src="./logo.png" alt="Logo">')}
        activePath="/repo/docs/demo.html"
        projectRoot="/repo"
      />,
    );

    await waitFor(() => {
      const iframe = screen.getByTitle("demo.html HTML preview") as HTMLIFrameElement;
      expect(iframe.getAttribute("srcdoc")).toContain(encodeURIComponent("/repo/docs/logo.png"));
    });

    const iframe = screen.getByTitle("demo.html HTML preview") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("");
    expect(artifactUrlForPath).toHaveBeenCalledWith("project", "/repo/docs/logo.png", "/repo", { mode: "images" });
  });

  it("renders synchronously with zero flicker when HTML has no local/remote image references", () => {
    const html = '<h1>Plain</h1><img src="data:image/png;base64,iVBORw0KGgo=">';
    renderWithRuntime(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/plain.html", html)}
        activePath="/repo/plain.html"
        projectRoot="/repo"
      />,
    );

    const iframe = screen.getByTitle("plain.html HTML preview") as HTMLIFrameElement;
    expect(iframe.getAttribute("sandbox")).toBe("");
    expect(iframe.getAttribute("srcdoc")).toContain("Content-Security-Policy");
    expect(iframe.getAttribute("srcdoc")).toContain("Plain");
    expect(screen.queryByText(/Remote content blocked/i)).toBeNull();
    expect(artifactUrlForPath).not.toHaveBeenCalled();
  });

  it("blocks remote images by default with a visible note and scopes per-file Allow strictly to that file", async () => {
    const { rerender } = renderWithRuntime(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/remote-a.html", '<h1>A</h1><img src="https://example.com/a.png">')}
        activePath="/repo/remote-a.html"
        projectRoot="/repo"
      />,
    );

    expect(screen.getByText(/Remote content blocked/i)).toBeTruthy();
    const allowBtn = screen.getByRole("button", { name: "Allow for this file" });
    const iframeBlocked = screen.getByTitle("remote-a.html HTML preview") as HTMLIFrameElement;
    expect(iframeBlocked.getAttribute("srcdoc")).not.toContain("https://example.com/a.png");

    await act(async () => {
      allowBtn.click();
    });

    const iframeAllowed = screen.getByTitle("remote-a.html HTML preview") as HTMLIFrameElement;
    expect(iframeAllowed.getAttribute("srcdoc")).toContain("https://example.com/a.png");
    expect(screen.getByRole("button", { name: "Block remote" })).toBeTruthy();

    // Switching to another HTML file still blocks remote images by default.
    rerender(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/remote-b.html", '<h1>B</h1><img src="https://example.com/b.png">')}
        activePath="/repo/remote-b.html"
        projectRoot="/repo"
      />,
    );

    expect(screen.getByText(/Remote content blocked/i)).toBeTruthy();
    const iframeB = screen.getByTitle("remote-b.html HTML preview") as HTMLIFrameElement;
    expect(iframeB.getAttribute("srcdoc")).not.toContain("https://example.com/b.png");
  });

  it("never shows previous file's HTML while switching to a new file and drops stale async resolutions", async () => {
    let resolveFirst!: (url: string) => void;
    let resolveSecond!: (url: string) => void;

    artifactUrlForPath.mockImplementation((_scope: string, filePath: string) => {
      if (filePath === "/repo/a.png") {
        return new Promise<string>((resolve) => {
          resolveFirst = resolve;
        });
      }
      if (filePath === "/repo/b.png") {
        return new Promise<string>((resolve) => {
          resolveSecond = resolve;
        });
      }
      return Promise.reject(new Error("unexpected"));
    });

    const { rerender } = renderWithRuntime(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/first.html", '<h1>First</h1><img src="a.png">')}
        activePath="/repo/first.html"
        projectRoot="/repo"
      />,
    );

    // Switch rapidly to second.html before first.html resolves.
    rerender(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/second.html", '<h1>Second</h1><img src="b.png">')}
        activePath="/repo/second.html"
        projectRoot="/repo"
      />,
    );

    // While second.html is pending, previous file's HTML must NOT be shown.
    const iframeBefore = screen.getByTitle("second.html HTML preview") as HTMLIFrameElement;
    expect(iframeBefore.getAttribute("srcdoc") ?? "").not.toContain("First");

    // Wait for registerArtifactRoot microtask to hand off to artifactUrlForPath.
    await waitFor(() => {
      expect(typeof resolveFirst).toBe("function");
      expect(typeof resolveSecond).toBe("function");
    });

    // Resolve stale first.html AFTER switching — must NOT overwrite second.html.
    await act(async () => {
      resolveFirst("http://127.0.0.1:17632/files/%2Frepo%2Fa.png?root=%2Frepo");
      await Promise.resolve();
    });

    const iframeAfterStale = screen.getByTitle("second.html HTML preview") as HTMLIFrameElement;
    expect(iframeAfterStale.getAttribute("srcdoc") ?? "").not.toContain("First");

    // Now resolve second.html — should publish second.html.
    await act(async () => {
      resolveSecond("http://127.0.0.1:17632/files/%2Frepo%2Fb.png?root=%2Frepo");
      await Promise.resolve();
    });

    await waitFor(() => {
      const iframeFinal = screen.getByTitle("second.html HTML preview") as HTMLIFrameElement;
      expect(iframeFinal.getAttribute("srcdoc")).toContain("Second");
      expect(iframeFinal.getAttribute("srcdoc")).toContain(encodeURIComponent("/repo/b.png"));
    });
  });

  it("awaits registerArtifactRoot before calling artifactUrlForPath on direct/restored opens", async () => {
    let registered = false;
    let resolveRegister!: (value: { scope: "project"; root: string; port: number }) => void;

    registerArtifactRoot.mockImplementation(() => {
      return new Promise((resolve) => {
        resolveRegister = (value) => {
          registered = true;
          resolve(value);
        };
      });
    });

    artifactUrlForPath.mockImplementation(async (_scope: string, filePath: string, root?: string) => {
      if (!registered) {
        throw new Error("Artifact root is not registered in project scope.");
      }
      return `http://127.0.0.1:17632/files/${encodeURIComponent(filePath)}?root=${encodeURIComponent(root ?? "")}`;
    });

    renderWithRuntime(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/docs/restored.html", '<img src="./logo.png" alt="Logo">')}
        activePath="/repo/docs/restored.html"
        projectRoot="/repo"
      />,
    );

    // Before registerArtifactRoot resolves, artifactUrlForPath must NOT have been called yet.
    await act(async () => {
      await Promise.resolve();
    });
    expect(registerArtifactRoot).toHaveBeenCalledWith("project", "/repo", { mode: "images" });
    expect(artifactUrlForPath).not.toHaveBeenCalled();

    // Once registerArtifactRoot resolves, artifactUrlForPath runs and rewrites the image.
    await act(async () => {
      resolveRegister({ scope: "project", root: "/repo", port: 17632 });
      await Promise.resolve();
    });

    await waitFor(() => {
      const iframe = screen.getByTitle("restored.html HTML preview") as HTMLIFrameElement;
      expect(iframe.getAttribute("srcdoc")).toContain(encodeURIComponent("/repo/docs/logo.png"));
    });
    expect(registerArtifactRoot.mock.invocationCallOrder[0]).toBeLessThan(
      artifactUrlForPath.mock.invocationCallOrder[0],
    );
  });

  it("pins CSP img-src strictly to resolved token prefix and strips refresh/base/remote svg/video/input", async () => {
    const token = "d".repeat(48);
    artifactUrlForPath.mockImplementation(async (_scope: string, filePath: string) => {
      return `http://127.0.0.1:45123/${token}/files/${encodeURIComponent(filePath)}`;
    });

    const html = [
      '<meta http-equiv="refresh" content="0;url=https://evil.test">',
      '<base href="https://evil.test/">',
      '<img src="./logo.png">',
      '<svg><image href="https://evil.test/s.png"/></svg>',
      '<video poster="https://evil.test/p.png"></video>',
      '<input type="image" src="https://evil.test/i.png">',
    ].join("");

    renderWithRuntime(
      <FileViewer
        {...baseProps}
        file={makeHtmlFile("/repo/docs/hardened.html", html)}
        activePath="/repo/docs/hardened.html"
        projectRoot="/repo"
      />,
    );

    await waitFor(() => {
      const iframe = screen.getByTitle("hardened.html HTML preview") as HTMLIFrameElement;
      expect(iframe.getAttribute("srcdoc")).toContain(`http://127.0.0.1:45123/${token}/files/`);
    });

    const iframe = screen.getByTitle("hardened.html HTML preview") as HTMLIFrameElement;
    const srcdoc = iframe.getAttribute("srcdoc") ?? "";
    expect(srcdoc).not.toContain("127.0.0.1:*");
    expect(srcdoc).toContain(`img-src http://127.0.0.1:45123/${token}/files/ data:;`);
    expect(srcdoc).not.toContain("evil.test");
    expect(srcdoc.toLowerCase()).not.toContain('http-equiv="refresh"');
    expect(srcdoc.toLowerCase()).not.toContain("<base");
  });
});
