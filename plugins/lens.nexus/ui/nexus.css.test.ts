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

describe("agent chat widths", () => {
  it("ends the person's messages at the message box, and leaves answers their wide text", () => {
    const box = cssRule("html:not([data-lens-phone]) .nx-session-chat .lens-composer-auxbar");
    const mine = cssRule("html:not([data-lens-phone]) .nx-session-chat .lens-chat-turn-user");
    // One width for both: the box's, never past the Chat width chosen in Appearance.
    expect(box).toMatch(/max-inline-size: min\(var\(--lens-chat-max-width\), 42rem,/);
    expect(mine).toMatch(/padding-inline-end: max\(0px, \(100% - min\(var\(--lens-chat-max-width\), 42rem\)\) \/ 2\)/);
    expect(cssRule("html:not([data-lens-phone]) .nx-session-chat .lens-copilot__column")).toMatch(/max\(42rem, 26rem \+ 26cqi\)/);
  });
  it("ends them where the text ends in Obsidian Deco", () => {
    expect(cssRule('html[data-lens-theme="obsidian-deco"]:not([data-lens-phone]) .nx-session-chat .lens-chat-turn-user')).toMatch(/padding-inline-end: 0;/);
  });
  it("keeps the box at that width in every design, framed or not", () => {
    expect(css).not.toMatch(/obsidian-deco[^{]*\.lens-composer-auxbar[^}]*max-inline-size/);
    const frame = readFileSync(new URL("../../../src/ui/features/chat/composer/composerFrame.css", import.meta.url), "utf8");
    expect(frame).toMatch(/^  \.lens-composer-auxbar\[data-framed="true"\] \{[^}]*max-width: 42rem;/m);
  });
  it("excludes chat version turns from the horizontal user action basis and wrap rule", () => {
    const actions = cssRule(
      "html:not([data-lens-phone]) .nx-session-chat .lens-chat-user-actions:not(.lens-chat-version .lens-chat-user-actions)",
    );
    const actionRow = cssRule(
      "html:not([data-lens-phone]) .nx-session-chat .lens-chat-user-actions:not(.lens-chat-version .lens-chat-user-actions) .lens-chat-action-row",
    );
    expect(actions).toMatch(/flex:\s*0 0 min\(34%, 10rem\)/);
    expect(actionRow).toMatch(/flex-wrap:\s*wrap/);
    expect(cssRule("html:not([data-lens-phone]) .nx-session-chat .lens-chat-user-actions")).toBe("");
    expect(cssRule("html:not([data-lens-phone]) .nx-session-chat .lens-chat-user-actions .lens-chat-action-row")).toBe("");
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
