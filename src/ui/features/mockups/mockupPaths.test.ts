import { describe, expect, it } from "vitest";
import { isDesignRunPath, isMockupPath, mockupEntryPath, mockupTopicFolder } from "./mockupPaths";

describe("isMockupPath (C47)", () => {
  it("accepts HTML under mockups/ or a <topic>-mockups folder", () => {
    expect(isMockupPath("/home/e/Downloads/temp/review-layer-mockups/index.html")).toBe(true);
    expect(isMockupPath("/work/proj/mockups/screens/a.htm")).toBe(true);
    expect(isMockupPath("C:\\work\\topic-mockups\\a.html")).toBe(true);
  });

  it("leaves other files to Files", () => {
    expect(isMockupPath("/work/proj/mockups/notes.md")).toBe(false);
    expect(isMockupPath("/work/proj/site/index.html")).toBe(false);
    expect(isMockupPath("/work/proj/-mockups/index.html")).toBe(false);
    expect(isMockupPath("/work/mockups.html")).toBe(false);
  });
});

describe("design run links (C47 R)", () => {
  it("opens a run manifest and its exact deep links in Mock-ups, wherever the run lives", () => {
    expect(isDesignRunPath("/w/nexus-mockups/design-run.json")).toBe(true);
    expect(isDesignRunPath("/w/anywhere/design-run.json#rev=c3&screen=manager&state=empty&viewport=phone")).toBe(true);
    expect(mockupEntryPath("/w/anywhere/design-run.json#rev=c3")).toBe("/w/anywhere/design-run.json#rev=c3");
    expect(isDesignRunPath("/w/anywhere/design-run.json.bak")).toBe(false);
    expect(isDesignRunPath("/w/anywhere/my-design-run.json")).toBe(false);
  });
});

describe("mockupEntryPath", () => {
  it("opens a mock-up folder link at its index.html, including folders under internal-docs/.git", () => {
    expect(mockupEntryPath("/home/e/Downloads/temp/devices-mockups")).toBe("/home/e/Downloads/temp/devices-mockups/index.html");
    expect(mockupEntryPath("/home/e/Downloads/temp/devices-mockups/")).toBe("/home/e/Downloads/temp/devices-mockups/index.html");
    expect(mockupEntryPath("/home/e/p/egregore-nexus/.git/internal-docs/mockups/window-model-v2-mockups")).toBe(
      "/home/e/p/egregore-nexus/.git/internal-docs/mockups/window-model-v2-mockups/index.html",
    );
    expect(mockupEntryPath("C:\\work\\topic-mockups")).toBe("C:\\work\\topic-mockups\\index.html");
  });

  it("keeps mock-up HTML files as they are", () => {
    expect(mockupEntryPath("/home/e/p/egregore-nexus/.git/internal-docs/mockups/x-mockups/v2.html")).toBe(
      "/home/e/p/egregore-nexus/.git/internal-docs/mockups/x-mockups/v2.html",
    );
  });

  it("leaves everything else to Files", () => {
    expect(mockupEntryPath("/work/proj/mockups/notes.md")).toBeNull();
    expect(mockupEntryPath("/work/proj/site")).toBeNull();
    expect(mockupEntryPath("/work/proj/mockups")).toBeNull();
    expect(mockupEntryPath("/work/proj/-mockups")).toBeNull();
    expect(mockupEntryPath("/work/proj/topic-mockups.zip")).toBeNull();
  });
});

describe("mockupTopicFolder", () => {
  it("names the nearest <topic>-mockups folder a file sits in", () => {
    expect(mockupTopicFolder("/home/e/p/egregore-nexus/.git/internal-docs/mockups/gateway-signup-mockups/signup-v2.html")).toBe(
      "/home/e/p/egregore-nexus/.git/internal-docs/mockups/gateway-signup-mockups",
    );
    expect(mockupTopicFolder("/work/topic-mockups/screens/a.html")).toBe("/work/topic-mockups");
    expect(mockupTopicFolder("/work/outer-mockups/inner-mockups/a.html")).toBe("/work/outer-mockups/inner-mockups");
  });

  it("has none for a plain mockups/ folder or a file outside one", () => {
    expect(mockupTopicFolder("/work/proj/mockups/a.html")).toBeNull();
    expect(mockupTopicFolder("/work/proj/-mockups/a.html")).toBeNull();
    expect(mockupTopicFolder("/work/proj/site/index.html")).toBeNull();
    expect(mockupTopicFolder("/work/topic-mockups")).toBeNull();
  });
});
