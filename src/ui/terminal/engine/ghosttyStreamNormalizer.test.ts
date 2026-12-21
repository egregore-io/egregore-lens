import { readFile } from "node:fs/promises";
import path from "node:path";
import { GhosttyCore } from "@wterm/ghostty";
import { describe, expect, it } from "vitest";
import {
  GHOSTTY_MAX_EXACT_STYLES,
  GhosttyStreamNormalizer,
} from "./ghosttyStreamNormalizer";

type MuxHostVersion = "v1-adopted" | "v2";

/**
 * Build a realistic Nexus `MuxScreen::serialize_snapshot(2_000)` payload matching
 * either an adopted revision 1 mux-host (`5e55298f`) or a revision 2 mux-host (`main`, with
 * pending right-margin `needs_wrap` cursor restoration).
 */
function buildMuxSnapshot(
  version: MuxHostVersion,
  opts: { cols?: number; rows?: number; scrollbackLines?: number; uniqueRgbStyles?: number } = {},
): string {
  const cols = opts.cols ?? 100;
  const rows = opts.rows ?? 24;
  const scrollbackLines = opts.scrollbackLines ?? 1_976;
  const uniqueRgbStyles = opts.uniqueRgbStyles ?? 220;

  let out = "\x1b[?25l\x1b[?1049l\x1b[0m\x1b[H\x1b[2J\x1b[3J";
  for (let i = 0; i < scrollbackLines; i += 1) {
    const k = i % uniqueRgbStyles;
    const r = (k * 7) % 256;
    const g = (k * 13) % 256;
    const b = (k * 29) % 256;
    out += `  \x1b[0;38;2;${r};${g};${b}m${version} scrollback ${i}\x1b[0m\r\n`;
  }
  for (let row = 0; row < rows; row += 1) {
    const k = (row + 5) % uniqueRgbStyles;
    const r = (k * 11) % 256;
    const g = 180;
    const b = (k * 19) % 256;
    out += `  \x1b[0;38;2;${r};${g};${b}m${version} visible row ${row}\x1b[0m`;
    if (row < rows - 1) out += "\r\n";
  }
  out += "\x1b[0m\x1b[?2004h\x1b[?1l\x1b[?7h";
  if (version === "v2") {
    // revision 2 restores right-margin pending-wrap state by rewriting the last cell with its SGR.
    out += `\x1b[${rows};${cols}H\x1b[0;38;2;250;120;40m!\x1b[0m`;
  } else {
    // revision 1 restores cursor position directly without pending-wrap cell rewrite.
    out += `\x1b[${rows};1H`;
  }
  out += "\x1b[?25h";
  return out;
}

async function runRealGhostty(
  cols: number,
  rows: number,
  chunks: Array<string | Uint8Array>,
): Promise<{ error: Error | null; logs: string[]; text: string; bracketedPaste: boolean | null; linkUri?: string }> {
  const wasmPath = path.join(
    process.cwd(),
    "node_modules/@wterm/ghostty/wasm/ghostty-vt.wasm",
  );
  const wasmBytes = await readFile(wasmPath);
  const module = await WebAssembly.compile(wasmBytes);
  const decoder = new TextDecoder();
  const logs: string[] = [];
  let memory: WebAssembly.Memory | undefined;
  const instance = await WebAssembly.instantiate(module, {
    env: {
      log(ptr: number, len: number) {
        if (!memory) return;
        logs.push(decoder.decode(new Uint8Array(memory.buffer, ptr, len)));
      },
    },
  });
  memory = instance.exports.memory as WebAssembly.Memory;
  const core = new (GhosttyCore as unknown as new (
    wasm: { exports: WebAssembly.Exports; instance: WebAssembly.Instance },
    options: Record<string, unknown>,
  ) => GhosttyCore)({ exports: instance.exports, instance }, {});
  core.init(cols, rows);

  let error: Error | null = null;
  try {
    for (const chunk of chunks) {
      if (typeof chunk === "string") core.writeString(chunk);
      else core.writeRaw(chunk);
    }
    core.getCell(0, 0);
  } catch (caught) {
    error = caught instanceof Error ? caught : new Error(String(caught));
  }

  let text = "";
  if (!error) {
    const lines: string[] = [];
    for (let r = 0; r < rows; r += 1) {
      let line = "";
      for (let c = 0; c < cols; c += 1) {
        const cell = core.getCell(r, c);
        line += cell.char > 0 ? String.fromCodePoint(cell.char) : " ";
      }
      lines.push(line.trimEnd());
    }
    text = lines.join("\n").replace(/\n+$/u, "");
  }
  return {
    error,
    logs,
    text,
    bracketedPaste: error ? null : core.bracketedPaste(),
    linkUri: error ? undefined : core.getCell(0, 0).linkUri,
  };
}

