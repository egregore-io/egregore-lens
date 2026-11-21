// @vitest-environment jsdom
// C36/C35 Amendment 1: the shared bounded presentation mark (header
// `subtitleMark`, Fleet `detailMark`): exact-id registry, bounds, fallback
// text, accessible name, tooltip on hover and keyboard focus, emphasis
// treatment from declared theme tokens, perceivable contrast in both themes.
import { readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import registry from "@/ui/design/tokens/designTokenRegistry.json";
import { isProviderLogoId, ProviderLogo } from "@/ui/components/ProviderLogo";
import {
  PRESENTATION_MARK_BOUNDS,
  PresentationMarkView,
  validatePresentationMark,
} from "./PresentationMark";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const v = validatePresentationMark;
const ONLINE = { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" } as const;

describe("presentation mark validation", () => {
  it("pins the bounds and normalises emphasis", () => {
    expect(PRESENTATION_MARK_BOUNDS).toEqual({ id: 64, label: 80, tooltip: 40 });
    expect(v({ id: "codex", label: "Codex, online", tooltip: "Online" })).toEqual(ONLINE);
    const mark = v({ id: "opencode", label: `\u0007 ${"l".repeat(80)} `, tooltip: `\t${"t".repeat(40)}`, emphasis: "muted" });
    expect(mark).toEqual({ id: "opencode", label: "l".repeat(80), tooltip: "t".repeat(40), emphasis: "muted" });
    expect(Object.isFrozen(mark)).toBe(true);
  });

  it.each([
    ["a label over 80", { ...ONLINE, label: "l".repeat(81) }],
    ["a tooltip over 40", { ...ONLINE, tooltip: "t".repeat(41) }],
    ["an empty label", { ...ONLINE, label: " \u0001 " }],
    ["a missing tooltip", { id: "codex", label: "Codex" }],
    ["an unknown emphasis", { ...ONLINE, emphasis: "bright" }],
    ["an extra field", { ...ONLINE, src: "https://example.invalid/logo.svg" }],
    ["a non-string id", { ...ONLINE, id: 7 }],
    ["an empty id", { ...ONLINE, id: "" }],
    ["a class instance", new (class { id = "codex"; label = "Codex"; tooltip = "Online"; })()],
    ["null", null],
  ])("treats %s as malformed", (_label, raw) => {
    expect(v(raw)).toBeNull();
  });

  it("bounds the id before it is retained", () => {
    expect(v({ ...ONLINE, id: "x".repeat(64) })?.id).toBe("x".repeat(64));
    expect(v({ ...ONLINE, id: "x".repeat(65) })).toBeNull();
    expect(v({ ...ONLINE, id: "x".repeat(1024 * 1024) })).toBeNull();
    expect(v({ ...ONLINE, id: "co\u0000dex" })).toBeNull();
  });

  it("keeps a well-formed mark whose id is not in the registry (it renders its fallback text)", () => {
    expect(v({ ...ONLINE, id: "Claude-Code" })).toEqual({ ...ONLINE, id: "Claude-Code" });
  });
});

describe("closed mark-id registry", () => {
  it("is exact: no case folding and no model-suffix stripping", () => {
    for (const id of ["claude-code", "codex", "opencode"]) expect(isProviderLogoId(id)).toBe(true);
    for (const id of ["Claude-Code", "CODEX", "codex:gpt-5", " codex", "codex ", "claude", "toString", "__proto__", ""]) {
      expect(isProviderLogoId(id), id).toBe(id === "claude");
    }
  });
});

describe("presentation mark rendering", () => {
  it("draws a known mark as a labelled, informational image with no text and no button", () => {
    render(<PresentationMarkView mark={ONLINE} fallbackText="codex" />);
    const mark = screen.getByRole("img", { name: "Codex, online" });
    expect(mark.tagName).toBe("SPAN");
    expect(mark.getAttribute("data-presentation-mark")).toBe("codex");
    expect(mark.getAttribute("tabindex")).toBe("0");
    expect(mark.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(mark.textContent).toBe("");
    expect(document.querySelector("button")).toBeNull();
    expect(mark.innerHTML).toBe(renderToStaticMarkup(<ProviderLogo providerKey="codex" size={14} className="lens-shell-glyph-sm" />));
  });

  it.each(["Claude-Code", "codex:gpt-5", "rocket"])(
    "falls back to the plain text for the unknown id %j, keeping the label and tooltip",
    async (id) => {
      render(<PresentationMarkView mark={{ ...ONLINE, id }} fallbackText="codex" />);
      const mark = screen.getByRole("img", { name: "Codex, online" });
      expect(mark.getAttribute("data-presentation-mark")).toBe("text");
      expect(mark.querySelector("svg")).toBeNull();
      expect(mark.textContent).toBe("codex");
      // Fallback text keeps the surrounding colour: no emphasis treatment.
      expect(mark.getAttribute("style")).toBeNull();
      act(() => mark.focus());
      expect((await screen.findAllByText("Online")).length).toBeGreaterThan(0);
    },
  );

  it("shows its tooltip on keyboard focus through the tooltip primitive", async () => {
    render(<PresentationMarkView mark={ONLINE} fallbackText="codex" />);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => screen.getByRole("img", { name: "Codex, online" }).focus());
    expect((await screen.findByRole("tooltip")).textContent).toBe("Online");
    act(() => screen.getByRole("img", { name: "Codex, online" }).blur());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("shows its tooltip on hover", async () => {
    vi.useFakeTimers();
    render(<PresentationMarkView mark={{ ...ONLINE, tooltip: "Offline", label: "Codex, offline", emphasis: "muted" }} fallbackText="codex" />);
    fireEvent.pointerMove(screen.getByRole("img", { name: "Codex, offline" }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("Offline");
  });

  it("respects Escape for a parent-owned focus episode; a later focus or hover reopens", async () => {
    vi.useFakeTimers();
    const Row = ({ focused }: { focused: boolean }) => (
      <button type="button">
        <PresentationMarkView mark={ONLINE} fallbackText="codex" focusable={false} open={focused} />
      </button>
    );
    const view = render(<Row focused />);
    expect(screen.getByRole("tooltip").textContent).toBe("Online");
    fireEvent.keyDown(screen.getByRole("button"), { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    // Still the same focus episode: it stays dismissed.
    view.rerender(<Row focused />);
    expect(screen.queryByRole("tooltip")).toBeNull();
    // A genuinely later hover reopens it.
    fireEvent.pointerMove(screen.getByRole("img", { name: "Codex, online" }));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole("tooltip").textContent).toBe("Online");
    fireEvent.keyDown(screen.getByRole("button"), { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
    // A later focus episode (blur, then focus again) reopens it too.
    view.rerender(<Row focused={false} />);
    view.rerender(<Row focused />);
    expect(screen.getByRole("tooltip").textContent).toBe("Online");
    // Still no tab stop of its own.
    expect(screen.getByRole("img", { name: "Codex, online" }).hasAttribute("tabindex")).toBe(false);
  });

  it("opens from a parent-owned focus when it is not a tab stop of its own", () => {
    const view = render(<PresentationMarkView mark={ONLINE} fallbackText="codex" focusable={false} />);
    const mark = screen.getByRole("img", { name: "Codex, online" });
    expect(mark.hasAttribute("tabindex")).toBe(false);
    expect(screen.queryByRole("tooltip")).toBeNull();
    view.rerender(<PresentationMarkView mark={ONLINE} fallbackText="codex" focusable={false} open />);
    expect(screen.getByRole("tooltip").textContent).toBe("Online");
  });

  it("draws normal unmodified and muted with the one shared treatment", () => {
    render(
      <>
        <PresentationMarkView mark={ONLINE} fallbackText="codex" />
        <PresentationMarkView mark={{ ...ONLINE, label: "Codex, offline", tooltip: "Offline", emphasis: "muted" }} fallbackText="codex" />
      </>,
    );
    const normal = screen.getByRole("img", { name: "Codex, online" });
    const muted = screen.getByRole("img", { name: "Codex, offline" });
    expect(normal.getAttribute("data-emphasis")).toBe("normal");
    expect(normal.style.filter).toBe("");
    expect(normal.style.opacity).toBe("");
    expect(normal.style.color).toBe("var(--lens-text-primary)");
    expect(muted.getAttribute("data-emphasis")).toBe("muted");
    expect(muted.style.filter).toBe("grayscale(1)");
    expect(muted.style.opacity).toBe("var(--lens-mark-muted-opacity)");
    expect(muted.style.color).toBe("var(--lens-text-primary)");
  });
});

// --- theme tokens and contrast -------------------------------------------------

function themeTokens(): Record<"dark" | "light", Map<string, string>> {
  const css = readFileSync(resolvePath(process.cwd(), "src/ui/design/foundations/tokens.css"), "utf8");
  const scopeTokens = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    const body = css.slice(start, css.indexOf("\n  }", start));
    return new Map([...body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]));
  };
  const dark = scopeTokens(":root");
  return { dark, light: new Map([...dark, ...scopeTokens(':root[data-theme="light"]')]) };
}

function rgb(hex: string): [number, number, number] {
  const value = hex.replace("#", "");
  return [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16)) as [number, number, number];
}

function luminance([r, g, b]: [number, number, number]): number {
  const linear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** The colours a mark actually paints (masks and clip paths excluded). */
function markColours(id: string, currentColor: string): [number, number, number][] {
  const markup = renderToStaticMarkup(<ProviderLogo providerKey={id} size={14} />)
    .replace(/<mask[\s\S]*?<\/mask>/g, "")
    .replace(/<clipPath[\s\S]*?<\/clipPath>/g, "");
  const fills = [...markup.matchAll(/fill="([^"]+)"/g)].map((match) => match[1]!);
  return fills
    .filter((fill) => fill !== "none")
    .map((fill) => rgb(fill === "currentColor" ? currentColor : fill));
}

/** grayscale(1) then opacity over the background, as the muted treatment. */
function muted(colour: [number, number, number], bg: [number, number, number], opacity: number) {
  const [r, g, b] = colour;
  const grey = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return bg.map((channel) => Math.round(opacity * grey + (1 - opacity) * channel)) as [number, number, number];
}

describe("mark theme tokens", () => {
  it("declares the muted opacity token in the shipped foundation and registry", () => {
    const themes = themeTokens();
    for (const theme of ["dark", "light"] as const) {
      expect(themes[theme].get("--lens-mark-muted-opacity"), theme).toBe("0.55");
      expect(themes[theme].get("--lens-text-primary"), theme).toMatch(/^#[0-9a-f]{6}$/i);
    }
    const entry = registry.tokens.find((token) => token.name === "--lens-mark-muted-opacity");
    expect(entry).toMatchObject({
      source: "foundation",
      foundationFiles: ["src/ui/design/foundations/tokens.css"],
      runtimeWriter: false,
    });
  });

  // REGRESSION PINS, not accessibility conformance: the floors (2.5:1 normal,
  // 1.5:1 muted, against --lens-bg-primary) only record that today's shipped
  // marks and token stay visibly drawn and that muted stays below normal.
  // They do not certify WCAG non-text contrast (the Claude brand colour is
  // about 2.8:1 on the light background).
  it.each(["claude-code", "codex", "opencode"])(
    "regression pin (not a11y conformance): %s stays drawn in light and dark, muted below normal",
    (id) => {
      const themes = themeTokens();
      const opacity = Number(themes.dark.get("--lens-mark-muted-opacity"));
      for (const theme of ["dark", "light"] as const) {
        const bg = rgb(themes[theme].get("--lens-bg-primary")!);
        const colours = markColours(id, themes[theme].get("--lens-text-primary")!);
        expect(colours.length, `${id} paints`).toBeGreaterThan(0);
        const normal = Math.max(...colours.map((colour) => contrast(colour, bg)));
        const dim = Math.max(...colours.map((colour) => contrast(muted(colour, bg, opacity), bg)));
        expect(normal, `${id} ${theme} normal`).toBeGreaterThanOrEqual(2.5);
        expect(dim, `${id} ${theme} muted`).toBeGreaterThanOrEqual(1.5);
        expect(dim, `${id} ${theme} muted < normal`).toBeLessThan(normal);
      }
    },
  );

  it("draws Codex with currentColor, so it follows the theme text token", () => {
    const markup = renderToStaticMarkup(<ProviderLogo providerKey="codex" size={14} />);
    expect(markup).toContain('fill="currentColor"');
    const themes = themeTokens();
    expect(themes.dark.get("--lens-text-primary")).not.toBe(themes.light.get("--lens-text-primary"));
  });
});
