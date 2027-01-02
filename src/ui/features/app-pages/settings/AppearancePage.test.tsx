// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppearanceSettings } from "@/lib/appearance";
import { replayOpening } from "@/ui/workbench/surfaces/firstChatIntro";
import { AppearancePage } from "./AppearancePage";

type Knobs = Partial<AppearanceSettings>;
const { fake, loader, toastMock, logMock } = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const start = () => ({ appearance: null as unknown as AppearanceSettings, activeThemeId: "obsidian-deco" as string | null, activePalette: null as string | null });
  const fake = {
    now: start(),
    set(patch: Partial<ReturnType<typeof start>>) { fake.now = { ...fake.now, ...patch }; listeners.forEach((tell) => tell()); },
    subscribe: (tell: () => void) => { listeners.add(tell); return () => void listeners.delete(tell); },
  };
  const loader = {
    themes: [] as { id: string; name: string }[], snippets: [] as { id: string; name: string }[], presets: [] as object[], fonts: [] as { id: string; name: string }[],
    palettes: [{ id: "blue", name: "Blue", swatches: ["#0f2f66", "#3f7fd8", "#a9ccff"] }, { id: "dusk", name: "Dusk" }], enabledSnippets: [] as string[], error: null, root: "",
    selectTheme: vi.fn((activeThemeId: string | null) => fake.set({ activeThemeId })), selectPalette: vi.fn((activePalette: string | null) => fake.set({ activePalette })),
    reload: vi.fn(async () => undefined), openFolder: vi.fn(), toggleSnippet: vi.fn(), allowViews: vi.fn(), addFont: vi.fn(),
  };
  return { fake, loader, toastMock: vi.fn(), logMock: vi.fn() };
});

vi.mock("@/ui/workbench/surfaces/firstChatIntro", () => ({ replayOpening: vi.fn() }));
vi.mock("@/stores/toasts", () => ({ toast: toastMock }));
vi.mock("@/lib/interactionLog", () => ({ logInteraction: logMock }));
vi.mock("@/stores/workbench/appChrome", async () => {
  const { useSyncExternalStore } = await import("react");
  const { DEFAULT_APPEARANCE } = await import("@/lib/appearance");
  fake.now.appearance = DEFAULT_APPEARANCE;
  const useNow = () => useSyncExternalStore(fake.subscribe, () => fake.now);
  const updateAppearance = (patch: Knobs) => fake.set({ appearance: { ...fake.now.appearance, ...patch } });
  const replaceAppearance = (appearance: AppearanceSettings) => fake.set({ appearance });
  return {
    useSettings: () => ({ appearance: useNow().appearance, updateAppearance, replaceAppearance }),
    useThemeLoader: () => { const { activeThemeId, activePalette } = useNow(); return { ...loader, activeThemeId, activePalette }; },
  };
});

const { DEFAULT_APPEARANCE } = await import("@/lib/appearance");
const root = document.documentElement;
const press = (testid: string) => fireEvent.click(screen.getByTestId(testid));
const layers = () => [fake.now.activeThemeId, fake.now.activePalette, fake.now.appearance.themeMode, fake.now.appearance.surface];
const panel = () => document.querySelector<HTMLElement>(".lens-look-panel")?.dataset.panel ?? null;
const pointer = (type: string, clientX: number, clientY: number) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX, clientY });

beforeEach(() => {
  fake.set({ appearance: DEFAULT_APPEARANCE, activeThemeId: "obsidian-deco", activePalette: null });
  Object.assign(loader, { themes: [], presets: [], snippets: [], fonts: [] });
  vi.clearAllMocks();
  localStorage.clear();
  root.dataset.lensLayout = "quiet";
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete root.dataset.lensLayout; });

