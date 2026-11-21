// C36 descriptor validation: exact host bounds; anything over-bound,
// malformed, unknown or carrying extra fields is treated as ABSENT (null).
import { describe, expect, it } from "vitest";
import type { ExtensionSurfaceContribution } from "@/ports";
import {
  SURFACE_HEADER_BOUNDS,
  SURFACE_HEADER_GLYPH_IDS,
  assertSurfaceHeaderDeclaration,
  validateSurfaceHeaderDescriptor,
} from "./surfaceHeaderDescriptor";

const v = validateSurfaceHeaderDescriptor;

describe("surface header descriptor validation", () => {
  it("pins the contract bounds", () => {
    expect(SURFACE_HEADER_BOUNDS).toEqual({
      title: 120,
      subtitle: 80,
      statusLabel: 40,
      seed: 256,
      aggregateBytes: 1024,
    });
    expect([...SURFACE_HEADER_GLYPH_IDS].sort()).toEqual(
      ["agent", "chat", "file", "folder", "terminal", "thread", "web"],
    );
  });

  it("accepts every field at its bound and returns a frozen copy", () => {
    const raw = {
      title: "t".repeat(120),
      subtitle: "s".repeat(80),
      leading: { kind: "avatar", seed: "a".repeat(256) },
      status: { tone: "positive", label: "l".repeat(40) },
    };
    const out = v(raw);
    expect(out).toEqual(raw);
    expect(out).not.toBe(raw);
    expect(Object.isFrozen(out)).toBe(true);
    expect(Object.isFrozen(out?.leading)).toBe(true);
    expect(Object.isFrozen(out?.status)).toBe(true);
  });

  it("accepts an empty descriptor and glyph leading from the allowlist", () => {
    expect(v({})).toEqual({});
    for (const id of SURFACE_HEADER_GLYPH_IDS) {
      expect(v({ leading: { kind: "glyph", id } })).toEqual({ leading: { kind: "glyph", id } });
    }
    for (const tone of ["neutral", "positive", "warning", "danger"]) {
      expect(v({ status: { tone, label: "x" } })).toEqual({ status: { tone, label: "x" } });
    }
  });

  it("removes control characters, then trims, before measuring text", () => {
    expect(v({ title: "  bo\u0007b\u001b \n", subtitle: "\tclaude\u007f", status: { tone: "neutral", label: "\u0085off\u009fline " } }))
      .toEqual({ title: "bravo", subtitle: "claude", status: { tone: "neutral", label: "offline" } });
    // 120 code points plus removable controls still fits.
    expect(v({ title: `\u0000${"t".repeat(120)}\u0001` })?.title).toBe("t".repeat(120));
  });

  it("measures text in code points", () => {
    const astral = "\u{1F916}"; // one code point, two UTF-16 units
    expect(v({ title: astral.repeat(120) })?.title).toBe(astral.repeat(120));
    expect(v({ title: astral.repeat(121) })).toBeNull();
  });

  it.each([
    ["title over 120", { title: "t".repeat(121) }],
    ["subtitle over 80", { subtitle: "s".repeat(81) }],
    ["status label over 40", { status: { tone: "neutral", label: "l".repeat(41) } }],
    ["seed over 256", { leading: { kind: "avatar", seed: "a".repeat(257) } }],
  ])("treats %s as absent", (_label, raw) => {
    expect(v(raw)).toBeNull();
  });

  it("treats an aggregate over 1 KiB as absent even when every field is in bounds", () => {
    // 3-byte UTF-8 code points: 120 + 80 + 40 + 256 = 496 code points, ~1.5 KiB.
    const k = "雪";
    const raw = {
      title: k.repeat(120),
      subtitle: k.repeat(80),
      leading: { kind: "avatar", seed: k.repeat(256) },
      status: { tone: "neutral", label: k.repeat(40) },
    };
    expect(new TextEncoder().encode(JSON.stringify(raw)).length).toBeGreaterThan(1024);
    expect(v(raw)).toBeNull();
    // Shrinking the other fields brings the same seed back under the bound.
    expect(v({ ...raw, title: "t", subtitle: "s", status: { tone: "neutral", label: "l" } })).not.toBeNull();
    expect(v({ title: k.repeat(120), leading: { kind: "avatar", seed: "a".repeat(256) } })).not.toBeNull();
  });

  it.each([
    ["null", null],
    ["a string", "bravo"],
    ["an array", [{ title: "bravo" }]],
    ["a class instance", new (class Descriptor { title = "bravo"; })()],
    ["an extra top-level field", { title: "bravo", href: "https://example.invalid" }],
    ["an extra leading field", { leading: { kind: "avatar", seed: "s", src: "x.png" } }],
    ["an extra status field", { status: { tone: "neutral", label: "x", onClick: "y" } }],
    ["a non-string title", { title: 5 }],
    ["an empty title", { title: "" }],
    ["a title of only controls and spaces", { title: " \u0007 " }],
    ["an unknown glyph id", { leading: { kind: "glyph", id: "rocket" } }],
    ["an inherited glyph id", { leading: { kind: "glyph", id: "toString" } }],
    ["an unknown leading kind", { leading: { kind: "image", seed: "s" } }],
    ["a seed with a control character", { leading: { kind: "avatar", seed: "a\u0000b" } }],
    ["an empty seed", { leading: { kind: "avatar", seed: "" } }],
    ["an unknown tone", { status: { tone: "success", label: "x" } }],
    ["a status without label", { status: { tone: "neutral" } }],
    ["a null leading", { leading: null }],
  ])("treats %s as absent", (_label, raw) => {
    expect(v(raw)).toBeNull();
  });

  it("treats a throwing getter as absent", () => {
    const raw = {};
    Object.defineProperty(raw, "title", { enumerable: true, get() { throw new Error("boom"); } });
    expect(v(raw)).toBeNull();
  });

  it("treats undefined fields as omitted", () => {
    expect(v({ title: undefined, subtitle: "s" })).toEqual({ subtitle: "s" });
  });
});

