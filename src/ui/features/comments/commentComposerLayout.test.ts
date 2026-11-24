// Board follow-up (live check 2026-11-24): in a narrow board card the
// discussion composer's "Send to pm-agent" wrapped to three lines and the
// recipient control shrank to "p.". The row wraps instead: the Send button
// keeps its label on one line and the recipient control moves to the next.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("./comment-threads.css", import.meta.url), "utf8");

function cssRule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`^[ \t]*${escaped}\\s*\\{([^}]*)\\}`, "ms"));
  return match?.[1] ?? "";
}

it("the composer row wraps rather than squeezing its controls", () => {
  expect(cssRule(".lens-comments-composer-row")).toMatch(/flex-wrap:\s*wrap/);
});

it("the Send button keeps its label on one line", () => {
  expect(cssRule(".lens-comments-composer-row > button")).toMatch(/white-space:\s*nowrap/);
  expect(cssRule(".lens-comments-composer-row > button")).toMatch(/flex-shrink:\s*0/);
});
