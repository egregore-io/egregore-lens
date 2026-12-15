import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const controlCenterTabsCss = readFileSync(new URL("./control-center-tabs.css", import.meta.url), "utf8");
const projectDockCss = readFileSync(new URL("./projectDock.css", import.meta.url), "utf8");
const projectWikiCss = readFileSync(new URL("../project-wiki/project-wiki.css", import.meta.url), "utf8");

function rule(selector: string, source: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return [...source.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "g"))]
    .map((match) => match[1])
    .join("\n");
}

describe("Nerve Center embedded document scroll ownership", () => {
  it("disables nested scroll trapping on .lens-project-wiki-body inside .lens-nerve-tab-page", () => {
    const outerPanel = rule(
      ".lens-projects-dashboard-inner[data-project] > :is(.lens-projects-tab-panel,.pc-themes[data-mode=gallery])",
      projectDockCss,
    );
    expect(outerPanel).toContain("overflow: auto");

    const embeddedWiki = rule(".lens-nerve-tab-page > .lens-project-wiki", controlCenterTabsCss);
    expect(embeddedWiki).toContain("height: auto");
    expect(embeddedWiki).toContain("overflow: visible");

    const embeddedBody = rule(
      ".lens-nerve-tab-page > .lens-project-wiki > .lens-project-wiki-body",
      controlCenterTabsCss,
    );
    expect(embeddedBody).toContain("overflow: visible");
    expect(embeddedBody).toContain("overscroll-behavior: auto");
  });

  it("keeps standalone project-document tabs as their own bounded scroller", () => {
    const standaloneWiki = rule(".lens-project-wiki", projectWikiCss);
    expect(standaloneWiki).toContain("height: 100%");
    expect(standaloneWiki).toContain("overflow: clip");

    const standaloneBody = rule(".lens-project-wiki-body", projectWikiCss);
    expect(standaloneBody).toContain("overflow: auto");
    expect(standaloneBody).toContain("overscroll-behavior: contain");
  });
});
