// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorLanguage } from "./core/types";

const languageHarness = vi.hoisted(() => ({
  calls: [] as EditorLanguage[],
  gates: new Map<EditorLanguage, Promise<void>>(),
  failures: new Map<EditorLanguage, Error>(),
}));

vi.mock("./core/language", async (importOriginal) => {
  const original = await importOriginal<typeof import("./core/language")>();
  return {
    ...original,
    loadLanguageSupport: async (language: EditorLanguage): Promise<Extension | null> => {
      languageHarness.calls.push(language);
      const gate = languageHarness.gates.get(language);
      if (gate) await gate;
      const failure = languageHarness.failures.get(language);
      if (failure) throw failure;
      return original.loadLanguageSupport(language);
    },
  };
});

import CodeMirrorViewer from "./CodeMirrorViewer";
import { createEditorDocument } from "./core/document";
import { resetLanguageCacheForTesting } from "./core/language";

function createGate(language: EditorLanguage): () => Promise<void> {
  let release = () => {};
  languageHarness.gates.set(
    language,
    new Promise<void>((resolve) => {
      release = resolve;
    }),
  );
  return async () => {
    await act(async () => {
      release();
      await new Promise((r) => setTimeout(r, 0));
    });
  };
}

function viewOf(root: HTMLElement): EditorView {
  return EditorView.findFromDOM(root.querySelector(".cm-editor") as HTMLElement)!;
}

function ruleForText(container: HTMLElement, text: string): string | null {
  const span = Array.from(container.querySelectorAll<HTMLElement>(".cm-content span")).find(
    (candidate) => candidate.textContent === text,
  );
  if (!span) return null;
  const classNames = Array.from(span.classList);
  for (const sheet of Array.from(document.styleSheets)) {
    for (const rule of Array.from(sheet.cssRules)) {
      const cssText = rule.cssText ?? "";
      if (classNames.some((className) => cssText.includes(`.${className}`))) {
        return cssText;
      }
    }
  }
  return null;
}

beforeAll(() => {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () =>
    ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as DOMRect;
});

beforeEach(() => {
  languageHarness.calls.length = 0;
  languageHarness.gates.clear();
  languageHarness.failures.clear();
  resetLanguageCacheForTesting();
});

afterEach(() => {
  cleanup();
  resetLanguageCacheForTesting();
});

