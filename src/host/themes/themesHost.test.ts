// @vitest-environment node
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThemeListResult, ThemeLook } from "@/runtime/implementations/tauriDomains";
import { createThemesHost, type ThemesHost } from "./themesHost";

let root: string, host: ThemesHost;
const openFolder = vi.fn(), warn = vi.fn();
const ask = <T>(command: string, args: object = {}, from: "window" | "elsewhere" = "window") => host.invoke(`themes.${command}`, args, from) as Promise<T>;
const look = (theme_id: unknown, palette_id: unknown = null) => ask<ThemeLook>("read_look", { theme_id, palette_id });
const list = () => ask<ThemeListResult>("discover");
const listed = async (id = "harbour") => (await list()).themes.find((theme) => theme.id === id)!;
const read = async (file = "views/board.tsx", id = "harbour", installation?: string) =>
  (await ask<{ source: string | null }>("read_view", { theme_id: id, path: file, installation: installation ?? (await listed(id)).installation })).source;
const allow = async (id = "harbour", installation?: string, from?: "elsewhere") => ask("allow_views", { theme_id: id, installation: installation ?? (await listed(id)).installation }, from);
async function harbour(folder = path.join(root, "themes", "harbour"), say = "// Boats", described = "theme.json") {
  await fs.mkdir(path.join(folder, "views"), { recursive: true });
  await fs.writeFile(path.join(folder, "views", "board.tsx"), say);
  await fs.writeFile(path.join(folder, described), JSON.stringify({ name: "Harbour", buildsOn: "obsidian-deco", views: { board: "views/board.tsx", chat: 3 } }));
  return folder;
}
const link = (to: string, from: string) => fs.symlink(to, from, process.platform === "win32" ? "junction" : "dir");

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "lens-themes-"));
  openFolder.mockClear(); warn.mockClear();
  host = createThemesHost({ root, openFolder, warn });
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

it("lists what comes with Lens on a fresh computer, and hands out its styles", async () => {
  const found = await list();
  expect(found.themes.map(({ id, name, allowed }) => [id, name, allowed])).toEqual([["deep-sea", "Deep Sea", true], ["obsidian-deco", "Obsidian Deco", true], ["obsidian-starlight", "Obsidian Starlight", true], ["paper", "Paper", true]]);
  expect(found.palettes!.map(({ name }) => name)).toEqual(["Blue", "Dusk", "Graphite", "Prism", "Nocturne", "Ember", "Bubblegum", "Dracula", "One Dark"]);
  for (const { swatches } of found.palettes!) expect(swatches).toHaveLength(3);
  expect(found).toMatchObject({ snippets: [], presets: [], root });
  const { themes, palette } = await look("obsidian-deco", "bubblegum");
  expect([themes.length, JSON.parse(themes[0]!.said!).name, JSON.parse(palette!).name]).toEqual([1, "Obsidian Deco", "Bubblegum"]);
  expect(themes[0]!.css).toContain("--lens-cover");
});

it("goes on reading themes, snippets and presets from before", async () => {
  const old = path.join(root, "themes", "obsidian-prism");
  await fs.mkdir(old, { recursive: true }); await fs.mkdir(path.join(root, "snippets"));
  await fs.writeFile(path.join(old, "theme.css"), ":root { --lens-accent: #f00; }");
  await fs.writeFile(path.join(old, "manifest.json"), JSON.stringify({ name: "My Prism", version: "2" }));
  await fs.writeFile(path.join(root, "snippets", "wide.css"), "a {}"); await fs.writeFile(path.join(root, "snippets", "note.txt"), "no");
  await fs.writeFile(path.join(root, "themes", "presets.json"), JSON.stringify({ presets: [{ kind: "appearance", id: "warm", name: "Warm", swatches: ["#000"], settings: { accent: "#e8a15c" } }, { id: "broken" }] }));
  const found = await list();
  expect(found.themes.find(({ id }) => id === "obsidian-prism")).toMatchObject({ name: "My Prism", version: "2", folder: old });
  expect(await look("obsidian-prism")).toMatchObject({ themes: [{ id: "obsidian-prism", said: null, css: expect.stringContaining("#f00") }], palette: null });
  expect(found.snippets).toEqual([{ id: "wide.css", name: "wide" }]);
  expect((await ask<{ css: string }>("read_snippet", { asset_id: "wide.css" })).css).toBe("a {}");
  expect(found.presets).toEqual([expect.objectContaining({ id: "warm", settings: { accent: "#e8a15c" } })]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("broken"));
});

it("needs only theme.json, and shows no view before the person agreed", async () => {
  const folder = await harbour();
  expect(await listed()).toMatchObject({ name: "Harbour", builds_on: "obsidian-deco", views: { board: "views/board.tsx" }, allowed: false, folder });
  expect((await look("harbour")).themes.map(({ id, css }) => [id, css.length > 0])).toEqual([["obsidian-deco", true], ["harbour", false]]);
  await expect(read()).rejects.toThrow(/not been allowed/);
  await allow();
  expect((await listed()).allowed).toBe(true);
  expect(await read()).toBe("// Boats");
  const known = (await listed()).installation;
  await fs.writeFile(path.join(folder, "views", "board.tsx"), "// More boats");
  await fs.writeFile(path.join(folder, "theme.json"), JSON.stringify({ views: { board: "views/board.tsx" } }));
  expect(await read(undefined, undefined, known)).toBe("// More boats");
  expect(await read("views/not-yet.tsx")).toBeNull();
});

