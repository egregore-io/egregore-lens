import { describe, expect, it } from "vitest";
import {
  browserTabFromSource,
  contentTypeFor,
  type BrowserTab,
} from "./browserTabs";

describe("browser preview tab routing", () => {
  it("routes known artifact paths and URLs to stable content types", () => {
    expect(contentTypeFor("/repo/README.md")).toEqual({
      domain: "files",
      fileType: "markdown",
    });
    expect(contentTypeFor("/repo/src/App.tsx")).toEqual({
      domain: "files",
      fileType: "code",
    });
    expect(contentTypeFor("/repo/public/index.html")).toBe("html");
    expect(contentTypeFor("/repo/report.PDF")).toBe("pdf");
    expect(contentTypeFor("/repo/brief.docx")).toBe("document");
    expect(contentTypeFor("/repo/model.xlsx")).toBe("spreadsheet");
    expect(contentTypeFor("/repo/deck.pptx")).toBe("presentation");
    expect(contentTypeFor("https://example.com/app")).toBe("url");
    expect(contentTypeFor("http://localhost:1421")).toBe("live");
    expect(contentTypeFor("http://[::1]:1421")).toBe("live");
  });

  it("builds the persisted tab model from a source", () => {
    const tab = browserTabFromSource("/repo/model.xlsx");

    expect(tab).toEqual<BrowserTab>({
      id: "path:/repo/model.xlsx",
      title: "model.xlsx",
      contentType: "spreadsheet",
      source: { kind: "path", path: "/repo/model.xlsx" },
      mode: "edit",
      dirty: false,
      capabilities: {
        editable: true,
        annotatable: false,
        agentDrivable: false,
      },
    });
  });

  it("rejects file-domain sources when building browser tabs", () => {
    expect(() => browserTabFromSource("/repo/README.md")).toThrow(
      "File-domain sources are not browser tabs.",
    );
  });
});
