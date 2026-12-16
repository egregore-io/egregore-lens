import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./nexus.css", import.meta.url), "utf8");

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{(?<body>[^}]*)\\}`));
  return match?.groups?.body ?? "";
}

describe("nexus pane scroll contract", () => {
  it("bounds the right-side companion pane so it owns its vertical scroll", () => {
    const rule = cssRule(".nx-side");

    expect(rule).toMatch(/height:\s*100%/);
    expect(rule).toMatch(/min-height:\s*0/);
    expect(rule).toMatch(/overflow-y:\s*auto/);
  });
});

describe("Agents and channels widget", () => {
  it("bounds each picker's row list independently and keeps its disclosure outside the scroll area", () => {
    expect(cssRule(".nx-project-picker-list")).not.toMatch(/overflow-y:\s*(auto|scroll)/);
    expect(cssRule(".nx-project-picker-rows")).toMatch(/overflow-y:\s*auto/);
    expect(cssRule(".nx-project-picker-rows")).toMatch(/max-height:/);
    expect(cssRule(".nx-project-picker-header")).toMatch(/flex:\s*none/);
    expect(cssRule(".nx-project-picker-group + .nx-project-picker-group")).toMatch(/border-top:/);
  });

  it("keeps a single stack across rail widths", () => {
    const layouts = [...css.matchAll(/\.nx-project\s*\{([^}]*)\}/g)];
    const columns = layouts.flatMap(([, body]) =>
      [...body!.matchAll(/grid-template-columns:\s*([^;]+);/g)].map(match => match[1]),
    );
    expect(columns).toEqual(["minmax(0, 1fr)"]);
  });
});

describe("signal tile disclosure caret", () => {
  it("is an atomic inline box so its collapsed rotation draws inside the toggle button", () => {
    expect(cssRule(".nx-signal-caret")).toMatch(/display:\s*inline-block/);
    expect(cssRule('.nx-signal-caret[data-open="false"]')).toMatch(
      /transform:\s*rotate\(-90deg\)/,
    );
  });
});

describe("harness notice tile envelope", () => {
  it("keeps notice labels on one line and wraps values, scoped away from bus tiles", () => {
    expect(cssRule('.nx-signal-body .lens-tool-envelope[data-variant="notice"]')).toMatch(
      /grid-template-columns:\s*max-content minmax\(0, 1fr\)/,
    );
    expect(cssRule('.nx-signal-body .lens-tool-envelope[data-variant="notice"] dt')).toMatch(
      /white-space:\s*nowrap/,
    );
    expect(cssRule('.nx-signal-body .lens-tool-envelope[data-variant="notice"] dd')).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
  });
});

describe("threads rail and header chrome styles", () => {
  it("renders context menus fixed so rail overflow cannot clip them", () => {
    const rule = cssRule(".nx-menu");

    expect(css.match(/\.nx-menu\s*\{/g)).toHaveLength(1);
    expect(rule).toMatch(/position:\s*fixed/);
    expect(rule).toMatch(/z-index:\s*420/);
  });

  it("keeps header extras in the header's own flow beside the title, never over the side panel", () => {
    const extras = cssRule(".nxw-hdr-extras");

    expect(css).not.toMatch(/\.nxw-hdr-extras\s*\{[^}]*position:\s*absolute/);
    expect(extras).toMatch(/order:\s*-1/);
    expect(extras).toMatch(/white-space:\s*nowrap/);
    expect(cssRule(".lens-app-header .lens-header-right-zone > .nxw-hdr-extras")).toMatch(/pointer-events:\s*none/);
  });

  it("bounds the Nexus chooser columns and keeps the DM button visible beside long agent names", () => {
    expect(cssRule(".nx-chat-chooser-body")).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)/);
    expect(cssRule(".nx-chat-chooser-section")).toMatch(/min-width:\s*0/);
    expect(cssRule(".nx-chat-choice-list")).toMatch(/min-width:\s*0/);
    expect(cssRule(".nx-chat-choice-row")).toMatch(/width:\s*100%/);
    const choiceInRow = cssRule(".nx-chat-choice-row .nx-chat-choice");
    expect(choiceInRow).toMatch(/flex:\s*1 1 0%/);
    expect(choiceInRow).toMatch(/width:\s*auto/);
    expect(choiceInRow).toMatch(/min-width:\s*0/);
    expect(cssRule(".nx-chat-choice-dm")).toMatch(/flex:\s*none/);
  });
});

describe("rail usage strip", () => {
  it("matches the usage strip design: 6px meter gap, one 3px track, quiet marks, dashed signed-out track", () => {
    expect(cssRule(".lens-nexus-usage-strip .lens-rl-usage:not(.is-empty)")).toMatch(/column-gap:\s*6px/);
    expect(cssRule(".lens-nexus-usage-strip .usage-allowance-tracks[data-rail]")).toMatch(/height:\s*3px/);
    expect(cssRule(".lens-nexus-usage-strip .usage-allowance-tracks[data-rail][data-overlap] .usage-allowance-layer[data-series]"))
      .toMatch(/inset-block:\s*0/);
    expect(cssRule(".lens-nexus-usage-strip .lens-rl-meter-mark")).toMatch(/opacity:\s*\.78/);
    expect(cssRule('.lens-nexus-usage-strip .lens-rl-meter[data-unavailable="true"] .lens-rl-meter-mark')).toMatch(/opacity:\s*\.38/);
    const empty = cssRule(".lens-nexus-usage-strip .usage-allowance-tracks[data-rail][data-empty]");
    expect(empty).toMatch(/border:\s*0/);
    expect(empty).toMatch(/repeating-linear-gradient/);
  });
});
