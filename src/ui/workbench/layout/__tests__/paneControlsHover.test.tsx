// @vitest-environment jsdom
/**
 * Pane control row (split right, split down, maximize, float, detach, close)
 * shows only on hover (Owner 2026-11-25: "these are good to have, but I think
 * this should only be seen on hover").
 *
 * jsdom cannot compute :hover, so the reveal conditions are pinned on the
 * shipped stylesheet and the markup they rely on is pinned on the rendered
 * TileFrame. tests/browser/pane-controls-hover.mjs proves the same rules in
 * Chromium (computed opacity, no layout shift, clickable when shown).
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";
import { TileFrame } from "../TileFrame";

const css = readFileSync(resolve(__dirname, "../tiling.css"), "utf8");
const root = postcss.parse(css);

type FoundRule = { selectors: string[]; decls: Map<string, string>; media: string | null };

function rules(): FoundRule[] {
  const found: FoundRule[] = [];
  root.walkRules((rule: Rule) => {
    const parent = rule.parent;
    const media =
      parent && parent.type === "atrule" && (parent as { name?: string }).name === "media"
        ? String((parent as { params?: string }).params)
        : null;
    const decls = new Map<string, string>();
    rule.walkDecls((decl) => {
      decls.set(decl.prop, decl.value);
    });
    found.push({ selectors: rule.selectors.map((s) => s.replace(/\s+/g, " ").trim()), decls, media });
  });
  return found;
}

const ROW = ".lens-tile-frame-actions";
const BUTTON = ".lens-tile-frame-action";

/** Rules (outside media queries unless asked) that make the row or its buttons opaque. */
function revealSelectors(media: RegExp | null = null): string[] {
  return rules()
    .filter((r) => (media ? r.media !== null && media.test(r.media) : r.media === null))
    .filter((r) => r.decls.get("opacity") === "1")
    .flatMap((r) => r.selectors)
    .filter((s) => s.includes(ROW) || s.includes(BUTTON));
}

function makeSurface(overrides: Partial<SurfaceInstance> = {}): SurfaceInstance {
  return {
    id: "s1",
    kind: "chat",
    title: "Chat",
    closePolicy: "close",
    regionAffinity: "main",
    ...overrides,
  } as SurfaceInstance;
}

function renderFrame(active: boolean) {
  return render(
    <TileFrame
      surface={makeSurface()}
      active={active}
      regionId="main"
      onFocus={() => {}}
      onClose={() => {}}
      onSplit={() => {}}
      onMaximize={() => {}}
      onFloat={() => {}}
      onDetach={() => {}}
    >
      <div>body</div>
    </TileFrame>,
  );
}

describe("pane control row: hidden at rest", () => {
  it("the row itself is transparent at rest and fades in about 120ms", () => {
    const base = rules().find((r) => r.media === null && r.selectors.includes(ROW));
    expect(base?.decls.get("opacity")).toBe("0");
    expect(base?.decls.get("transition") ?? "").toMatch(/opacity\s+120ms/);
  });

  it("the active (focused) pane does not show the row at rest", () => {
    for (const selector of revealSelectors()) {
      expect(selector, selector).not.toMatch(/\.lens-tile-frame-active/);
    }
  });

  it("hiding keeps the row in layout and in the tab order (opacity only)", () => {
    for (const r of rules()) {
      if (!r.selectors.some((s) => s.endsWith(ROW) || s.endsWith(BUTTON))) continue;
      expect(r.decls.get("visibility"), r.selectors.join(",")).toBeUndefined();
      expect(r.decls.get("display") ?? "", r.selectors.join(",")).not.toBe("none");
    }
  });
});

describe("pane control row: revealed", () => {
  it("on pointer hover anywhere over the pane, header strip included", () => {
    expect(revealSelectors()).toContain(
      ".lens-tile-frame:hover > .lens-tile-frame-chrome > .lens-tile-frame-actions",
    );
  });

  it("while a control in it has keyboard focus", () => {
    expect(revealSelectors()).toContain(".lens-tile-frame-actions:has(:focus-visible)");
  });

  it("while one of its menus is open", () => {
    expect(revealSelectors()).toContain(
      '.lens-tile-frame-actions:has([aria-expanded="true"], [data-state="open"])',
    );
  });

  it("always on a coarse pointer (touch)", () => {
    expect(revealSelectors(/pointer:\s*coarse/)).toContain(ROW);
    expect(revealSelectors(/hover:\s*none/)).toContain(ROW);
  });

  it("without the fade under reduced motion", () => {
    const reduced = rules().find(
      (r) => r.media !== null && /prefers-reduced-motion:\s*reduce/.test(r.media) && r.selectors.includes(ROW),
    );
    expect(reduced?.decls.get("transition")).toBe("none");
  });
});

describe("pane control row: markup the rules rely on", () => {
  it("renders the row as a direct child of the frame's header strip", () => {
    const { container } = renderFrame(true);
    const row = container.querySelector(
      ".lens-tile-frame > .lens-tile-frame-chrome > .lens-tile-frame-actions",
    );
    expect(row).not.toBeNull();
  });

  it("keeps keyboard order: split right, split down, maximize, float, detach, close", () => {
    const { container } = renderFrame(false);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(`${ROW} button`)];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Split right",
      "Split down",
      "Maximize Chat",
      "Float Chat",
      "Detach Chat to a window",
      "Close Chat",
    ]);
    for (const button of buttons) {
      expect(button.tabIndex).toBe(0);
      expect(button.hasAttribute("hidden")).toBe(false);
      expect(button.closest("[inert], [aria-hidden='true']")).toBeNull();
    }
  });
});