it("asks again when another theme, or a whole copy of it, stands in its place", async () => {
  const folder = await harbour(), asked = (await listed()).installation;
  await allow();
  const known = (await listed()).installation;
  await fs.cp(folder, path.join(root, "copy"), { recursive: true });
  await fs.rename(folder, path.join(root, "away"));
  await fs.rename(path.join(root, "copy"), folder);
  expect(await fs.readFile(path.join(folder, ".lens-allowed"), "utf8")).toBeTruthy();
  expect((await listed()).allowed).toBe(false);
  for (const installation of [known, asked, (await listed()).installation]) await expect(read(undefined, undefined, installation)).rejects.toThrow();
  await expect(allow(undefined, asked)).rejects.toThrow(/not the one you were asked about/);
});

it("takes a linked folder, which asks for itself and takes nothing from the first name", async () => {
  const folder = await harbour(); await allow();
  const known = (await listed()).installation, own = await harbour(path.join(root, "git", "mine"));
  await link(folder, path.join(root, "themes", "alias")); await link(own, path.join(root, "themes", "mine"));
  for (const id of ["alias", "mine"]) {
    await expect(read(undefined, id, known)).rejects.toThrow();
    await allow(id);
    expect(await read(undefined, id)).toBe("// Boats");
  }
  expect(await read(undefined, undefined, known)).toBe("// Boats");
  await fs.rm(path.join(root, "themes", "mine")); await link(await harbour(path.join(root, "git", "other")), path.join(root, "themes", "mine"));
  expect((await listed("mine")).allowed).toBe(false);
});

it("goes by the folder a link led to, also when somebody points it elsewhere meanwhile", async () => {
  const mine = path.join(root, "themes", "mine"), own = await harbour(path.join(root, "git", "mine")), other = await harbour(path.join(root, "git", "other"), "// Not mine");
  const pointElsewhere = async () => { await fs.rm(mine); await link(other, mine); };
  await list(); await link(own, mine);
  // While the person's yes is written down.
  const write = fs.writeFile.bind(fs), writing = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => { await pointElsewhere(); return write(...args); });
  await expect(allow("mine")).rejects.toThrow(/not the one you were asked about/);
  writing.mockRestore();
  expect((await listed("mine")).allowed).toBe(false);
  await expect(fs.readFile(path.join(other, ".lens-allowed"))).rejects.toThrow();
  // While a view is read.
  await fs.rm(mine); await link(own, mine); await allow("mine");
  const known = (await listed("mine")).installation;
  const stat = fs.stat.bind(fs) as (...args: unknown[]) => Promise<never>, looking = vi.spyOn(fs, "stat"); let turned = false;
  looking.mockImplementation((async (file: string, how?: object) => { if (how && !turned) { turned = true; await pointElsewhere(); } return stat(file, how); }) as never);
  const source = await read(undefined, "mine", known).catch(() => null);
  looking.mockRestore();
  expect(turned).toBe(true); expect(source).not.toBe("// Not mine");
  await expect(read(undefined, "mine", known)).rejects.toThrow();
});

it("gives a yes to nothing that was put at the same path after it was checked", async () => {
  const folder = await harbour(), other = await harbour(path.join(root, "git", "other"), "// Not mine"), asked = (await listed()).installation;
  // The permissions are read once while the theme is checked, and once more right after that.
  const open = fs.open.bind(fs), opening = vi.spyOn(fs, "open"); let reads = 0;
  opening.mockImplementation(async (...args) => {
    if (String(args[0]).endsWith("theme-views.json") && ++reads === 2) { await fs.rename(folder, path.join(root, "git", "first")); await fs.rename(other, folder); }
    return open(...args);
  });
  await expect(allow(undefined, asked)).rejects.toThrow(/not the one you were asked about/);
  opening.mockRestore();
  expect(reads).toBe(2);
  expect(await fs.readFile(path.join(folder, "views", "board.tsx"), "utf8")).toBe("// Not mine");
  for (const file of [path.join(root, "theme-views.json"), path.join(folder, ".lens-allowed")]) await expect(fs.readFile(file)).rejects.toThrow();
  expect((await listed()).allowed).toBe(false);
});

it("hands out plain program files of the theme and nothing else", async () => {
  const folder = await harbour(); await allow();
  await fs.writeFile(path.join(root, "secret.tsx"), "secret");
  await fs.mkdir(path.join(folder, "views", "folder.tsx"));
  await fs.writeFile(path.join(folder, "views", "large.tsx"), "x".repeat(1_000_001));
  const refused = ["../../secret.tsx", path.join(root, "secret.tsx"), "theme.json", ".lens-allowed", "views/folder.tsx", "views/large.tsx"];
  if (process.platform !== "win32") { await fs.symlink(path.join(root, "secret.tsx"), path.join(folder, "views", "way-out.tsx")); refused.push("views/way-out.tsx"); }
  for (const file of refused) await expect(read(file), file).rejects.toThrow();
  for (const id of ["../harbour", "", "a/b", null]) if (id !== null) await expect(look(id)).rejects.toThrow();
});