describe("GhosttyStreamNormalizer", () => {
  it.each<MuxHostVersion>(["v1-adopted", "v2"])(
    "reproduces UnmarkedStyleRow on raw %s mux snapshots and restores cleanly when normalized",
    async (version) => {
      const snapshot = buildMuxSnapshot(version);

      // Control proof: unnormalized snapshot crashes real ghostty-vt.wasm with the exact error.
      const rawResult = await runRealGhostty(100, 24, [snapshot]);
      expect(rawResult.error).not.toBeNull();
      expect(
        rawResult.logs.some((line) =>
          line.includes("page integrity violation y=1 x=2 row not marked as styled"),
        ),
      ).toBe(true);

      // Fixed path: normalized snapshot restores cleanly with zero page-capacity growth or violations.
      const normalizer = new GhosttyStreamNormalizer("normal");
      const normalized = normalizer.process(snapshot);
      const fixedResult = await runRealGhostty(100, 24, [normalized]);
      expect(fixedResult.error).toBeNull();
      expect(fixedResult.logs.filter((line) => line.includes("integrity"))).toEqual([]);
      expect(fixedResult.logs.filter((line) => line.includes("adjusting page capacity"))).toEqual([]);
      expect(fixedResult.text).toContain(`${version} visible row 0`);
      expect(fixedResult.text).toContain(`${version} visible row 23`);
      expect(normalizer.exactStyleCount).toBe(GHOSTTY_MAX_EXACT_STYLES);
    },
  );

  it("prevents UnmarkedStyleRow from OSC 8 hyperlinks and ESC c (RIS) followed by alt-screen switch", async () => {
    // 1. OSC 8 hyperlinks overflowing Ghostty's 112-byte hyperlink table.
    let hyperlinkStream = "line0\r\n  \x1b[31mstyled\x1b[0m\r\n";
    for (let i = 0; i < 40; i += 1) {
      hyperlinkStream += `\x1b]8;;https://example.com/very/long/path/number/${i}\x07link${i}\x1b]8;;\x07\r\n`;
    }
    const rawHyperlinks = await runRealGhostty(100, 24, [hyperlinkStream]);
    expect(rawHyperlinks.logs.some((l) => l.includes("row not marked as styled"))).toBe(true);

    const normHyperlinks = new GhosttyStreamNormalizer("normal").process(hyperlinkStream);
    const fixedHyperlinks = await runRealGhostty(100, 24, [normHyperlinks]);
    expect(fixedHyperlinks.error).toBeNull();
    expect(fixedHyperlinks.logs.filter((l) => l.includes("integrity"))).toEqual([]);
    expect(fixedHyperlinks.text).toContain("link39");

    // 2. ESC c (RIS) on styled row y=1 x=2 followed by ?1049h alt-screen switch.
    const risStream = "line0\r\n  \x1b[2mstyled\x1b[0m\x1bc\x1b[?1049hALT SCREEN";
    const rawRis = await runRealGhostty(40, 6, [risStream]);
    expect(rawRis.logs.some((l) => l.includes("page integrity violation y=1 x=2 row not marked as styled"))).toBe(true);

    const normRis = new GhosttyStreamNormalizer("normal").process(risStream);
    const fixedRis = await runRealGhostty(40, 6, [normRis]);
    expect(fixedRis.error).toBeNull();
    expect(fixedRis.logs.filter((l) => l.includes("integrity"))).toEqual([]);
    expect(fixedRis.text).toContain("ALT SCREEN");
  });

  it("keeps a single short OSC 8 link actionable in normal terminal output", async () => {
    const uri = "https://x.test";
    const stream = `\x1b]8;;${uri}\x07Docs\x1b]8;;\x07`;
    const raw = await runRealGhostty(40, 24, [stream]);
    expect(raw.error).toBeNull();
    expect(raw.linkUri).toBe(uri);

    const normalized = await runRealGhostty(40, 24, [new GhosttyStreamNormalizer().process(stream)]);
    expect(normalized.error).toBeNull();
    expect(normalized.text).toBe("Docs");
    expect(normalized.linkUri).toBe(uri);
  });

  it("preserves terminal reset semantics after a scroll region and bracketed paste were enabled", async () => {
    const stream = "\x1b[5;20r\x1b[?6h\x1b[?2004hbefore\x1bcready";
    const raw = await runRealGhostty(40, 24, [stream]);
    expect(raw.error).toBeNull();
    expect(raw.text).toBe("ready");
    expect(raw.bracketedPaste).toBe(false);

    const normalizer = new GhosttyStreamNormalizer();
    const normalized = await runRealGhostty(40, 24, [normalizer.process(stream)]);
    expect(normalized.error).toBeNull();
    expect({ text: normalized.text, bracketedPaste: normalized.bracketedPaste })
      .toEqual({ text: raw.text, bracketedPaste: raw.bracketedPaste });
  });

  it("handles chunk-split SGR, OSC 8, RIS, non-OSC-8 notices, and multi-byte UTF-8 without corruption", () => {
    const normalizer = new GhosttyStreamNormalizer("normal");
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();

    const utf8 = encoder.encode("你好世界");
    const chunks: Uint8Array[] = [
      encoder.encode("\x1b]0;Nexus: bus message waiting: 1\x07"),
      encoder.encode("\x1b]8;;https://ex"),
      encoder.encode("ample.com\x1b"),
      encoder.encode("\\LinkText\x1b]8;;\x07"),
      encoder.encode("\x1b]8;;https://second.example\x07Second\x1b]8;;\x07"),
      encoder.encode("\x1b]8;;https://over"),
      encoder.encode("flow.example\x1b"),
      encoder.encode("\\OverflowText\x1b]8;;\x07"),
      encoder.encode("\x1b]80;keep-osc-80\x07"),
      encoder.encode("\x1b[38;2;12"),
      encoder.encode("3;45;67mRGB"),
      utf8.slice(0, 2),
      utf8.slice(2),
      encoder.encode("\x1b"),
      encoder.encode("cAfterReset"),
    ];

    const outputParts = chunks.map((chunk) => normalizer.process(chunk));
    const totalLen = outputParts.reduce((sum, part) => sum + part.byteLength, 0);
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of outputParts) {
      combined.set(part, offset);
      offset += part.byteLength;
    }
    const text = decoder.decode(combined);

    expect(text).toContain("\x1b]0;Nexus: bus message waiting: 1\x07");
    expect(text).toContain("\x1b]8;;https://example.com\x1b\\LinkText\x1b]8;;\x07");
    expect(text).toContain("\x1b]8;;https://second.example\x07Second\x1b]8;;\x07");
    expect(text).not.toContain("https://overflow.example");
    expect(text).toContain("OverflowText");
    expect(text).toContain("\x1b]80;keep-osc-80\x07");
    expect(text).toContain("\x1b[0;38;2;123;45;67mRGB你好世界");
    expect(text).toContain("\x1b[0m\x1b[2J\x1b[3J\x1b[?1049l\x1b[0m\x1b[2J\x1b[3J\x1bcAfterReset");
  });

  it("bounds an oversized single OSC 8 link label without triggering page capacity growth or UnmarkedStyleRow", async () => {
    const uri = "https://x.test/long";
    const stream = `line0\r\n  \x1b[31mstyled\x1b[0m\r\n\x1b]8;;${uri}\x07${"a".repeat(1_000)}\x1b]8;;\x07`;
    const raw = await runRealGhostty(100, 24, [stream]);
    expect(raw.error).not.toBeNull();
    expect(raw.logs.some((line) => line.includes("row not marked as styled"))).toBe(true);

    const normalized = await runRealGhostty(100, 24, [new GhosttyStreamNormalizer("normal").process(stream)]);
    expect(normalized.error).toBeNull();
    expect(normalized.logs.filter((line) => line.includes("integrity"))).toEqual([]);
    expect(normalized.logs.filter((line) => line.includes("adjusting page capacity"))).toEqual([]);
    expect(normalized.text).toContain("a".repeat(100));
  });

  it("resets SGR after leaving alt-screen before RIS even when saved SGR had background color", async () => {
    const stream = "\x1b[41m\x1b7  bgstyled\r\n  row1\x1b[?1049h\x1b[32malt\x1b[?2004h\x1bc\x1b[?1049hAFTER";
    const normalized = await runRealGhostty(40, 24, [new GhosttyStreamNormalizer("normal").process(stream)]);
    expect(normalized.error).toBeNull();
    expect(normalized.logs.filter((line) => line.includes("integrity"))).toEqual([]);
    expect(normalized.bracketedPaste).toBe(false);
    expect(normalized.text).toContain("AFTER");
  });

  it("re-emits SGR cleanly after ?1049l and ESC 8 restore", () => {
    const normalizer = new GhosttyStreamNormalizer("normal");
    const decoder = new TextDecoder();
    const out = decoder.decode(
      normalizer.process("\x1b[31mA\x1b[?1049h\x1b[32mB\x1b[?1049l\x1b[32mC"),
    );
    // After ?1049l restores primary (red), re-selecting green MUST still emit \x1b[0;32m.
    expect(out).toBe("\x1b[0;31mA\x1b[?1049h\x1b[0;32mB\x1b[?1049l\x1b[0;32mC");
  });

  it("safe-redraw mode strips all SGR, OSC 8, and REP while preserving readable text", async () => {
    const normalizer = new GhosttyStreamNormalizer("safe-redraw");
    const raw =
      "\x1b[?25l\x1b[?1049l\x1b[0m\x1b[H\x1b[2J\x1b[3J" +
      "\x1b]8;;https://example.com\x07\x1b[38;2;200;50;50mSafe\x1b[0m\x1b]8;;\x07" +
      " \x1b[2mLine\x1b[0m\r\nA\x1b[3bOK\x1b[?25h";
    const cleaned = normalizer.process(raw);
    const decoded = new TextDecoder().decode(cleaned);
    expect(decoded).not.toMatch(/\x1b\[[0-9;:]*m/);
    expect(decoded).not.toContain("https://example.com");
    expect(decoded).not.toContain("\x1b[3b");

    const result = await runRealGhostty(40, 6, [cleaned]);
    expect(result.error).toBeNull();
    expect(result.text).toContain("Safe Line");
    expect(result.text).toContain("AOK");
  });
});
