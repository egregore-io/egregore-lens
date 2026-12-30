import { useSyncExternalStore } from "react";
import { onFileChange } from "@/lib/fileChanges";
import type { ThemeMeta } from "@/runtime/implementations/tauriDomains";
import type { LensThemesRuntime } from "@/runtime/LensRuntimeContract";
import type { View } from "./lens";
import { fileOf, Outdated } from "./themeFiles";
import { SHIPPED_VIEWS } from "@/themes/views";

/** Every place that a theme can draw itself. A new one is added here together with the place that asks for it. */
export const PLACES = ["peek.ticket", "peek.agent", "peek.channel", "peek.decision", "peek.file", "board", "picture", "projects", "project.overview", "ticket", "threads", "pages", "agents", "chat.beside", "start", "window"] as const;
export type Place = (typeof PLACES)[number];

export type ThemeViews = Readonly<{
  views: Partial<Record<Place, View>>;
  /** What could not be drawn, in words for the person. Lens draws these places itself. */
  faults: readonly string[];
  /** A theme that brings views and has not been allowed to use them. */
  asks: Readonly<{ id: string; name: string; installation: string }> | null;
}>;

const NONE: ThemeViews = { views: {}, faults: [], asks: null };
const listeners = new Set<() => void>();
let now = NONE;
let worn: string | null = null;
let turn = 0;
let unwatch: (() => void)[] = [];

function set(next: ThemeViews) {
  if (next === now) return;
  now = next;
  if (typeof document !== "undefined") document.documentElement.toggleAttribute("data-lens-pictures", Boolean(next.views.picture));
  listeners.forEach((tell) => tell());
}
const subscribe = (tell: () => void) => { listeners.add(tell); return () => void listeners.delete(tell); };
const words = (error: unknown) => error instanceof Error ? error.message : String(error);
const stopWatching = () => { unwatch.forEach((stop) => stop()); unwatch = []; };

/**
 * Called first when a theme is put on, before anything of it is read: whatever is still loading stops here.
 * The views of another theme go at once. Those of the same one stay until its files have been read again.
 */
export function wearTheme(id: string | null) {
  turn++;
  if (id === worn) return;
  worn = id;
  stopWatching();
  set(NONE);
}

/** The theme, then the one it builds on, and so on. */
function lineOf(id: string, themes: readonly ThemeMeta[]): ThemeMeta[] {
  const line: ThemeMeta[] = [];
  for (let next = themes.find((theme) => theme.id === id); next && !line.includes(next);) {
    line.push(next);
    const below = next.builds_on;
    next = themes.find((theme) => theme.id === below);
  }
  return line;
}

/**
 * Reads the views of the theme that is on. What it does not bring comes from the one it builds on, and in the end from Lens.
 * The files of a theme from the person's own folder are watched: `changed` is told when one of them is saved.
 */
export async function loadThemeViews(runtime: Pick<LensThemesRuntime, "list" | "readThemeView">, id: string | null, changed?: () => void): Promise<void> {
  wearTheme(id);
  const mine = turn;
  const stillWanted = () => { if (mine !== turn) throw new Outdated(); };
  if (!id) return;
  const views: ThemeViews["views"] = {};
  const faults: string[] = [];
  let asks: ThemeViews["asks"] = null;
  const watches = new Map<string, () => void>();
  const watch = (theme: ThemeMeta, file: string) => {
    const path = `${theme.folder}/${file}`;
    if (changed && theme.folder && !watches.has(path)) watches.set(path, onFileChange(path, changed));
  };
  try {
    const line = lineOf(id, (await runtime.list()).themes);
    stillWanted();
    for (const theme of line) {
      for (const file of ["theme.json", "manifest.json", "theme.css"]) watch(theme, file);
      // A theme that comes with Lens brings its views ready made. They are used in the same way as everybody else's.
      if (theme.installation === "shipped") {
        for (const [place, bring] of Object.entries(SHIPPED_VIEWS[theme.id] ?? {}) as [Place, () => Promise<View>][]) {
          if (!views[place]) views[place] = await bring();
          stillWanted();
        }
      }
      const brings = Object.entries(theme.views ?? {});
      if (!brings.length) continue;
      if (!theme.allowed) { asks ??= { id: theme.id, name: theme.name, installation: theme.installation ?? "" }; continue; }
      const read = async (file: string) => {
        stillWanted();
        // Refused for a file outside of the theme, so only its own files are ever watched.
        const source = await runtime.readThemeView(theme.id, file, theme.installation ?? "");
        stillWanted();
        watch(theme, file);
        return source;
      };
      const { compileView } = await import("./compileView");
      stillWanted();
      await Promise.all(brings.map(async ([place, name]) => {
        if (!(PLACES as readonly string[]).includes(place)) { faults.push(`${theme.name}: Lens has no place called ${place}.`); return; }
        if (views[place as Place]) return;
        try { views[place as Place] = await compileView(fileOf("", name), read, stillWanted); }
        catch (error) { if (error instanceof Outdated) throw error; faults.push(`${theme.name}, ${name}: ${words(error)}`); }
      }));
    }
    stillWanted();
  } catch (error) {
    if (mine !== turn) { watches.forEach((stop) => stop()); return; }
    faults.push(words(error));
  }
  stopWatching();
  unwatch = [...watches.values()];
  set(!Object.keys(views).length && !faults.length && !asks ? NONE : { views, faults, asks });
}

/** A view that broke while it was drawn. Lens draws the place itself: a picture only there, everything else until the theme is loaded again. */
export function viewBroke(place: Place, view: View, error: unknown) {
  if (now.views[place] !== view) return;
  // There are many pictures in many places: one that cannot be drawn does not take the others along.
  if (place === "picture") {
    const fault = `${place}: ${words(error)}`;
    if (!now.faults.includes(fault)) set({ ...now, faults: [...now.faults, fault] });
    return;
  }
  const { [place]: _, ...views } = now.views;
  set({ ...now, views, faults: [...now.faults, `${place}: ${words(error)}`] });
}

export const useThemeViews = (): ThemeViews => useSyncExternalStore(subscribe, () => now, () => NONE);
