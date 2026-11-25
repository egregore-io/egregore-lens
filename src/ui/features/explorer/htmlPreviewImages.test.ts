// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  planHtmlPreviewImages,
  resolveHtmlPreviewImages,
} from "./htmlPreviewImages";

describe("htmlPreviewImages", () => {
  it("resolves relative img src, srcset, source srcset, and CSS url() inside projectRoot", async () => {
    const resolveArtifactUrl = vi.fn(async (resolvedPath: string, root: string) => {
      return `http://127.0.0.1:17632/files/${encodeURIComponent(resolvedPath)}?root=${encodeURIComponent(root)}`;
    });

    const html = [
      "<!DOCTYPE html>",
      "<html><head><style>",
      ".hero { background-image: url('./bg.png'); }",
      ".icon { background: url(../shared/icon.svg) no-repeat; }",
      "</style></head><body>",
      '<img id="a" src="photo.jpg">',
      '<img id="b" srcset="./small.webp 1x, ./assets/large.png 2x">',
      '<picture><source id="c" srcset="hero.avif 1x, ../shared/hero2.gif 2x"></picture>',
      '<div id="d" style="background-image: url(\'inline.png\')"></div>',
      "</body></html>",
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/docs/page.html", "/repo");
    expect(plan.pendingPaths.length).toBeGreaterThan(0);

    const rewritten = await resolveHtmlPreviewImages(plan, "/repo", resolveArtifactUrl);

    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/docs/photo.jpg", "/repo");
    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/docs/small.webp", "/repo");
    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/docs/assets/large.png", "/repo");
    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/docs/hero.avif", "/repo");
    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/shared/hero2.gif", "/repo");
    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/docs/bg.png", "/repo");
    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/shared/icon.svg", "/repo");
    expect(resolveArtifactUrl).toHaveBeenCalledWith("/repo/docs/inline.png", "/repo");

    const parsed = new DOMParser().parseFromString(rewritten, "text/html");
    expect(parsed.getElementById("a")?.getAttribute("src")).toContain(
      encodeURIComponent("/repo/docs/photo.jpg"),
    );
    expect(parsed.getElementById("b")?.getAttribute("srcset")).toContain(
      encodeURIComponent("/repo/docs/small.webp"),
    );
    expect(parsed.getElementById("b")?.getAttribute("srcset")).toContain("2x");
    expect(parsed.getElementById("c")?.getAttribute("srcset")).toContain(
      encodeURIComponent("/repo/shared/hero2.gif"),
    );
    expect(parsed.getElementById("d")?.getAttribute("style")).toContain(
      encodeURIComponent("/repo/docs/inline.png"),
    );
    expect(parsed.querySelector("style")?.textContent).toContain(
      encodeURIComponent("/repo/docs/bg.png"),
    );
    expect(parsed.querySelector("style")?.textContent).toContain(
      encodeURIComponent("/repo/shared/icon.svg"),
    );
  });

  it("refuses paths escaping projectRoot without calling resolveArtifactUrl", async () => {
    const resolveArtifactUrl = vi.fn();
    const html = [
      '<img id="esc" src="../../secret.png">',
      '<div id="css" style="background-image: url(../../../etc/passwd)"></div>',
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/docs/page.html", "/repo");
    expect(plan.pendingPaths).toEqual([]);
    const rewritten = await resolveHtmlPreviewImages(plan, "/repo", resolveArtifactUrl);

    expect(resolveArtifactUrl).not.toHaveBeenCalled();
    const parsed = new DOMParser().parseFromString(rewritten, "text/html");
    expect(parsed.getElementById("esc")?.getAttribute("src")).toBeNull();
    expect(parsed.getElementById("css")?.getAttribute("style")).not.toContain("etc/passwd");
  });

  it("handles symlink-out or server rejections cleanly without unhandled rejections", async () => {
    const resolveArtifactUrl = vi.fn(async (resolvedPath: string) => {
      if (resolvedPath.endsWith("escape-link.png")) {
        throw new Error("Artifact path is outside root /repo.");
      }
      return `http://127.0.0.1:17632/files/${encodeURIComponent(resolvedPath)}`;
    });

    const html = '<img id="bad" src="escape-link.png"><img id="good" src="ok.png"><p>Hello</p>';
    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    const rewritten = await resolveHtmlPreviewImages(plan, "/repo", resolveArtifactUrl);

    const parsed = new DOMParser().parseFromString(rewritten, "text/html");
    expect(parsed.getElementById("bad")?.getAttribute("src")).toBeNull();
    expect(parsed.getElementById("good")?.getAttribute("src")).toContain(
      encodeURIComponent("/repo/ok.png"),
    );
    expect(parsed.querySelector("p")?.textContent).toBe("Hello");
  });

  it("refuses file:// URLs regardless of case or whitespace", async () => {
    const resolveArtifactUrl = vi.fn();
    const html = [
      '<img id="f1" src="file:///etc/passwd">',
      '<img id="f2" src="  FILE:///tmp/secret.png">',
      '<style>.x { background: url("File:///home/user/a.png"); }</style>',
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    expect(plan.pendingPaths).toEqual([]);
    const rewritten = await resolveHtmlPreviewImages(plan, "/repo", resolveArtifactUrl);

    expect(resolveArtifactUrl).not.toHaveBeenCalled();
    expect(rewritten.toLowerCase()).not.toContain("file:");
    const parsed = new DOMParser().parseFromString(rewritten, "text/html");
    expect(parsed.getElementById("f1")?.getAttribute("src")).toBeNull();
    expect(parsed.getElementById("f2")?.getAttribute("src")).toBeNull();
  });

  it("refuses local relative images when projectRoot is null", async () => {
    const resolveArtifactUrl = vi.fn();
    const html = '<img id="local" src="./photo.png"><p>Kept</p>';

    const plan = planHtmlPreviewImages(html, "/tmp/standalone.html", null);
    expect(plan.pendingPaths).toEqual([]);
    const rewritten = await resolveHtmlPreviewImages(plan, null, resolveArtifactUrl);

    expect(resolveArtifactUrl).not.toHaveBeenCalled();
    const parsed = new DOMParser().parseFromString(rewritten, "text/html");
    expect(parsed.getElementById("local")?.getAttribute("src")).toBeNull();
    expect(parsed.querySelector("p")?.textContent).toBe("Kept");
  });

  it("preserves https:, http:, data:, and SVG #fragment URLs unchanged and synchronously", () => {
    const html = [
      '<img src="https://example.com/pic.png">',
      '<img src="http://example.com/pic.jpg">',
      '<img src="data:image/png;base64,iVBORw0KGgo=">',
      '<div style="clip-path: url(#myClip)"></div>',
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    expect(plan.pendingPaths).toEqual([]);
    expect(plan.html).toBe(html);
  });

  it("does not mangle text nodes or script blocks", () => {
    const html = "<p>See url('./not-css.png') and file:///not-an-img</p><script>const x = '<img src=\"a.png\">';</script>";
    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    expect(plan.pendingPaths).toEqual([]);
    expect(plan.html).toBe(html);
  });
});