it("lets a theme of the person hide one of Lens, without its permission", async () => {
  await harbour(path.join(root, "themes", "obsidian-deco"));
  expect((await listed("obsidian-deco")).allowed).toBe(false);
  await expect(read(undefined, "obsidian-deco", "shipped")).rejects.toThrow();
});

it("keeps the list when one theme is broken, and says so", async () => {
  await fs.mkdir(path.join(root, "themes", "odd"), { recursive: true });
  for (const said of ["[]", "{ no"]) {
    await fs.writeFile(path.join(root, "themes", "odd", "theme.json"), said);
    expect((await listed("odd")).name).toBe("odd");
  }
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("theme.json cannot be read"));
});

it("changes something only for a window of this computer", async () => {
  await harbour();
  await expect(allow(undefined, undefined, "elsewhere")).rejects.toThrow(/cannot be done from here/);
  await expect(ask("open_folder", {}, "elsewhere")).rejects.toThrow(/cannot be done from here/);
  expect((await listed()).allowed).toBe(false);
  expect(await ask("open_folder")).toEqual({ path: root });
  expect(openFolder).toHaveBeenCalledWith(root);
});

it("puts on the palette of a theme from before that was only colours", async () => {
  const { themes, palette } = await look("obsidian-prism");
  expect([themes, JSON.parse(palette!).name]).toEqual([[], "Prism"]);
  expect(JSON.parse((await look("dracula", "ember")).palette!).name).toBe("Ember");
});

it("reads palettes of the person, and a line of themes that never goes round in a circle", async () => {
  await list();
  await fs.writeFile(path.join(root, "palettes", "sea.json"), JSON.stringify({ name: "Sea", whole: { accent: "#7cc4d8" } }));
  expect((await list()).palettes).toContainEqual(expect.objectContaining({ id: "sea", name: "Sea" }));
  expect((await look(null, "sea")).palette).toContain("#7cc4d8");
  await expect(look(null, "../sea")).rejects.toThrow();
  for (const [id, buildsOn] of [["a", "b"], ["b", "a"], ["c", "nowhere"]] as const) { await fs.mkdir(path.join(root, "themes", id)); await fs.writeFile(path.join(root, "themes", id, "theme.json"), JSON.stringify({ buildsOn })); }
  expect((await look("a")).themes.map(({ id }) => id)).toEqual(["b", "a"]);
  expect((await look("c")).themes.map(({ id }) => id)).toEqual(["c"]);
});

it("puts the person's palettes after those of Lens, and knows each by its colours", async () => {
  await fs.mkdir(path.join(root, "palettes"));
  await fs.writeFile(path.join(root, "palettes", "moss.json"), JSON.stringify({ name: "Moss", dark: { whole: { ground: "#0a120c", ink: "#eef6ea", accent: "#8fc98a" } } }));
  await fs.writeFile(path.join(root, "palettes", "blue.json"), JSON.stringify({ name: "My blue", swatches: ["#000011", "url(x)", "#0000ff"] }));
  const { palettes } = await list();
  expect(palettes![0]).toEqual({ id: "blue", name: "My blue", swatches: [] });
  expect(palettes!.at(-1)).toEqual({ id: "moss", name: "Moss", swatches: ["#0a120c", "#8fc98a", "#eef6ea"] });
});

it("keeps the person's fonts, hands them out again, and takes nothing that is none", async () => {
  const font = Buffer.concat([Buffer.from("wOF2"), Buffer.alloc(40, 7)]).toString("base64");
  expect(await ask("add_font", { name: "../My_Hand-Bold.woff2", data: font })).toEqual({ id: "My_Hand-Bold.woff2", name: "My Hand Bold" });
  expect((await list()).fonts).toEqual([{ id: "My_Hand-Bold.woff2", name: "My Hand Bold" }]);
  expect(await ask("read_font", { font_id: "My_Hand-Bold.woff2" })).toEqual({ data: font });
  for (const [name, data] of [["a.ttf", Buffer.from("no font").toString("base64")], ["a.exe", font], [3, font], ["a.ttf", null]]) await expect(ask("add_font", { name, data })).rejects.toThrow();
  for (const id of ["../themes.json", "a.txt", "missing.ttf", null]) await expect(ask("read_font", { font_id: id })).rejects.toThrow();
  await expect(ask("add_font", { name: "a.ttf", data: font }, "elsewhere")).rejects.toThrow(/cannot be done from here/);
  const large = Buffer.alloc(20_000_001); large.write("wOF2", "latin1");
  await expect(ask("add_font", { name: "large.woff2", data: large.toString("base64") })).rejects.toThrow(/larger than 20 MB/);
  expect((await list()).fonts).toHaveLength(1);
});
