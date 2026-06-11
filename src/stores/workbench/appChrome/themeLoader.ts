import { useCallback, useEffect, useState } from "react";
import { useLensRuntime } from "@/runtime";
import type { SnippetMeta, ThemeMeta } from "@/runtime/implementations/tauriDomains";

// Obsidian-style theme/snippet loader. CSS from <config>/themes and
// <config>/snippets is injected into the lens-theme / lens-user cascade
// layers — declared last in src/app/styles.css, so themes override
// everything shipped without !important.

const STORAGE_KEY = "lens.theme.v1";
const THEME_STYLE_ID = "lens-theme-css";
const USER_STYLE_ID = "lens-user-css";

type ThemeSelection = {
  themeId: string | null;
  snippets: string[];
};

function readSelection(): ThemeSelection {
  if (typeof window === "undefined") return { themeId: null, snippets: [] };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { themeId: null, snippets: [] };
    const parsed = JSON.parse(raw) as Partial<ThemeSelection>;
    return {
      themeId: typeof parsed.themeId === "string" ? parsed.themeId : null,
      snippets: Array.isArray(parsed.snippets)
        ? parsed.snippets.filter((item): item is string => typeof item === "string")
        : [],
    };
  } catch {
    return { themeId: null, snippets: [] };
  }
}

function writeSelection(selection: ThemeSelection) {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(selection));
  } catch {
    // quota failures are non-fatal; the theme just won't persist
  }
}

function setInjectedCss(styleId: string, layer: string, css: string | null) {
  if (typeof document === "undefined") return;
  let node = document.getElementById(styleId) as HTMLStyleElement | null;
  if (!css) {
    node?.remove();
    return;
  }
  if (!node) {
    node = document.createElement("style");
    node.id = styleId;
    document.head.appendChild(node);
  }
  // Wrapping in the layer keeps theme CSS above shipped styles but below
  // user snippets, with zero specificity games.
  node.textContent = `@layer ${layer} {\n${css}\n}`;
}

export function useThemeLoader() {
  const runtime = useLensRuntime();
  const [themes, setThemes] = useState<ThemeMeta[]>([]);
  const [snippets, setSnippets] = useState<SnippetMeta[]>([]);
  const [root, setRoot] = useState<string | null>(null);
  const [selection, setSelection] = useState<ThemeSelection>(readSelection);
  const [error, setError] = useState<string | null>(null);

  const applySelection = useCallback(
    async (next: ThemeSelection) => {
      setSelection(next);
      writeSelection(next);
      setError(null);
      try {
        if (next.themeId) {
          const css = await runtime.themes.readThemeCss(next.themeId);
          setInjectedCss(THEME_STYLE_ID, "lens-theme", css);
        } else {
          setInjectedCss(THEME_STYLE_ID, "lens-theme", null);
        }
        if (next.snippets.length > 0) {
          const chunks = await Promise.all(
            next.snippets.map(async (id) => {
              const css = await runtime.themes.readSnippetCss(id);
              return `/* snippet: ${id} */\n${css}`;
            }),
          );
          setInjectedCss(USER_STYLE_ID, "lens-user", chunks.join("\n\n"));
        } else {
          setInjectedCss(USER_STYLE_ID, "lens-user", null);
        }
      } catch (e) {
        setError(String(e));
      }
    },
    [runtime],
  );

  const reload = useCallback(async () => {
    setError(null);
    try {
      const listed = await runtime.themes.list();
      setThemes(listed.themes);
      setSnippets(listed.snippets);
      setRoot(listed.root);
      const current = readSelection();
      // Drop selections whose files disappeared, then re-apply.
      const themeIds = new Set(listed.themes.map((theme) => theme.id));
      const snippetIds = new Set(listed.snippets.map((snippet) => snippet.id));
      await applySelection({
        themeId:
          current.themeId && themeIds.has(current.themeId)
            ? current.themeId
            : null,
        snippets: current.snippets.filter((id) => snippetIds.has(id)),
      });
    } catch (e) {
      setError(String(e));
    }
  }, [applySelection, runtime]);

  const selectTheme = useCallback(
    (themeId: string | null) => {
      void applySelection({ ...readSelection(), themeId });
    },
    [applySelection],
  );

  const toggleSnippet = useCallback(
    (snippetId: string, enabled: boolean) => {
      const current = readSelection();
      const set = new Set(current.snippets);
      if (enabled) set.add(snippetId);
      else set.delete(snippetId);
      void applySelection({ ...current, snippets: [...set] });
    },
    [applySelection],
  );

  const openFolder = useCallback(() => {
    void runtime.themes.openFolder().catch((e) => setError(String(e)));
  }, [runtime]);

  return {
    themes,
    snippets,
    root,
    error,
    activeThemeId: selection.themeId,
    enabledSnippets: selection.snippets,
    selectTheme,
    toggleSnippet,
    reload,
    openFolder,
  };
}

// Re-read the persisted selection from disk state and re-inject. Shared by
// the boot hook and the palette's "Reload themes" command.
export async function reapplyPersistedTheme(
  themesRuntime: Pick<
    ReturnType<typeof useLensRuntime>["themes"],
    "readThemeCss" | "readSnippetCss"
  >,
): Promise<void> {
  const persisted = readSelection();
  if (persisted.themeId) {
    const css = await themesRuntime.readThemeCss(persisted.themeId);
    setInjectedCss(THEME_STYLE_ID, "lens-theme", css);
  } else {
    setInjectedCss(THEME_STYLE_ID, "lens-theme", null);
  }
  if (persisted.snippets.length > 0) {
    const chunks = await Promise.all(
      persisted.snippets.map(async (id) => {
        const css = await themesRuntime.readSnippetCss(id);
        return `/* snippet: ${id} */\n${css}`;
      }),
    );
    setInjectedCss(USER_STYLE_ID, "lens-user", chunks.join("\n\n"));
  } else {
    setInjectedCss(USER_STYLE_ID, "lens-user", null);
  }
}

// Boot-time application of the persisted selection, without the listing UI.
export function useApplyPersistedTheme() {
  const runtime = useLensRuntime();
  useEffect(() => {
    const persisted = readSelection();
    if (!persisted.themeId && persisted.snippets.length === 0) return;
    void reapplyPersistedTheme(runtime.themes).catch(() => {
      // Missing files at boot are non-fatal; settings shows the error
      // on the next explicit reload.
    });
  }, [runtime]);
}
