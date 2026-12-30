import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { SHIPPED_PALETTES } from "@/palettes";
import { SHIPPED, type ShippedTheme } from "@/themes";
import { NOW_PALETTES } from "@/themes/before";
import type { FontMeta, PaletteMeta, ThemeListResult, ThemeLook, ThemeMeta, ThemePresetMeta } from "@/runtime/implementations/tauriDomains";

const LARGEST = 1_000_000;
const LARGEST_FONT = 20_000_000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,127}$/;
const VIEW_FILE = /\.[jt]sx?$/;
const FONT_FILE = /\.(?:ttf|otf|woff2?)$/i;
/** How a file starts that holds one font. */
const FONT_STARTS = new Set(["wOF2", "wOFF", "OTTO", "true", "\u0000\u0001\u0000\u0000"]);
const MARK = ".lens-allowed";
const PERMISSIONS = "theme-views.json";

type Json = Record<string, unknown>;
type Found = { id: string; folder: string } | { id: string; shipped: ShippedTheme };
export type ThemesHost = ReturnType<typeof createThemesHost>;

const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === "string" ? value : null;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT" || (error as NodeJS.ErrnoException)?.code === "ENOTDIR";

/** A plain file of a sensible size. No link, pipe or device, and never more than the limit in RAM. */
const readPlain = async (file: string): Promise<string> => (await readBytes(file, LARGEST)).toString("utf8");
async function readBytes(file: string, largest: number): Promise<Buffer> {
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!(await handle.stat()).isFile()) throw new Error(`${path.basename(file)} is not a plain file.`);
    const data = Buffer.alloc(Math.min(largest, (await handle.stat()).size) + 1);
    let size = 0;
    for (;;) {
      const { bytesRead } = await handle.read(data, size, data.length - size, null);
      size += bytesRead;
      if (size > largest) throw new Error(`${path.basename(file)} is larger than ${largest / 1_000_000} MB.`);
      if (!bytesRead) return data.subarray(0, size);
    }
  } finally { await handle.close(); }
}
const orNull = <T>(reading: Promise<T>): Promise<T | null> => reading.catch((error) => { if (missing(error)) return null; throw error; });
const isFile = (file: string) => fs.stat(file).then((info) => info.isFile(), () => false);

/** The name somebody gave a file or folder, to be read: what is shown when the inside says no name. */
const calledAfter = (file: string) => file.replace(/[-_]+/g, " ");