describe("the layers of the look", () => {
  it("changes each of them and leaves the others as they are", () => {
    render(<AppearancePage />);
    press("identity-starlight");
    expect(layers()).toEqual(["obsidian-starlight", null, "dark", "glass"]);
    press("palette-blue");
    expect(layers()).toEqual(["obsidian-starlight", "blue", "dark", "glass"]);
    press("appearance-theme-light");
    press("appearance-surface-matte");
    expect(layers()).toEqual(["obsidian-starlight", "blue", "light", "matte"]);
    press("identity-void");
    expect(layers()).toEqual([null, "blue", "light", "matte"]);
    press("palette-");
    expect(layers()).toEqual([null, null, "light", "matte"]);
  });

  it("starts Paper light and Deep Sea dark whenever they are picked, and leaves the others as they were", () => {
    render(<AppearancePage />);
    const side = () => fake.now.appearance.themeMode;
    press("identity-paper");
    expect(side()).toBe("light");
    press("identity-deep-sea");
    expect(side()).toBe("dark");
    press("identity-paper");
    press("appearance-theme-dark");
    expect(side()).toBe("dark");
    press("identity-starlight");
    expect(side()).toBe("dark");
    press("identity-paper");
    expect(side()).toBe("light");
    press("identity-deco");
    expect(side()).toBe("dark");
  });

  it("gives the others back the side that an older Lens kept for them, also when Paper was on", () => {
    localStorage.setItem("lens.theming.v1", JSON.stringify({ sides: { "": "system", paper: "dark" } }));
    fake.set({ activeThemeId: "paper", appearance: { ...DEFAULT_APPEARANCE, themeMode: "light" } });
    render(<AppearancePage />);
    press("identity-deco");
    expect(fake.now.appearance.themeMode).toBe("system");
  });

  it("says what is on, with the name of the day in light", () => {
    render(<AppearancePage />);
    expect([screen.getByRole("heading", { level: 1 }).textContent, screen.getByText("Default colours, Glass")]).toEqual(["Obsidian Deco", expect.anything()]);
    press("appearance-theme-light");
    press("palette-dusk");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Alabaster Deco");
    expect(screen.getByText("Dusk, Glass")).toBeTruthy();
  });

  it("is made of named groups, and the arrow keys go through them", () => {
    render(<AppearancePage />);
    for (const name of ["Theme", "Light or dark", "Surface", "Colours"]) expect(within(screen.getByRole("radiogroup", { name })).getAllByRole("radio", { checked: true })).toHaveLength(1);
    const dark = screen.getByRole("radio", { name: "Dark" });
    dark.focus();
    fireEvent.keyDown(dark, { key: "ArrowRight" });
    expect(fake.now.appearance.themeMode).toBe("light");
    expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Light" }));
  });

  it("offers every theme that comes with Lens, and is the same page in every theme", () => {
    for (const layout of ["quiet", "classic"]) {
      root.dataset.lensLayout = layout;
      render(<AppearancePage />);
      expect(within(screen.getByRole("radiogroup", { name: "Theme" })).getAllByRole("radio").map((one) => one.getAttribute("aria-label"))).toEqual(["Deco", "Starlight", "Deep Sea", "Paper", "Void"]);
      cleanup();
    }
  });
});

