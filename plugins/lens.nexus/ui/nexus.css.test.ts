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

describe("Agents and threads widget", () => {
  it("stacks its sections until the widget itself has room for two columns", () => {
    expect(cssRule(".nx-project")).toMatch(/container:\s*nexus-project\s*\/\s*inline-size/);
    expect(cssRule(".nx-project-columns")).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    expect(css).toMatch(
      /@container nexus-project \(min-width: 32rem\)\s*\{\s*\.nx-project-columns\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\) minmax\(0, 1fr\)/,
    );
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

  it("centers header extras while passing pointer events through", () => {
    const rule = cssRule(".lens-app-header .nxw-hdr-extras");

    expect(rule).toMatch(/position:\s*absolute/);
    expect(rule).toMatch(/left:\s*50%/);
    expect(rule).toMatch(/pointer-events:\s*none/);
  });
});