/** Three colours a palette is known by: what it says itself, or its ground, accent and ink. */
function swatchesOf(said: unknown): string[] {
  if (!isRecord(said)) return [];
  const colours = (from: unknown[]) => from.filter((one): one is string => typeof one === "string" && /^#[0-9a-f]{6}$/i.test(one)).slice(0, 3);
  const own = colours(Array.isArray(said.swatches) ? said.swatches : []);
  if (own.length === 3) return own;
  for (const side of [said, said.dark, said.light]) {
    if (!isRecord(side)) continue;
    const whole = isRecord(side.whole) ? side.whole : {}, basic = isRecord(side.basic) ? side.basic : {};
    const found = colours([whole.ground ?? basic["bg-primary"], whole.accent ?? basic.accent, whole.ink ?? basic["text-primary"]]);
    if (found.length) return found;
  }
  return [];
}

async function replaceFile(file: string, content: string | Buffer): Promise<void> {
  const beside = `${file}.${randomBytes(4).toString("hex")}.new`;
  try {
    await fs.writeFile(beside, content, { mode: 0o600 });
    await fs.rename(beside, file);
  } finally { await fs.rm(beside, { force: true }); }
}

/**
 * The themes and snippets on this computer: what there is, what is in them, and which theme may draw parts of Lens.
 * Every window and the phone read through here. `warn` is told what was left out of the list.
 */
export function createThemesHost({ root = process.env.LENS_CONFIG_DIR || path.join(homedir(), ".config", "egregore-lens"), openFolder, warn = () => {} }: {
  root?: string; openFolder(folder: string): unknown; warn?(what: string): void;
}) {
  const themes = path.join(root, "themes"), snippets = path.join(root, "snippets"), palettes = path.join(root, "palettes"), fonts = path.join(root, "fonts");
  const ready = () => Promise.all([themes, snippets, palettes, fonts].map((folder) => fs.mkdir(folder, { recursive: true })));

  const isTheme = async (folder: string) => await isFile(path.join(folder, "theme.json")) || isFile(path.join(folder, "theme.css"));
  /** What a theme says about itself: theme.json, or manifest.json in one from before. Broken or missing counts as nothing said. */
  async function describedIn(folder: string): Promise<{ file: string; said: Json }> {
    const own = path.join(folder, "theme.json"), file = await isFile(own) ? own : path.join(folder, "manifest.json");
    try {
      const said: unknown = JSON.parse(await readPlain(await fs.realpath(file)));
      return { file, said: isRecord(said) ? said : {} };
    } catch (error) {
      if (!missing(error)) warn(`${file} cannot be read: ${String(error)}`);
      return { file, said: {} };
    }
  }

  /**
   * The theme that is in use under this name: one of the person hides one of Lens. Its folder can be a link that somebody
   * points elsewhere at any moment, so it is followed once, here, and everything after goes by where it led.
   */
  async function find(id: unknown): Promise<Found> {
    if (typeof id !== "string" || !NAME.test(id)) throw new Error("This is no name of a theme.");
    const folder = await orNull(fs.realpath(path.join(themes, id)));
    if (folder !== null && await isTheme(folder)) return { id, folder };
    if (Object.hasOwn(SHIPPED, id)) return { id, shipped: SHIPPED[id]! };
    throw new Error(`There is no theme called ${id}.`);
  }

  async function permissions(): Promise<Record<string, string>> {
    try {
      const kept: unknown = JSON.parse(await readPlain(path.join(root, PERMISSIONS)));
      return isRecord(kept) ? Object.fromEntries(Object.entries(kept).filter((entry): entry is [string, string] => typeof entry[1] === "string")) : {};
    } catch { return {}; }
  }
  const markIn = (folder: string) => readPlain(path.join(folder, MARK)).catch(() => "");
  async function placeOf(folder: string): Promise<string> {
    const info = await fs.stat(folder, { bigint: true });
    return `${info.dev} ${info.ino}`;
  }
  /**
   * Names this very installation, and says whether it may draw parts of Lens. The permission is a mark that only this
   * Lens knows, in the very folder it was given for. Neither another theme in its place nor a copy of it has both,
   * while a file that is saved in the same theme changes nothing.
   */
  async function installationOf(id: string, folder: string): Promise<{ installation: string; allowed: boolean; place: string }> {
    const place = await placeOf(folder), mark = await markIn(folder);
    const has = Buffer.from(hash(`${place} ${mark}`)), given = Buffer.from(hash((await permissions())[id] ?? ""));
    if (mark && timingSafeEqual(has, given)) return { installation: hash(`allowed ${id} ${mark}`), allowed: true, place };
    const said = await fs.stat((await describedIn(folder)).file, { bigint: true }).catch(() => null);
    return { installation: hash(`asked ${id} ${place} ${said?.ino} ${said?.mtimeNs}`), allowed: false, place };
  }

  function viewsOf(said: Json, id: string): Record<string, string> {
    if (said.views === undefined) return {};
    const entries = isRecord(said.views) ? Object.entries(said.views) : [];
    const views = entries.filter((entry): entry is [string, string] => typeof entry[1] === "string");
    if (!isRecord(said.views) || views.length !== entries.length) warn(`${id}: a view needs the name of its file in quotes.`);
    return Object.fromEntries(views);
  }
  const meta = (id: string, said: Json, more: Partial<ThemeMeta>): ThemeMeta => ({
    id, name: text(said.name) || calledAfter(id), version: text(said.version), author: text(said.author), min_lens_version: text(said.minLensVersion), builds_on: text(said.buildsOn), views: viewsOf(said, id), ...more,
  });

  async function presets(): Promise<ThemePresetMeta[]> {
    const file = path.join(themes, "presets.json");
    try {
      const raw = await orNull(readPlain(await fs.realpath(file).catch(() => file)));
      if (raw === null) return [];
      const read: unknown = JSON.parse(raw), entries: unknown = isRecord(read) ? read.presets ?? read.themes ?? [] : read;
      if (!Array.isArray(entries)) throw new Error("it is no list");
      return entries.flatMap((entry): ThemePresetMeta[] => {
        if (isRecord(entry) && (entry.kind === "theme" || entry.kind === "appearance") && text(entry.id) && text(entry.name)) {
          const swatches = Array.isArray(entry.swatches) ? entry.swatches.filter((one): one is string => typeof one === "string") : [];
          const settings = isRecord(entry.settings) ? Object.fromEntries(Object.entries(entry.settings).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))) as Record<string, string | number | boolean> : null;
          return [{ kind: entry.kind, id: text(entry.id)!, name: text(entry.name)!, desc: text(entry.desc), swatches, theme_id: text(entry.theme_id), settings }];
        }
        warn(`presets.json: an entry was left out: ${JSON.stringify(entry)?.slice(0, 200)}`);
        return [];
      });
    } catch (error) { warn(`presets.json cannot be read: ${String(error)}`); return []; }
  }

  async function discover(): Promise<ThemeListResult> {
    await ready();
    const found = new Map<string, ThemeMeta>(Object.entries(SHIPPED).map(([id, { said }]) => [id, meta(id, said, { allowed: true, installation: "shipped", folder: null })]));
    for (const id of await fs.readdir(themes)) {
      const shown = path.join(themes, id);
      if (!NAME.test(id) || !await isTheme(shown)) continue;
      try { const folder = await fs.realpath(shown); const { installation, allowed } = await installationOf(id, folder); found.set(id, meta(id, (await describedIn(folder)).said, { installation, allowed, folder: shown })); }
      catch (error) { warn(`${id} was left out: ${String(error)}`); }
    }
    const styles = (await fs.readdir(snippets, { withFileTypes: true })).filter((entry) => !entry.isDirectory() && entry.name.endsWith(".css")).map((entry) => entry.name).sort();
    return {
      themes: [...found.values()].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase(), "en")),
      snippets: styles.map((id) => ({ id, name: id.slice(0, -4) })), palettes: await listPalettes(), fonts: await listFonts(), root, presets: await presets(),
    };
  }

  async function listPalettes(): Promise<PaletteMeta[]> {
    const found = new Map<string, PaletteMeta>();
    for (const file of await fs.readdir(palettes)) {
      if (!file.endsWith(".json") || !NAME.test(file)) continue;
      const id = file.slice(0, -5);
      try {
        const said: unknown = JSON.parse(await readPlain(await fs.realpath(path.join(palettes, file))));
        found.set(id, { id, name: (isRecord(said) && text(said.name)) || calledAfter(id), swatches: swatchesOf(said) });
      } catch (error) { warn(`${file} cannot be read: ${String(error)}`); }
    }
    // Those of Lens keep their order, and one of the person takes the place of the one it hides.
    const shipped = Object.entries(SHIPPED_PALETTES).map(([id, { name, swatches }]) => found.get(id) ?? { id, name, swatches: [...swatches] });
    return [...shipped, ...[...found.values()].filter(({ id }) => !Object.hasOwn(SHIPPED_PALETTES, id)).sort((a, b) => a.name.localeCompare(b.name, "en"))];
  }

  const fontMeta = (id: string): FontMeta => ({ id, name: calledAfter(id.replace(FONT_FILE, "")) });
  const isFont = (id: unknown): id is string => typeof id === "string" && NAME.test(id) && FONT_FILE.test(id);
  const listFonts = async (): Promise<FontMeta[]> => (await fs.readdir(fonts)).filter(isFont).map(fontMeta).sort((a, b) => a.name.localeCompare(b.name, "en"));
  async function readFont(id: unknown): Promise<{ data: string }> {
    if (!isFont(id)) throw new Error("This is no name of a font.");
    return { data: (await readBytes(await fs.realpath(path.join(fonts, id)), LARGEST_FONT)).toString("base64") };
  }
  /** Keeps a font file of the person. The same name again takes the place of the first one. */
  async function addFont(name: unknown, data: unknown): Promise<FontMeta> {
    const id = typeof name === "string" ? name.replace(/[^A-Za-z0-9 _.-]+/g, " ").replace(/^[^A-Za-z0-9]+/, "").slice(-128) : null;
    if (!isFont(id) || typeof data !== "string") throw new Error("This is no font file.");
    if (data.length > LARGEST_FONT * 4 / 3 + 4) throw new Error(`${id} is larger than ${LARGEST_FONT / 1_000_000} MB.`);
    const content = Buffer.from(data, "base64");
    if (content.length > LARGEST_FONT) throw new Error(`${id} is larger than ${LARGEST_FONT / 1_000_000} MB.`);
    if (!FONT_STARTS.has(content.toString("latin1", 0, 4))) throw new Error(`${id} is no font Lens can read.`);
    await ready();
    await replaceFile(path.join(fonts, id), content);
    return fontMeta(id);
  }
  async function readPalette(id: unknown): Promise<string | null> {
    if (id === null || id === undefined) return null;
    if (typeof id !== "string" || !NAME.test(id)) throw new Error("This is no name of a palette.");
    const file = await orNull(fs.realpath(path.join(palettes, `${id}.json`)));
    if (file !== null) return readPlain(file);
    if (Object.hasOwn(SHIPPED_PALETTES, id)) return JSON.stringify(SHIPPED_PALETTES[id]);
    throw new Error(`There is no palette called ${id}.`);
  }

  /** The files a look is made of: the theme at the bottom first, each with what it says and its style sheet. */
  async function readLook(id: unknown, paletteId: unknown): Promise<ThemeLook> {
    // A theme from before that was only colours is a palette now, unless the person has a folder of that name.
    if (typeof id === "string" && Object.hasOwn(NOW_PALETTES, id) && !await isTheme(path.join(themes, id))) return { themes: [], palette: await readPalette(paletteId ?? NOW_PALETTES[id]) };
    const line: ThemeLook["themes"] = [], seen = new Set<string>();
    for (let next: unknown = id ?? null; next !== null && !seen.has(next as string);) {
      const theme = await find(next).catch((error) => { if (!line.length) throw error; warn(`${line[0]!.id} builds on something that is not there: ${String(next)}`); return null; });
      if (!theme) break;
      seen.add(theme.id);
      if ("shipped" in theme) line.unshift({ id: theme.id, said: JSON.stringify(theme.shipped.said), css: theme.shipped.css ?? "" });
      else {
        const [own, css] = await Promise.all(["theme.json", "theme.css"].map(async (name) => { const file = await orNull(fs.realpath(path.join(theme.folder, name))); return file === null ? null : readPlain(file); }));
        line.unshift({ id: theme.id, said: own ?? null, css: css ?? "" });
      }
      const said = "shipped" in theme ? theme.shipped.said : (await describedIn(theme.folder)).said;
      next = text(said.buildsOn);
    }
    return { themes: line, palette: await readPalette(paletteId) };
  }
  async function readSnippet(id: unknown): Promise<string> {
    if (typeof id !== "string" || !NAME.test(id) || !id.endsWith(".css")) throw new Error("A snippet is a .css file in the folder snippets.");
    return readPlain(await fs.realpath(path.join(snippets, id)));
  }

  /** One program file of the installation that was listed. Null when the name is fine but there is no such file. */
  async function readView(id: unknown, name: unknown, installation: unknown): Promise<string | null> {
    const theme = await find(id);
    if (typeof name !== "string" || !VIEW_FILE.test(name)) throw new Error("A view is a TypeScript file of its theme.");
    if ("shipped" in theme) {
      if (installation !== "shipped") throw new Error(`${theme.id} is not the theme it was any more.`);
      return null;
    }
    const now = await installationOf(theme.id, theme.folder);
    if (!now.allowed || now.installation !== installation) throw new Error(`${theme.id} has not been allowed to draw parts of Lens.`);
    const inside = theme.folder, wanted = path.resolve(inside, name);
    const within = (file: string) => { const way = path.relative(inside, file); return way !== "" && !way.startsWith("..") && !path.isAbsolute(way); };
    if (!within(wanted)) throw new Error(`${name} lies outside of the theme.`);
    const file = await orNull(fs.realpath(wanted));
    if (file === null) return null;
    if (!within(file) || !VIEW_FILE.test(file)) throw new Error(`${name} lies outside of the theme.`);
    const source = await readPlain(file);
    // The folder itself could have been exchanged while it was read.
    if ((await installationOf(theme.id, inside)).installation !== installation) throw new Error(`${theme.id} is not the theme it was any more.`);
    return source;
  }

  /** The person agrees that the installation they were asked about draws parts of Lens. */
  async function allowViews(id: unknown, installation: unknown): Promise<void> {
    const theme = await find(id);
    if ("shipped" in theme) throw new Error("A theme that comes with Lens needs no permission.");
    const now = await installationOf(theme.id, theme.folder);
    if (now.installation !== installation) throw new Error("This theme is not the one you were asked about any more.");
    if (now.allowed) return;
    // The yes belongs to the folder that was just checked. Another one that comes to stand at the same path gets nothing of it.
    const { place } = now, given = await permissions();
    const stillThere = async () => {
      const still = await orNull(fs.realpath(path.join(themes, theme.id)));
      if (still !== theme.folder || await placeOf(still) !== place) throw new Error("This theme is not the one you were asked about any more.");
    };
    await stillThere();
    // Two names can lead to one folder. The mark that stands there goes on counting for the other one.
    let mark = await markIn(theme.folder);
    if (!mark || !Object.values(given).includes(`${place} ${mark}`)) await replaceFile(path.join(theme.folder, MARK), mark = randomBytes(16).toString("hex"));
    await stillThere();
    if (await markIn(theme.folder) !== mark) throw new Error("This theme is not the one you were asked about any more.");
    await replaceFile(path.join(root, PERMISSIONS), JSON.stringify({ ...given, [theme.id]: `${place} ${mark}` }, null, 2));
  }

  const forAll: Record<string, (args: Json) => Promise<unknown>> = {
    "themes.discover": discover,
    "themes.read_look": (args) => readLook(args.theme_id, args.palette_id),
    "themes.read_snippet": async (args) => ({ css: await readSnippet(args.asset_id) }),
    "themes.read_font": (args) => readFont(args.font_id),
    "themes.read_view": async (args) => ({ source: await readView(args.theme_id, args.path, args.installation) }),
  };
  /** What changes something here. Only a window of this computer may ask for it, never the phone. */
  const forWindows: Record<string, (args: Json) => Promise<unknown>> = {
    "themes.allow_views": async (args) => { await allowViews(args.theme_id, args.installation); return null; },
    "themes.add_font": (args) => addFont(args.name, args.data),
    "themes.open_folder": async () => { await ready(); await openFolder(root); return { path: root }; },
  };
  return {
    invoke(command: string, args: unknown, from: "window" | "elsewhere"): Promise<unknown> {
      const run = Object.hasOwn(forAll, command) ? forAll[command] : from === "window" && Object.hasOwn(forWindows, command) ? forWindows[command] : undefined;
      return run ? run(isRecord(args) ? args : {}) : Promise.reject(new Error(`${command} cannot be done from here.`));
    },
  };
}
