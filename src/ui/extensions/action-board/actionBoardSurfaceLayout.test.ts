import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./action-board.css", import.meta.url), "utf8");

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "s"));
  return match?.[1] ?? "";
}

describe("Action Board surface layout", () => {
  it("anchors the new-action controls in the board flow", () => {
    expect(cssRule(".lens-board-fab-layer")).not.toMatch(
      /position:\s*absolute/,
    );
    expect(cssRule(".lens-board-aided-layer")).not.toMatch(
      /position:\s*absolute/,
    );
  });
});