describe("CodeMirrorViewer lazy syntax highlighting", () => {
  const languageSamples: ReadonlyArray<{
    path: string;
    language: EditorLanguage;
    contents: string;
    token: string;
    cssVar: string;
  }> = [
    {
      path: "/repo/main.rs",
      language: "rust",
      contents: 'pub fn hello() -> usize {\n  42\n}',
      token: "pub",
      cssVar: "var(--lens-syntax-keyword)",
    },
    {
      path: "/repo/settings.json",
      language: "json",
      contents: '{\n  "title": "Lens",\n  "ready": true\n}',
      token: '"title"',
      cssVar: "var(--lens-syntax-property)",
    },
    {
      path: "/repo/query.sql",
      language: "sql",
      contents: "-- list users\nSELECT id FROM users WHERE active = TRUE;",
      token: "SELECT",
      cssVar: "var(--lens-syntax-keyword)",
    },
    {
      path: "/repo/Cargo.toml",
      language: "toml",
      contents: '[package]\nname = "lens"\nready = true',
      token: "name",
      cssVar: "var(--lens-syntax-property)",
    },
    {
      path: "/repo/deploy.sh",
      language: "shell",
      contents: '#!/bin/bash\nexport ENV="prod"\necho $ENV',
      token: "export",
      cssVar: "var(--lens-syntax-keyword)",
    },
    {
      path: "/repo/server.go",
      language: "go",
      contents: 'package main\nfunc main() { _ = nil }',
      token: "package",
      cssVar: "var(--lens-syntax-keyword)",
    },
    {
      path: "/repo/config.yaml",
      language: "yaml",
      contents: "# yaml\nservice: lens\nready: true",
      token: "service",
      cssVar: "var(--lens-syntax-property)",
    },
    {
      path: "/repo/layout.css",
      language: "css",
      contents: "/* css */\n.frame { gap: 8px; }",
      token: "/* css */",
      cssVar: "var(--lens-syntax-comment)",
    },
    {
      path: "/repo/theme.scss",
      language: "scss",
      contents: "// SCSS theme\n$accent: blue;\n@mixin pill { color: $accent; }",
      token: "// SCSS theme",
      cssVar: "var(--lens-syntax-comment)",
    },
    {
      path: "/repo/index.html",
      language: "html",
      contents: '<section data-id="1">Hello</section>',
      token: "section",
      cssVar: "var(--lens-syntax-tag)",
    },
  ];

  it.each(languageSamples)(
    "lazily loads $language for $path, highlights tokens with Lens CSS vars, and keeps edit + save intact",
    async ({ path, language, contents, token, cssVar }) => {
      const onChange = vi.fn();
      const onSave = vi.fn();
      const { container } = render(
        <CodeMirrorViewer
          contents={contents}
          editable
          onChange={onChange}
          onSave={onSave}
          path={path}
        />,
      );

      await waitFor(() => {
        expect(ruleForText(container, token)).toContain(cssVar);
      });
      expect(languageHarness.calls).toEqual([language]);

      const view = viewOf(container);
      act(() => {
        view.dispatch({
          changes: { from: view.state.doc.length, insert: "\n" },
          userEvent: "input.type",
        });
      });
      expect(onChange).toHaveBeenCalledWith(`${contents}\n`);
      fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "s", ctrlKey: true });
      expect(onSave).toHaveBeenCalledWith(`${contents}\n`);
    },
  );

  it("resumes shell syntax highlighting cleanly after a quoted heredoc containing apostrophes", async () => {
    const script = [
      "cat <<'EOF'",
      "It's literal text",
      "EOF",
      "export MODE=prod",
      "echo done",
    ].join("\n");
    const { container } = render(<CodeMirrorViewer contents={script} path="/repo/heredoc.sh" />);

    await waitFor(() => {
      expect(ruleForText(container, "export")).toContain("var(--lens-syntax-keyword)");
      expect(ruleForText(container, "echo")).toContain("var(--lens-syntax-function)");
    });
  });

  it("loads no grammar for plain text files and preserves editing and save", async () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    const { container } = render(
      <CodeMirrorViewer
        contents="plain notes"
        editable
        onChange={onChange}
        onSave={onSave}
        path="/repo/notes.txt"
      />,
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(languageHarness.calls).toEqual([]);
    expect(container.querySelector(".cm-content")?.textContent).toContain("plain notes");

    const view = viewOf(container);
    act(() => {
      view.dispatch({ changes: { from: 11, insert: "!" }, userEvent: "input.type" });
    });
    fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledWith("plain notes!");
  });

  it("ignores a stale async grammar when switching rapidly from a.rs to b.sql", async () => {
    const releaseRust = createGate("rust");
    const releaseSql = createGate("sql");

    const { container, rerender } = render(
      <CodeMirrorViewer contents="pub fn stale() {}" path="/repo/a.rs" />,
    );
    expect(languageHarness.calls).toEqual(["rust"]);

    // Switch to b.sql BEFORE rust resolves.
    rerender(
      <CodeMirrorViewer
        contents={"-- active sql\nSELECT id FROM items;"}
        path="/repo/b.sql"
      />,
    );
    expect(languageHarness.calls).toEqual(["rust", "sql"]);

    // Resolve SQL first and verify SQL syntax highlighting applies to b.sql.
    await releaseSql();
    await waitFor(() => {
      expect(ruleForText(container, "-- active sql")).toContain("var(--lens-syntax-comment)");
      expect(ruleForText(container, "SELECT")).toContain("var(--lens-syntax-keyword)");
    });

    // Now resolve the stale Rust promise; it must NOT overwrite SQL or throw on the old view.
    await releaseRust();
    expect(ruleForText(container, "-- active sql")).toContain("var(--lens-syntax-comment)");
    expect(ruleForText(container, "SELECT")).toContain("var(--lens-syntax-keyword)");
  });

  it("ignores a stale async grammar when switching from a.rs to plain text or unmounting", async () => {
    const releaseRust = createGate("rust");

    const { container, rerender, unmount } = render(
      <CodeMirrorViewer contents="pub fn stale() {}" path="/repo/a.rs" />,
    );
    rerender(<CodeMirrorViewer contents="pub fn plain_text() {}" path="/repo/readme.txt" />);

    await releaseRust();
    expect(ruleForText(container, "pub")).toBeNull();
    expect(languageHarness.calls).toEqual(["rust"]);

    // Also verify unmount while a load is pending does not throw when it later settles.
    const releaseGo = createGate("go");
    rerender(<CodeMirrorViewer contents="package main" path="/repo/main.go" />);
    unmount();
    await expect(releaseGo()).resolves.toBeUndefined();
  });

  it("degrades gracefully to plain text when a lazy grammar fails to load", async () => {
    languageHarness.failures.set("rust", new Error("network unavailable"));
    const onSave = vi.fn();
    const { container } = render(
      <CodeMirrorViewer
        contents="fn main() {}"
        editable
        onSave={onSave}
        path="/repo/broken.rs"
      />,
    );

    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(container.querySelector(".cm-content")?.textContent).toContain("fn main()");
    fireEvent.keyDown(container.querySelector(".cm-content")!, { key: "s", ctrlKey: true });
    expect(onSave).toHaveBeenCalledWith("fn main() {}");
  });

  it("does not dispatch onto a disposed EditorDocument when its lazy grammar resolves late", async () => {
    const releaseRust = createGate("rust");
    const doc = createEditorDocument({
      label: "main.rs",
      text: "fn main() {}",
      language: "rust",
    });
    doc.dispose({ unsaved: "consumer-owns" });
    await expect(releaseRust()).resolves.toBeUndefined();
    expect(doc.state().disposed).toBe(true);
  });
});
