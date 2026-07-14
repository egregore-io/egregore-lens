// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import CodeMirrorViewer from "./CodeMirrorViewer";

describe("CodeMirrorViewer theme contract", () => {
  beforeAll(() => {
    Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.theme;
  });

  it("uses the shared Lens syntax palette and follows appearance mode", async () => {
    document.documentElement.dataset.theme = "light";
    const { container } = render(
      <CodeMirrorViewer
        contents={'// note\nconst enabled = true;\nconst label = "Lens";'}
        path="/repo/theme.ts"
      />,
    );

    await waitFor(() => {
      expect(container.querySelector(".cm-content")?.textContent).toContain(
        "enabled",
      );
    });

    expect(ruleForText(container, "// note")).toContain(
      "var(--lens-syntax-comment)",
    );
    expect(ruleForText(container, "const")).toContain(
      "var(--lens-syntax-keyword)",
    );
    expect(ruleForText(container, "true")).toContain(
      "var(--lens-syntax-const)",
    );
    expect(ruleForText(container, '"Lens"')).toContain(
      "var(--lens-syntax-string)",
    );
    const lightClasses = container.querySelector(".cm-editor")?.className;

    document.documentElement.dataset.theme = "dark";
    await waitFor(() => {
      expect(container.querySelector(".cm-editor")?.className).not.toBe(
        lightClasses,
      );
    });
  });
});

function ruleForText(container: HTMLElement, text: string): string {
  const span = Array.from(container.querySelectorAll<HTMLElement>(".cm-content span"))
    .find((candidate) => candidate.textContent === text);
  if (!span) throw new Error(`Missing CodeMirror token: ${text}`);
  const classNames = Array.from(span.classList);
  for (const sheet of Array.from(document.styleSheets)) {
    for (const rule of Array.from(sheet.cssRules)) {
      const cssText = rule.cssText ?? "";
      if (classNames.some((className) => cssText.includes(`.${className}`))) {
        return cssText;
      }
    }
  }
  throw new Error(`Missing CodeMirror style rule for: ${text}`);
}
