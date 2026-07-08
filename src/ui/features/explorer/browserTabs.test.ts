import { describe, expect, it } from "vitest";
import {
  browserTabFromSource,
  contentTypeFor,
  type BrowserTab,
} from "./browserTabs";

describe("browser preview tab routing", () => {
  it("routes every path source to Files and only URLs to Browser", () => {
    expect(contentTypeFor("/repo/README.md")).toEqual({
      domain: "files",
      fileType: "markdown",
    });
    expect(contentTypeFor("/repo/src/App.tsx")).toEqual({
      domain: "files",
      fileType: "code",
    });
    expect(contentTypeFor("/repo/public/index.html")).toEqual({
      domain: "files",
      fileType: "html",
    });
    expect(contentTypeFor("/repo/report.PDF")).toEqual({
      domain: "files",
      fileType: "pdf",
    });
    expect(contentTypeFor("/repo/image.png")).toEqual({
      domain: "files",
      fileType: "image",
    });
    expect(contentTypeFor("/repo/brief.docx")).toEqual({
      domain: "files",
      fileType: "document",
    });
    expect(contentTypeFor("/repo/model.xlsx")).toEqual({
      domain: "files",
      fileType: "spreadsheet",
    });
    expect(contentTypeFor("/repo/deck.pptx")).toEqual({
      domain: "files",
      fileType: "presentation",
    });
    expect(contentTypeFor("https://example.com/app")).toBe("url");
    expect(contentTypeFor("http://localhost:1421")).toBe("live");
    expect(contentTypeFor("http://[::1]:1421")).toBe("live");
  });

  it("builds the persisted browser tab model only from URL sources", () => {
    const tab = browserTabFromSource("https://example.com/app");

    expect(tab).toEqual<BrowserTab>({
      id: "url:https://example.com/app",
      title: "example.com",
      contentType: "url",
      source: { kind: "url", url: "https://example.com/app" },
      mode: "preview",
      dirty: false,
      capabilities: {
        editable: false,
        annotatable: false,
        agentDrivable: true,
      },
    });
  });

  it("rejects all path sources when building browser tabs", () => {
    expect(() => browserTabFromSource("/repo/README.md")).toThrow("Path sources are Pages file tabs.");
    expect(() => browserTabFromSource("/repo/report.pdf")).toThrow("Path sources are Pages file tabs.");
    expect(() => browserTabFromSource("/repo/index.html")).toThrow("Path sources are Pages file tabs.");
  });
});