describe("surface header declaration gate (registration)", () => {
  const base: ExtensionSurfaceContribution = {
    id: "conversation",
    label: "Conversation",
    description: "d",
    preferredChrome: "main",
    preferredSlot: "main",
    headerInset: "offset",
    Render: () => null,
  };
  const factory = () => ({ getSnapshot: () => null, subscribe: () => () => undefined });

  it("accepts a declared factory and a non-participating surface", () => {
    expect(() => assertSurfaceHeaderDeclaration("lens.x", { ...base, header: "descriptor", headerFactory: factory })).not.toThrow();
    expect(() => assertSurfaceHeaderDeclaration("lens.x", base)).not.toThrow();
    expect(() =>
      assertSurfaceHeaderDeclaration("lens.x", { ...base, HeaderControls: () => null }),
    ).not.toThrow();
  });

  it("rejects a declaration without a factory", () => {
    expect(() => assertSurfaceHeaderDeclaration("lens.x", { ...base, header: "descriptor" }))
      .toThrow(/declares header "descriptor" but supplies no headerFactory/);
  });

  it("rejects an undeclared factory", () => {
    expect(() => assertSurfaceHeaderDeclaration("lens.x", { ...base, headerFactory: factory }))
      .toThrow(/supplies a headerFactory without declaring header "descriptor"/);
  });

  it("rejects an explicit HeaderControls title seat together with a descriptor", () => {
    expect(() =>
      assertSurfaceHeaderDeclaration("lens.x", {
        ...base,
        header: "descriptor",
        headerFactory: factory,
        HeaderControls: () => null,
      }),
    ).toThrow(/both an explicit HeaderControls title seat and a header descriptor/);
  });

  it("rejects an unknown declaration value", () => {
    expect(() =>
      assertSurfaceHeaderDeclaration("lens.x", {
        ...base,
        header: "custom" as "descriptor",
        headerFactory: factory,
      }),
    ).toThrow(/header must be "descriptor"/);
  });
});

describe("surface header subtitle mark (Amendment 1)", () => {
  const mark = { id: "codex", label: "Codex, online", tooltip: "Online", emphasis: "normal" };

  it("keeps a valid mark beside its fallback subtitle", () => {
    expect(v({ subtitle: "codex", subtitleMark: mark })).toEqual({ subtitle: "codex", subtitleMark: mark });
    expect(v({ subtitle: "codex", subtitleMark: { ...mark, id: "Claude-Code" } })?.subtitleMark?.id).toBe("Claude-Code");
  });

  it.each([
    ["an over-long label", { ...mark, label: "l".repeat(81) }],
    ["an extra field", { ...mark, href: "x" }],
    ["a bad emphasis", { ...mark, emphasis: "loud" }],
    ["a string", "codex"],
  ])("drops %s on its own and keeps the descriptor", (_label, raw) => {
    expect(v({ title: "bravo", subtitle: "codex", subtitleMark: raw })).toEqual({ title: "bravo", subtitle: "codex" });
  });

  it("counts the mark inside the 1 KiB aggregate", () => {
    const k = "\u96ea";
    const big = {
      title: k.repeat(120),
      subtitle: k.repeat(80),
      subtitleMark: { id: "codex", label: k.repeat(80), tooltip: k.repeat(40) },
    };
    expect(v({ title: big.title, subtitle: big.subtitle })).not.toBeNull();
    expect(v(big)).toBeNull();
  });
});
