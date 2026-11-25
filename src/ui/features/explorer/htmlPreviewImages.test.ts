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

  it("refuses dotfile and dotdir references inside projectRoot without calling resolveArtifactUrl", async () => {
    const resolveArtifactUrl = vi.fn();
    const html = [
      '<img id="d1" src="./.secret.png">',
      '<img id="d2" src=".hidden/a.png">',
      '<img id="d3" src="../.env">',
      '<div id="d4" style="background-image: url(\'/.git/config\')"></div>',
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/docs/page.html", "/repo");
    expect(plan.pendingPaths).toEqual([]);
    const rewritten = await resolveHtmlPreviewImages(plan, "/repo", resolveArtifactUrl);

    expect(resolveArtifactUrl).not.toHaveBeenCalled();
    const parsed = new DOMParser().parseFromString(rewritten, "text/html");
    expect(parsed.getElementById("d1")?.getAttribute("src")).toBeNull();
    expect(parsed.getElementById("d2")?.getAttribute("src")).toBeNull();
    expect(parsed.getElementById("d3")?.getAttribute("src")).toBeNull();
    expect(parsed.getElementById("d4")?.getAttribute("style")).not.toContain(".git");
  });

  it("blocks remote http:/https: images by default with strict CSP and allows them when allowRemote is true", () => {
    const html = [
      '<img id="r1" src="https://example.com/pic.png">',
      '<img id="r2" src="http://example.com/pic.jpg">',
      '<div id="r3" style="background-image: url(https://cdn.example.com/bg.png)"></div>',
      '<img id="d1" src="data:image/png;base64,iVBORw0KGgo=">',
      '<div id="s1" style="clip-path: url(#myClip)"></div>',
    ].join("");

    const blockedPlan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    expect(blockedPlan.pendingPaths).toEqual([]);
    expect(blockedPlan.hasRemoteContent).toBe(true);
    expect(blockedPlan.blockedRemoteCount).toBe(3);

    const blockedDoc = new DOMParser().parseFromString(blockedPlan.html, "text/html");
    const blockedMeta = blockedDoc.head.firstElementChild;
    expect(blockedMeta?.tagName).toBe("META");
    expect(blockedMeta?.getAttribute("http-equiv")).toBe("Content-Security-Policy");
    const blockedCsp = blockedMeta?.getAttribute("content") ?? "";
    expect(blockedCsp).toContain("default-src 'none'");
    expect(blockedCsp).not.toContain("https:");
    expect(blockedDoc.getElementById("r1")?.getAttribute("src")).toBeNull();
    expect(blockedDoc.getElementById("r2")?.getAttribute("src")).toBeNull();
    expect(blockedDoc.getElementById("r3")?.getAttribute("style")).not.toContain("cdn.example.com");
    expect(blockedDoc.getElementById("d1")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(blockedDoc.getElementById("s1")?.getAttribute("style")).toContain("#myClip");

    const allowedPlan = planHtmlPreviewImages(html, "/repo/index.html", "/repo", { allowRemote: true });
    expect(allowedPlan.pendingPaths).toEqual([]);
    expect(allowedPlan.hasRemoteContent).toBe(true);
    expect(allowedPlan.blockedRemoteCount).toBe(0);

    const allowedDoc = new DOMParser().parseFromString(allowedPlan.html, "text/html");
    const allowedMeta = allowedDoc.head.firstElementChild;
    expect(allowedMeta?.tagName).toBe("META");
    const allowedCsp = allowedMeta?.getAttribute("content") ?? "";
    expect(allowedCsp).toContain("default-src 'none'");
    expect(allowedCsp).toContain("https:");
    expect(allowedDoc.getElementById("r1")?.getAttribute("src")).toBe("https://example.com/pic.png");
    expect(allowedDoc.getElementById("r2")?.getAttribute("src")).toBe("http://example.com/pic.jpg");
    expect(allowedDoc.getElementById("r3")?.getAttribute("style")).toContain("https://cdn.example.com/bg.png");
  });

  it("does not mangle text nodes or script blocks", () => {
    const html = "<p>See url('./not-css.png') and file:///not-an-img</p><script>const x = '<img src=\"a.png\">';</script>";
    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    expect(plan.pendingPaths).toEqual([]);
    expect(plan.hasRemoteContent).toBe(false);
    const parsed = new DOMParser().parseFromString(plan.html, "text/html");
    expect(parsed.querySelector("p")?.textContent).toBe("See url('./not-css.png') and file:///not-an-img");
    expect(parsed.querySelector("script")?.textContent).toBe('const x = \'<img src="a.png">\';');
  });

  it("pins CSP img-src strictly to resolved artifact prefix and never emits 127.0.0.1:*", async () => {
    const token = "a".repeat(48);
    const resolveArtifactUrl = vi.fn(async (resolvedPath: string) => {
      return `http://127.0.0.1:43210/${token}/files/${encodeURIComponent(resolvedPath)}`;
    });

    // No local images -> omit 127.0.0.1 entirely.
    const plainPlan = planHtmlPreviewImages("<p>Plain</p>", "/repo/index.html", "/repo");
    const plainDoc = new DOMParser().parseFromString(plainPlan.html, "text/html");
    const plainCsp = plainDoc.head.firstElementChild?.getAttribute("content") ?? "";
    expect(plainCsp).not.toContain("127.0.0.1");
    expect(plainCsp).toContain("img-src data:;");

    // With local image -> pinned strictly to exact port + token prefix.
    const imgPlan = planHtmlPreviewImages('<img src="a.png">', "/repo/index.html", "/repo");
    const rewritten = await resolveHtmlPreviewImages(imgPlan, "/repo", resolveArtifactUrl);
    const imgDoc = new DOMParser().parseFromString(rewritten, "text/html");
    const imgCsp = imgDoc.head.firstElementChild?.getAttribute("content") ?? "";
    expect(imgCsp).not.toContain("127.0.0.1:*");
    expect(imgCsp).toContain(`img-src http://127.0.0.1:43210/${token}/files/ data:;`);
  });

  it("rewrites and strips <svg><image href|xlink:href>, <input type=image src>, and <video poster>", async () => {
    const token = "b".repeat(48);
    const resolveArtifactUrl = vi.fn(async (resolvedPath: string) => {
      return `http://127.0.0.1:43211/${token}/files/${encodeURIComponent(resolvedPath)}`;
    });

    const html = [
      '<svg><image id="svg-local" href="./s.png"/><image id="svg-xlink" xlink:href="https://evil.test/x.png"/></svg>',
      '<input id="inp-local" type="image" src="btn.png">',
      '<input id="inp-remote" type="image" src="https://evil.test/btn.png">',
      '<video id="vid-local" poster="poster.jpg"></video>',
      '<video id="vid-remote" poster="https://evil.test/poster.jpg"></video>',
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    expect(plan.hasRemoteContent).toBe(true);
    expect(plan.blockedRemoteCount).toBe(3);

    const rewritten = await resolveHtmlPreviewImages(plan, "/repo", resolveArtifactUrl);
    const parsed = new DOMParser().parseFromString(rewritten, "text/html");

    expect(parsed.getElementById("svg-local")?.getAttribute("href")).toContain(encodeURIComponent("/repo/s.png"));
    expect(parsed.getElementById("svg-xlink")?.getAttribute("xlink:href")).toBeNull();
    expect(parsed.getElementById("inp-local")?.getAttribute("src")).toContain(encodeURIComponent("/repo/btn.png"));
    expect(parsed.getElementById("inp-remote")?.getAttribute("src")).toBeNull();
    expect(parsed.getElementById("vid-local")?.getAttribute("poster")).toContain(encodeURIComponent("/repo/poster.jpg"));
    expect(parsed.getElementById("vid-remote")?.getAttribute("poster")).toBeNull();
  });

  it("strips <meta http-equiv=refresh>, <base href>, and existing CSP meta tags before injecting strict CSP", () => {
    const html = [
      "<html><head>",
      '<meta http-equiv="Refresh" content="0;url=https://evil.test/">',
      '<base href="https://evil.test/">',
      '<meta http-equiv="Content-Security-Policy" content="default-src *">',
      "</head><body><p>Safe</p></body></html>",
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    const parsed = new DOMParser().parseFromString(plan.html, "text/html");

    expect(parsed.querySelectorAll("base").length).toBe(0);
    const metas = Array.from(parsed.querySelectorAll("meta"));
    expect(metas.length).toBe(1);
    expect(metas[0].getAttribute("http-equiv")).toBe("Content-Security-Policy");
    expect(metas[0].getAttribute("content")).toContain("default-src 'none'");
    expect(metas[0].getAttribute("content")).not.toContain("default-src *");
  });

  it("handles CSS image-set() bare strings and CSS escape bypasses", async () => {
    const token = "c".repeat(48);
    const resolveArtifactUrl = vi.fn(async (resolvedPath: string) => {
      return `http://127.0.0.1:43212/${token}/files/${encodeURIComponent(resolvedPath)}`;
    });

    const html = [
      "<style>",
      '.a { background-image: image-set("a.png" 1x, "https://evil.test/b.png" 2x); }',
      ".b { background-image: \\75\\72\\6c(https://evil.test/x.png); }",
      '.c { background-image: \\69\\6d\\61\\67\\65-set("https://evil.test/y.png" 1x); }',
      '\\@import "https://evil.test/z.css";',
      "</style>",
    ].join("");

    const plan = planHtmlPreviewImages(html, "/repo/index.html", "/repo");
    expect(plan.hasRemoteContent).toBe(true);
    expect(plan.pendingPaths).toEqual(["/repo/a.png"]);

    const rewritten = await resolveHtmlPreviewImages(plan, "/repo", resolveArtifactUrl);
    const parsed = new DOMParser().parseFromString(rewritten, "text/html");
    const css = parsed.querySelector("style")?.textContent ?? "";

    expect(css).toContain(encodeURIComponent("/repo/a.png"));
    expect(css).not.toContain("evil.test");
  });
});