describe("the panels", () => {
  /** Every row that search and links can name, by the section it is found in. */
  const ROWS: Record<string, readonly string[]> = {
    themes: ["themes", "palette", "mode", "surface-finish", "live-preview"],
    typography: ["ui-font", "font-size", "chat-width", "code-font", "code-font-size", "chat-detail", "chat-senders", "density"],
    colors: ["accent", "background", "foreground", "contrast", "translucent-sidebar"],
    movement: ["moving-backgrounds", "opening-animation", "sound-when-lens-opens"],
    advanced: ["custom-themes", "import-theme", "copy-theme", "themes-folder", "reset-appearance"],
  };

  it("opens the one a section belongs to, with every row in it", () => {
    const { rerender } = render(<AppearancePage sectionId="themes" focusSeq={1} />);
    for (const [at, [section, rows]] of Object.entries(ROWS).entries()) {
      rerender(<AppearancePage sectionId={section} focusSeq={at + 2} />);
      expect(panel(), section).toBe({ typography: "text", colors: "own", movement: "movement", advanced: "more" }[section] ?? null);
      for (const row of rows) expect(document.querySelector(`[data-settings-row="${row}"]`), row).not.toBeNull();
    }
  });

  it("closes with Escape, gives the focus back and forgets the section", () => {
    const changed = vi.fn();
    render(<AppearancePage onSectionChange={changed} />);
    press("appearance-open-movement");
    expect(document.activeElement).toBe(screen.getByRole("dialog", { name: "Movement" }));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect([panel(), document.activeElement, changed.mock.calls]).toEqual([null, screen.getByTestId("appearance-open-movement"), [["themes"]]]);
  });

  it("slides a panel in once, and not again when something on the page changes", () => {
    const animate = vi.fn(() => ({ finished: Promise.resolve() }) as unknown as Animation), had = HTMLElement.prototype.animate;
    HTMLElement.prototype.animate = animate;
    try {
      render(<AppearancePage sectionId="typography" />);
      expect(panel()).toBe("text");
      animate.mockClear();
      act(() => fake.set({ activePalette: "blue" }));
      expect(animate.mock.contexts.filter((moved) => (moved as HTMLElement).matches(".lens-look-panel"))).toEqual([]);
    } finally { HTMLElement.prototype.animate = had; }
  });

  it("changes text, chat and spacing", () => {
    render(<AppearancePage sectionId="typography" />);
    fireEvent.click(screen.getByRole("button", { name: "Size of the text: more" }));
    fireEvent.click(screen.getByRole("button", { name: "Width of a line: less" }));
    fireEvent.click(screen.getByRole("button", { name: "Size of code: more" }));
    press("appearance-chat-detail-detailed");
    press("appearance-chat-senders");
    press("appearance-density-compact");
    expect(fake.now.appearance).toEqual({ ...DEFAULT_APPEARANCE, uiFontSize: 18, chatWidth: 54, codeFontSize: 14, chatDetail: "detailed", chatSenders: false, density: "compact" });
  });

  it("offers how much a chat shows only where the theme has the choice", () => {
    root.dataset.lensLayout = "classic";
    render(<AppearancePage sectionId="typography" />);
    expect(screen.queryByTestId("appearance-chat-detail-detailed")).toBeNull();
  });

  it("turns movement off one by one, and says when the computer asks for less", () => {
    render(<AppearancePage sectionId="movement" />);
    fireEvent.click(screen.getByRole("switch", { name: "Living pictures" }));
    fireEvent.click(screen.getByRole("switch", { name: "Opening" }));
    expect(fake.now.appearance).toMatchObject({ movingBackgrounds: false, openingAnimation: false });
    expect((screen.getByRole("switch", { name: "Sound of the opening" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Play the opening" }));
    expect(replayOpening).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/asks for less motion/)).toBeNull();
    cleanup();
    vi.stubGlobal("matchMedia", () => Object.assign(new EventTarget(), { matches: true }));
    render(<AppearancePage sectionId="movement" />);
    expect(screen.getByText(/asks for less motion/)).toBeTruthy();
    expect((screen.getByRole("button", { name: "Play the opening" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("lays the person's colours over the look, and takes only them back", () => {
    fake.set({ activePalette: "blue", appearance: { ...DEFAULT_APPEARANCE, surface: "matte" } });
    render(<AppearancePage sectionId="colors" />);
    const accent = screen.getByTestId("appearance-accent-hex") as HTMLInputElement;
    expect([accent.value, accent.placeholder]).toEqual(["", "From the look"]);
    fireEvent.change(accent, { target: { value: "#FF8800" } });
    press("appearance-translucent-toggle");
    fireEvent.click(screen.getByRole("button", { name: "Contrast: more" }));
    expect(fake.now.appearance).toMatchObject({ accent: "#ff8800", translucentSidebar: true, contrast: 65 });
    expect(screen.getByText("Blue with your own, Matte")).toBeTruthy();
    press("appearance-own-reset");
    expect([fake.now.appearance, fake.now.activePalette]).toEqual([{ ...DEFAULT_APPEARANCE, surface: "matte" }, "blue"]);
  });

  it("holds the looks and styles the person brought, a few at once", () => {
    Object.assign(loader, {
      themes: [{ id: "obsidian-deco", name: "Obsidian Deco" }, { id: "harbour", name: "Harbour" }], snippets: [{ id: "wide.css", name: "wide" }],
      presets: Array.from({ length: 8 }, (_, at) => ({ kind: "appearance", id: `warm-${at}`, name: `Warm ${at}`, settings: { accent: `#e8a15${at}` } })),
    });
    render(<AppearancePage />);
    press("identity-picker");
    expect(within(screen.getByRole("radiogroup", { name: "Other looks" })).getAllByRole("radio")).toHaveLength(6);
    press("preset-warm-2");
    expect([fake.now.activeThemeId, fake.now.appearance.accent, screen.getByRole("heading", { level: 1 }).textContent]).toEqual([null, "#e8a152", "Warm 2"]);
    fireEvent.click(screen.getByRole("button", { name: "Show all 9" }));
    press("preset-theme-harbour");
    expect([fake.now.activeThemeId, screen.getByRole("heading", { level: 1 }).textContent]).toEqual(["harbour", "Harbour"]);
    fireEvent.click(screen.getByRole("switch", { name: "wide" }));
    expect(loader.toggleSnippet).toHaveBeenCalledWith("wide.css", true);
    fireEvent.click(screen.getByRole("button", { name: "My folder" }));
    fireEvent.click(screen.getByRole("button", { name: "Look again" }));
    expect([loader.openFolder.mock.calls.length, loader.reload.mock.calls.length]).toEqual([1, 2]);
  });

  it("brings a look in, and refuses what is none", () => {
    render(<AppearancePage sectionId="advanced" />);
    const bring = (said: string) => {
      fireEvent.change(within(screen.getByRole("dialog", { name: "Bring in a look" })).getByRole("textbox"), { target: { value: said } });
      fireEvent.click(within(screen.getByRole("dialog", { name: "Bring in a look" })).getByRole("button", { name: "Bring in" }));
    };
    fireEvent.click(screen.getByRole("button", { name: "Bring in" }));
    bring("nothing");
    expect(screen.getByText("That is not a look from Lens.")).toBeTruthy();
    bring(JSON.stringify({ surface: "matte", accent: "#ff8800" }));
    expect(fake.now.appearance).toEqual({ ...DEFAULT_APPEARANCE, surface: "matte", accent: "#ff8800" });
    expect(screen.queryByRole("dialog", { name: "Bring in a look" })).toBeNull();
  });

  it("says when a look could not be copied", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("clipboard locked")) } });
    render(<AppearancePage sectionId="advanced" />);
    fireEvent.click(screen.getByRole("button", { name: "Copy mine" }));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ kind: "error", message: "Could not copy theme. clipboard locked" }));
    expect(logMock).toHaveBeenCalledWith("settings.appearance", "copy-theme:error", expect.objectContaining({ error: "Error: clipboard locked" }));
  });

  it("sets everything back only after asking", () => {
    fake.set({ activeThemeId: "paper", activePalette: "blue", appearance: { ...DEFAULT_APPEARANCE, uiFontSize: 20, themeMode: "light" } });
    render(<AppearancePage sectionId="advanced" />);
    press("appearance-reset");
    expect(fake.now.activeThemeId).toBe("paper");
    fireEvent.click(screen.getByRole("button", { name: "Set back" }));
    expect(fake.now).toEqual({ activeThemeId: "obsidian-deco", activePalette: null, appearance: DEFAULT_APPEARANCE });
  });
});

