// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { AssistantMarkdown } from "../chat/rendering/xmlRenderers";
import { LensRuntimeProvider } from "@/runtime";
import { SourceMappedMarkdown } from "./SourceMappedMarkdown";

afterEach(() => cleanup());

describe("SourceMappedMarkdown workspace image resolution and security", () => {
  const registerArtifactRoot = vi.fn();
  const artifactUrlForPath = vi.fn();

  beforeEach(() => {
    registerArtifactRoot.mockReset().mockResolvedValue(undefined);
    artifactUrlForPath.mockReset().mockImplementation(
      async (_scope: string, filePath: string) =>
        `http://127.0.0.1:4199/artifact?path=${encodeURIComponent(filePath)}`,
    );
  });

  function renderWithArtifacts(ui: React.ReactElement) {
    const runtime = {
      artifacts: {
        registerArtifactRoot,
        artifactUrlForPath,
      },
    } as unknown as Parameters<typeof LensRuntimeProvider>[0]["runtime"];
    return render(<LensRuntimeProvider runtime={runtime}>{ui}</LensRuntimeProvider>);
  }

  it("resolves report screenshots through the same image port as file previews", async () => {
    renderWithArtifacts(<AssistantMarkdown documentPath="/project/reports/inventory.md"
      content="![Screen map](assets/map.png)" referencePathsInCode />);
    const image = await screen.findByRole("img", { name: "Screen map" }, { timeout: 4000 });
    expect(image.getAttribute("src")).toContain(encodeURIComponent("/project/reports/assets/map.png"));
    expect(artifactUrlForPath).toHaveBeenCalledWith("project", "/project/reports/assets/map.png",
      "/project/reports", { mode: "images" });
  });

  it("renders repo-relative HTML <img> (README repro) and markdown ![]() inside the workspace, plus https images", async () => {
    const markdown = [
      '<p align="center"><img src="branding/lens-logo/lens-lockup.svg" alt="Egregore Lens" width="360"></p>',
      "",
      "![Markdown Logo](branding/lens-logo/lens-lockup.svg)",
      "",
      "![Remote Badge](https://example.com/badge.svg)",
    ].join("\n");

    const { container } = renderWithArtifacts(
      <SourceMappedMarkdown
        markdown={markdown}
        documentPath="/repo/README.md"
        workspaceRoot="/repo"
      />,
    );

    await waitFor(() => {
      const htmlImg = screen.getByRole("img", { name: "Egregore Lens" }) as HTMLImageElement;
      expect(htmlImg.getAttribute("src")).toBe(
        `http://127.0.0.1:4199/artifact?path=${encodeURIComponent("/repo/branding/lens-logo/lens-lockup.svg")}`,
      );
      expect(htmlImg.getAttribute("width")).toBe("360");
    });

    const mdImg = screen.getByRole("img", { name: "Markdown Logo" }) as HTMLImageElement;
    expect(mdImg.getAttribute("src")).toBe(
      `http://127.0.0.1:4199/artifact?path=${encodeURIComponent("/repo/branding/lens-logo/lens-lockup.svg")}`,
    );

    const httpsImg = screen.getByRole("img", { name: "Remote Badge" }) as HTMLImageElement;
    expect(httpsImg.getAttribute("src")).toBe("https://example.com/badge.svg");

    expect(container.textContent).not.toContain("[Image blocked: Egregore Lens]");
    expect(container.textContent).not.toContain("[Image blocked: Markdown Logo]");
    expect(registerArtifactRoot).toHaveBeenCalledWith("project", "/repo", { mode: "images" });
    expect(artifactUrlForPath).toHaveBeenCalledWith(
      "project",
      "/repo/branding/lens-logo/lens-lockup.svg",
      "/repo",
      { mode: "images" },
    );
  });

  it("allows ../ image traversal that stays inside workspaceRoot and resolves repo-relative images when workspaceRoot is omitted", async () => {
    const { container: nested } = renderWithArtifacts(
      <SourceMappedMarkdown
        markdown="![Up Logo](../branding/lens-logo/lens-lockup.svg)"
        documentPath="/repo/docs/guide.md"
        workspaceRoot="/repo"
      />,
    );

    await waitFor(() => {
      const img = screen.getByRole("img", { name: "Up Logo" }) as HTMLImageElement;
      expect(img.getAttribute("src")).toBe(
        `http://127.0.0.1:4199/artifact?path=${encodeURIComponent("/repo/branding/lens-logo/lens-lockup.svg")}`,
      );
    });
    expect(nested.textContent).not.toContain("[Image blocked");

    // Standalone file without workspaceRoot falls back to document directory (/repo)
    renderWithArtifacts(
      <SourceMappedMarkdown
        markdown='<p align="center"><img src="branding/lens-logo/lens-lockup.svg" alt="Standalone Logo"></p>'
        documentPath="/repo/README.md"
      />,
    );

    await waitFor(() => {
      const img = screen.getByRole("img", { name: "Standalone Logo" }) as HTMLImageElement;
      expect(img.getAttribute("src")).toBe(
        `http://127.0.0.1:4199/artifact?path=${encodeURIComponent("/repo/branding/lens-logo/lens-lockup.svg")}`,
      );
    });
  });

  it("keeps blocking workspace escapes (../, file://, /etc), javascript:/data:/http: tricks, and spoofed workspace attributes", async () => {
    const markdown = [
      "![EscapeParent](../outside.png)",
      "![EscapeDeep](../../etc/passwd)",
      '<img src="file:///etc/passwd" alt="FileEscape">',
      '<img src="/etc/passwd" alt="AbsOutside">',
      "![JsTrick](javascript:alert(1))",
      '<img src="data:image/svg+xml,<svg onload=alert(1)>" alt="DataTrick">',
      "![HttpBlocked](http://insecure.example.com/a.png)",
      '<img src="https://example.com/ok.png" data-lens-workspace-image="/etc/passwd" data-lens-workspace-root="/" alt="Spoofed">',
    ].join("\n\n");

    const { container } = renderWithArtifacts(
      <SourceMappedMarkdown
        markdown={markdown}
        documentPath="/repo/README.md"
        workspaceRoot="/repo"
      />,
    );

    expect(screen.queryByRole("img", { name: "EscapeParent" })).toBeNull();
    expect(screen.queryByRole("img", { name: "EscapeDeep" })).toBeNull();
    expect(screen.queryByRole("img", { name: "FileEscape" })).toBeNull();
    expect(screen.queryByRole("img", { name: "AbsOutside" })).toBeNull();
    expect(screen.queryByRole("img", { name: "JsTrick" })).toBeNull();
    expect(screen.queryByRole("img", { name: "DataTrick" })).toBeNull();
    expect(screen.queryByRole("img", { name: "HttpBlocked" })).toBeNull();

    expect(container.textContent).toContain("[Image blocked: EscapeParent]");
    expect(container.textContent).toContain("[Image blocked: EscapeDeep]");
    expect(container.textContent).toContain("[Image blocked: FileEscape]");
    expect(container.textContent).toContain("[Image blocked: AbsOutside]");
    expect(container.textContent).toContain("[Image blocked: JsTrick]");
    expect(container.textContent).toContain("[Image blocked: DataTrick]");
    expect(container.textContent).toContain("[Image blocked: HttpBlocked]");

    // Spoofed attributes must be stripped and never sent to artifactUrlForPath
    const spoofed = screen.getByRole("img", { name: "Spoofed" }) as HTMLImageElement;
    expect(spoofed.getAttribute("src")).toBe("https://example.com/ok.png");
    expect(artifactUrlForPath).not.toHaveBeenCalled();
  });

  it("fails closed to [Image blocked] when artifactUrlForPath rejects (e.g. symlink escaping root)", async () => {
    artifactUrlForPath.mockRejectedValueOnce(new Error("path escapes root"));

    const { container } = renderWithArtifacts(
      <SourceMappedMarkdown
        markdown="![SymlinkEscape](branding/evil-link.png)"
        documentPath="/repo/README.md"
        workspaceRoot="/repo"
      />,
    );

    await waitFor(() => {
      expect(container.textContent).toContain("[Image blocked: SymlinkEscape]");
    });
    expect(screen.queryByRole("img", { name: "SymlinkEscape" })).toBeNull();
  });

  it("registers the artifact root with { mode: 'images' } matching electron/artifactServer.cjs mode-keyed lookup", async () => {
    const registered = new Set<string>();
    const modeKeyedRegister = vi.fn(
      async (scope: string, root: string, options?: { mode?: "all" | "images" }) => {
        registered.add(`${scope}\0${root}\0${options?.mode ?? "all"}`);
      },
    );
    const modeKeyedUrlForPath = vi.fn(
      async (
        scope: string,
        filePath: string,
        root?: string,
        options?: { mode?: "all" | "images" },
      ) => {
        const key = `${scope}\0${root ?? ""}\0${options?.mode ?? "all"}`;
        if (!registered.has(key)) {
          throw new Error("Artifact root is not registered");
        }
        return `http://127.0.0.1:4199/artifact?path=${encodeURIComponent(filePath)}`;
      },
    );
    const runtime = {
      artifacts: {
        registerArtifactRoot: modeKeyedRegister,
        artifactUrlForPath: modeKeyedUrlForPath,
      },
    } as unknown as Parameters<typeof LensRuntimeProvider>[0]["runtime"];

    const { container } = render(
      <LensRuntimeProvider runtime={runtime}>
        <SourceMappedMarkdown
          markdown='<p align="center"><img src="branding/lens-logo/lens-lockup.svg" alt="Mode Matched Logo" width="360"></p>'
          documentPath="/repo/README.md"
          workspaceRoot="/repo"
        />
      </LensRuntimeProvider>,
    );

    await waitFor(() => {
      const img = screen.getByRole("img", { name: "Mode Matched Logo" }) as HTMLImageElement;
      expect(img.getAttribute("src")).toBe(
        `http://127.0.0.1:4199/artifact?path=${encodeURIComponent("/repo/branding/lens-logo/lens-lockup.svg")}`,
      );
    });
    expect(container.textContent).not.toContain("[Image blocked: Mode Matched Logo]");
  });
});
