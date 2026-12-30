import { useCallback, useEffect, useState } from "react";
import { useLensRuntime } from "@/runtime";
import { injectCascadeLayerCss } from "@/lib/cascadeCss";
import { loadThemeViews, wearTheme, type ThemeViews } from "@/ui/theme-views/themeViews";
import {
  onThemingChangedElsewhere,
  readThemingRecord,
  writeThemingSelection,
  type ThemingSelection,
} from "@/lib/themingStore";
import type {
  SnippetMeta,
  ThemeMeta,
  ThemePresetMeta,
} from "@/runtime/implementations/tauriDomains";

// Obsidian-style theme/snippet loader. CSS from <config>/themes and
// <config>/snippets is injected into the lens-theme / lens-user cascade
// layers — declared last in src/app/styles.css, so themes override
// everything shipped without !important.

const THEME_STYLE_ID = "lens-theme-css";
const USER_STYLE_ID = "lens-user-css";

type ThemeSelection = ThemingSelection;

// Selection persists in the unified theming record (themingStore.ts) —
// one read rebuilds theme + snippets + appearance on cold boot.
function readSelection(): ThemeSelection {
  const record = readThemingRecord();
  return { themeId: record.themeId, snippets: record.snippets };
}

const writeSelection = writeThemingSelection;

const setInjectedCss = injectCascadeLayerCss;

export function useThemeLoader() {
  const runtime = useLensRuntime();
  const [themes, setThemes] = useState<ThemeMeta[]>([]);
  const [snippets, setSnippets] = useState<SnippetMeta[]>([]);
  const [presets, setPresets] = useState<ThemePresetMeta[]>([]);
  const [root, setRoot] = useState<string | null>(null);
  const [selection, setSelection] = useState<ThemeSelection>(readSelection);
  const [error, setError] = useState<string | null>(null);

  const applySelection = useCallback(
    async (next: ThemeSelection) => {
      setSelection(next);
      writeSelection(next);
      setError(null);
      try {
        await applyThemeAssets(runtime.themes, next);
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
      setPresets(listed.presets ?? []);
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

  const allowViews = useCallback(
    async (asked: NonNullable<ThemeViews["asks"]>) => {
      try {
        await runtime.themes.allowViews(asked.id, asked.installation);
        await reload();
      } catch (e) {
        setError(String(e));
      }
    },
    [reload, runtime],
  );

  const openFolder = useCallback(() => {
    void runtime.themes.openFolder().catch((e) => setError(String(e)));
  }, [runtime]);

  return {
    themes,
    snippets,
    presets,
    root,
    error,
    activeThemeId: selection.themeId,
    enabledSnippets: selection.snippets,
    selectTheme,
    toggleSnippet,
    reload,
    allowViews,
    openFolder,
  };
}

// Re-read the persisted selection from disk state and re-inject. Shared by
// the boot hook and the palette's "Reload themes" command.
export function reapplyPersistedTheme(themesRuntime: ThemeReader): Promise<void> {
  return applyThemeAssets(themesRuntime, readSelection());
}

type ThemeReader = Pick<
  ReturnType<typeof useLensRuntime>["themes"],
  "readThemeCss" | "readSnippetCss" | "list" | "readThemeView"
>;

// Boot, settings and palette reload all write to the same document. A slow
// read must never reinstate a theme after a newer choice (including Void).
let revision = 0;
export async function applyThemeAssets(reader: ThemeReader, selection: ThemeSelection) {
  const request = ++revision;
  const { themeId, snippets } = selection;
  wearTheme(themeId);
  try {
    const css = themeId ? await reader.readThemeCss(themeId) : null;
    if (request !== revision) return;
    setInjectedCss(THEME_STYLE_ID, "lens-theme", css);
    if (typeof document !== "undefined") {
      const root = document.documentElement;
      if (css && themeId) root.dataset.lensTheme = themeId;
      else delete root.dataset.lensTheme;
    }
    void loadThemeViews(reader, css && themeId ? themeId : null, () => void reapplyPersistedTheme(reader).catch(() => {}));
    const chunks = await Promise.all(snippets.map(id => reader.readSnippetCss(id)));
    if (request === revision) {
      setInjectedCss(USER_STYLE_ID, "lens-user", chunks.join("\n\n") || null);
    }
  } catch (error) {
    if (request === revision) throw error;
  }
}

// Boot-time application of the persisted selection, without the listing UI.
export function useApplyPersistedTheme() {
  const runtime = useLensRuntime();
  useEffect(() => {
    const apply = () => void reapplyPersistedTheme(runtime.themes).catch(() => {
      // Missing files at boot are non-fatal; settings shows the error
      // on the next explicit reload.
    });
    let worn = JSON.stringify(readSelection());
    if (readSelection().themeId || readSelection().snippets.length) apply();
    return onThemingChangedElsewhere(() => {
      const chosen = JSON.stringify(readSelection());
      if (chosen === worn) return;
      worn = chosen;
      apply();
    });
  }, [runtime]);
}