describe("the preview", () => {
  const frame = () => screen.queryByTestId("appearance-preview");
  const open = () => { render(<AppearancePage />); press("appearance-preview-open"); return frame()!; };

  it("shows a small Lens that follows the choices, which it carries itself", () => {
    const shown = open(), small = () => screen.getByTestId("appearance-workbench-preview").dataset;
    expect([shown.getAttribute("role"), small().surface, small().density]).toEqual(["dialog", "glass", "comfortable"]);
    fireEvent.click(within(shown).getByRole("radio", { name: "Matte" }));
    fireEvent.click(within(shown).getByRole("radio", { name: "Starlight" }));
    fireEvent.click(within(shown).getByRole("radio", { name: "Blue" }));
    expect([small().surface, ...layers()]).toEqual(["matte", "obsidian-starlight", "blue", "dark", "matte"]);
  });

  it("is moved by its bar and made larger at its corner", () => {
    const shown = open(), bar = shown.querySelector("header")!, corner = shown.querySelector(".lens-look-corner")!;
    act(() => { bar.dispatchEvent(pointer("pointerdown", 10, 10)); bar.dispatchEvent(pointer("pointermove", 310, 110)); bar.dispatchEvent(pointer("pointerup", 310, 110)); bar.dispatchEvent(pointer("pointermove", 500, 300)); });
    expect([shown.style.left, shown.style.top]).toEqual(["300px", "100px"]);
    act(() => { corner.dispatchEvent(pointer("pointerdown", 0, 0)); corner.dispatchEvent(pointer("pointermove", 480, 360)); corner.dispatchEvent(pointer("pointerup", 480, 360)); });
    expect([shown.style.width, shown.style.height]).toEqual(["480px", "360px"]);
  });

  it("goes with Escape, which first makes a large one small again", async () => {
    const shown = open();
    fireEvent.click(screen.getByRole("button", { name: "Larger" }));
    expect(shown.hasAttribute("data-large")).toBe(true);
    fireEvent.keyDown(window, { key: "Escape" });
    expect([frame()?.hasAttribute("data-large")]).toEqual([false]);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(frame()).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("appearance-preview-open")));
  });

  it("stays when it is pinned, and is there again next time", () => {
    open();
    fireEvent.click(screen.getByRole("button", { name: "Pin the preview beside the page" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect([frame()?.getAttribute("role"), frame()?.dataset.state, Boolean(frame()?.closest(".lens-look"))]).toEqual(["region", "pinned", true]);
    cleanup();
    render(<AppearancePage />);
    expect(frame()?.dataset.state).toBe("pinned");
    fireEvent.click(screen.getByRole("button", { name: "Close the preview" }));
    cleanup();
    render(<AppearancePage />);
    expect(frame()).toBeNull();
  });
});

describe("the fonts", () => {
  /** A computer that has these fonts: only then is a text as wide as they make it. */
  const has = (...names: string[]) => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    canvas = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ font: "", measureText(this: { font: string }) { return { width: names.findIndex((name) => this.font.includes(`"${name}"`)) + 1 }; } } as unknown as CanvasRenderingContext2D as never);
  };
  const names = () => screen.queryAllByRole("radio").filter((one) => one.closest(".lens-look-font-list")).map((one) => one.textContent);
  let canvas: { mockRestore(): void };
  afterEach(() => canvas.mockRestore());

  it("offers what comes with Lens, what is here and the person's own, and nothing that is missing", async () => {
    has("Ubuntu", "Quirky Hand");
    loader.fonts = [{ id: "Mine.ttf", name: "Mine" }];
    render(<AppearancePage sectionId="typography" />);
    fireEvent.click(screen.getByRole("button", { name: "Font: Google Sans" }));
    expect(names()).toEqual(["Mine", "Google Sans", "Inter", "System", "Ubuntu"]);
    const find = screen.getByRole("textbox", { name: "Find a font" });
    fireEvent.change(find, { target: { value: "Georgia" } });
    expect([names(), screen.getByText("No font with this name here.")]).toEqual([[], expect.anything()]);
    fireEvent.change(find, { target: { value: "Quirky Hand" } });
    expect(names()).toEqual(["Quirky Hand"]);
    fireEvent.click(screen.getByRole("radio", { name: "Quirky Hand" }));
    expect(fake.now.appearance.uiFont).toBe('"Quirky Hand", system-ui, sans-serif');
  });

  it("keeps a file of the person and puts it on, or says that it is no font", async () => {
    has();
    render(<AppearancePage sectionId="typography" />);
    fireEvent.click(screen.getByRole("button", { name: /^Font for code:/ }));
    const file = screen.getByLabelText("Font file"), give = () => fireEvent.change(file, { target: { files: [new File(["x"], "My-Mono.ttf")] } });
    loader.addFont.mockRejectedValueOnce(new Error("no font"));
    give();
    expect(await screen.findByRole("alert")).toHaveProperty("textContent", "This file is not a font Lens can read. Nothing was changed.");
    loader.addFont.mockResolvedValueOnce({ id: "My-Mono.ttf", name: "My Mono" });
    give();
    await waitFor(() => expect(fake.now.appearance.codeFont).toBe('"My Mono", monospace'));
  });
});
