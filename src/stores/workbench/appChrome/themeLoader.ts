import { useCallback, useEffect, useState } from "react";
import { useLensRuntime } from "@/runtime";
import { injectCascadeLayerCss } from "@/lib/cascadeCss";
import { wearChosenFonts, wearFont, wearFonts } from "@/lib/theme/fonts";
import { wearLook } from "@/lib/theme/wornLook";
import { NOW_PALETTES } from "@/themes/before";
import { loadThemeViews, wearTheme, type ThemeViews } from "@/ui/theme-views/themeViews";
import {
  onThemingChangedElsewhere,
  readThemingRecord,
  writeThemingSelection,
  type ThemingSelection,
} from "@/lib/themingStore";
import type {
  FontMeta,
  PaletteMeta,
  SnippetMeta,
  ThemeMeta,
  ThemePresetMeta,
} from "@/runtime/implementations/tauriDomains";

// Obsidian-style theme/snippet loader. CSS from <config>/themes and
// <config>/snippets is injected into the lens-theme / lens-user cascade
// layers — declared last in src/app/styles.css, so themes override
// everything shipped without !important.

const USER_STYLE_ID = "lens-user-css";

type ThemeSelection = ThemingSelection;

// Selection persists in the unified theming record (themingStore.ts) —
// one read rebuilds theme + snippets + appearance on cold boot.
function readSelection(): ThemeSelection {
  const record = readThemingRecord();
  return { themeId: record.themeId, palette: record.palette, snippets: record.snippets };
}

const writeSelection = writeThemingSelection;
const asText = ({ themeId, palette, snippets }: ThemeSelection) => JSON.stringify([themeId, palette, snippets]);
/** What this window was last asked to wear, by whom ever. */
let asked: string | null = null;

const setInjectedCss = injectCascadeLayerCss;

export function useThemeLoader() {
  const runtime = useLensRuntime();
  const [themes, setThemes] = useState<ThemeMeta[]>([]);
  const [snippets, setSnippets] = useState<SnippetMeta[]>([]);
  const [presets, setPresets] = useState<ThemePresetMeta[]>([]);
  const [palettes, setPalettes] = useState<PaletteMeta[]>([]);
  const [fonts, setFonts] = useState<FontMeta[]>([]);
  const [root, setRoot] = useState<string | null>(null);
  const [selection, setSelection] = useState<ThemeSelection>(readSelection);
  const [error, setError] = useState<string | null>(null);

  // Another window chose something else: the choices that stand open here show it.
  useEffect(() => onThemingChangedElsewhere(() => {
    const chosen = readSelection();
    setSelection((shown) => asText(shown) === asText(chosen) ? shown : chosen);
  }), []);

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
      setPalettes(listed.palettes ?? []);
      setFonts(listed.fonts ?? []);
      void wearFonts(runtime.themes, listed.fonts ?? []);
      setRoot(listed.root);
      const current = readSelection();
      // Drop selections whose files disappeared, then re-apply.
      const themeIds = new Set(listed.themes.map((theme) => theme.id));
      const paletteIds = new Set((listed.palettes ?? []).map((palette) => palette.id));
      const gone = current.themeId !== null && !themeIds.has(current.themeId);
      const snippetIds = new Set(listed.snippets.map((snippet) => snippet.id));
      await applySelection({
        themeId:
          current.themeId && themeIds.has(current.themeId)
            ? current.themeId
            : null,
        palette: current.palette && paletteIds.has(current.palette) ? current.palette : gone ? NOW_PALETTES[current.themeId!] ?? null : null,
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

  const selectPalette = useCallback(
    (palette: string | null) => {
      void applySelection({ ...readSelection(), palette });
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

  /** Keeps a font file of the person, and says what it is called. Fails when the file is no font. */
  const addFont = useCallback(
    async (file: File): Promise<FontMeta> => {
      const content = await file.arrayBuffer();
      await new FontFace("lens-trial", content.slice(0)).load();
      const url = await new Promise<string>((done, failed) => {
        const reader = new FileReader();
        reader.onload = () => done(String(reader.result));
        reader.onerror = () => failed(reader.error);
        reader.readAsDataURL(file);
      });
      const made = await runtime.themes.addFont(file.name, url.slice(url.indexOf(",") + 1));
      await wearFont(made.name, content);
      setFonts((now) => [...now.filter(({ id }) => id !== made.id), made].sort((a, b) => a.name.localeCompare(b.name, "en")));
      return made;
    },
    [runtime],
  );

  const openFolder = useCallback(() => {
    void runtime.themes.openFolder().catch((e) => setError(String(e)));
  }, [runtime]);

  return {
    themes,
    snippets,
    presets,
    palettes,
    fonts,
    root,
    error,
    activeThemeId: selection.themeId,
    activePalette: selection.palette,
    enabledSnippets: selection.snippets,
    selectTheme,
    selectPalette,
    toggleSnippet,
    reload,
    allowViews,
    addFont,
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
  "readThemeLook" | "readSnippetCss" | "list" | "readThemeView"
>;

// Boot, settings and palette reload all write to the same document. A slow
// read must never reinstate a theme after a newer choice (including Void).
let revision = 0;
export async function applyThemeAssets(reader: ThemeReader, selection: ThemeSelection) {
  const request = ++revision;
  asked = asText(selection);
  const { themeId, palette, snippets } = selection;
  wearTheme(themeId);
  try {
    const look = themeId || palette ? await reader.readThemeLook(themeId, palette) : null;
    if (request !== revision) return;
    wearLook(look);
    if (typeof document !== "undefined") {
      const root = document.documentElement;
      if (themeId) root.dataset.lensTheme = themeId;
      else delete root.dataset.lensTheme;
    }
    void loadThemeViews(reader, themeId, () => void reapplyPersistedTheme(reader).catch(() => {}));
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
    const wearTheirFonts = () => {
      const { uiFont, codeFont } = readThemingRecord().appearance;
      void wearChosenFonts(runtime.themes, [uiFont, codeFont]).catch(() => {});
    };
    wearTheirFonts();
    const { themeId, palette, snippets } = readSelection();
    if (themeId || palette || snippets.length) apply(); else asked = asText(readSelection());
    return onThemingChangedElsewhere(() => {
      wearTheirFonts();
      if (asText(readSelection()) !== asked) apply();
    });
  }, [runtime]);
}
