/**
 * Stateful streaming VT normalizer guarding `@wterm/ghostty` (`ghostty-vt.wasm`).
 *
 * Root cause (T-664):
 * The pinned `ghostty-vt.wasm` (`@wterm/ghostty@0.3.0`) runs with Zig page-integrity
 * assertions enabled and allocates each page with a 128-entry StyleSet (growing at
 * 104 distinct styles) and a 112-byte hyperlink table. Reallocating page capacity
 * (`adjustCapacity`) across multi-page snapshots (e.g. Nexus's 2,000-line v1/v2 mux
 * snapshots with >103 distinct RGB SGR styles, or OSC 8 hyperlinks), or issuing full
 * reset (`ESC c` / RIS) on styled rows before an alt-screen switch (`CSI ?1049h`),
 * trips `page integrity violation y=... x=... row not marked as styled`
 * (`error.UnmarkedStyleRow`) and traps the WASM instance.
 *
 * This normalizer operates on raw UTF-8 byte chunks without corrupting multi-byte
 * characters split across chunks:
 * - `"normal"` mode preserves exact truecolor/256-color/attribute SGR styles up to a
 *   strict per-instance budget (`MAX_EXACT_STYLES = 76`) and maps any overflow styles
 *   into a fixed 19-entry ANSI fallback set (`76 + 19 = 95 < 104`), preserves safe
 *   OSC 8 hyperlinks within Ghostty's zero-reallocation per-page hyperlink budget
 *   (dropping overflowing tags while keeping label text), and clears styled cells
 *   before emitting real `ESC c` (RIS) so full VT/input mode reset semantics stay intact.
 * - `"safe-redraw"` mode (bounded fallback if a snapshot still faults during recovery;
 *   deliberately stays active for that fallback engine instance's lifetime so the WASM
 *   instance remains at `style_id = 0`) strips all SGR styles, OSC 8 hyperlinks, and
 *   `CSI b` repeat sequences, and clears screens before real `ESC c` (RIS).
 */

export type GhosttyStreamMode = "normal" | "safe-redraw";

type ColorValue =
  | { kind: "default" }
  | { kind: "ansi"; code: number } // 0..15 (0..7 standard, 8..15 bright)
  | { kind: "indexed"; index: number } // 0..255
  | { kind: "rgb"; r: number; g: number; b: number };

type SgrState = {
  bold: boolean;
  dim: boolean;
  italic: boolean;
  underline: boolean;
  blink: boolean;
  inverse: boolean;
  hidden: boolean;
  strikeout: boolean;
  fg: ColorValue;
  bg: ColorValue;
};

const DEFAULT_COLOR: ColorValue = { kind: "default" };

function createDefaultSgr(): SgrState {
  return {
    bold: false,
    dim: false,
    italic: false,
    underline: false,
    blink: false,
    inverse: false,
    hidden: false,
    strikeout: false,
    fg: DEFAULT_COLOR,
    bg: DEFAULT_COLOR,
  };
}

function cloneSgr(state: SgrState): SgrState {
  return { ...state };
}

function isDefaultSgr(state: SgrState): boolean {
  return (
    !state.bold &&
    !state.dim &&
    !state.italic &&
    !state.underline &&
    !state.blink &&
    !state.inverse &&
    !state.hidden &&
    !state.strikeout &&
    state.fg.kind === "default" &&
    state.bg.kind === "default"
  );
}

// Ghostty triggers Page.adjustCapacity at 104 distinct non-default styles per page.
// Keeping exact styles <= 76 plus at most 19 fixed fallback styles (16 ANSI fg +
// bold/dim/inverse) guarantees total distinct styles <= 95 < 104 for the entire
// lifetime of a GhosttyCore instance.
export const GHOSTTY_MAX_EXACT_STYLES = 76;
// Ghostty's initial per-page hyperlink storage holds 2 distinct entries, 64 hyperlinked
// cells, and 2,048 URI/id string bytes before invoking Page.adjustCapacity. Staying
// strictly below each limit preserves normal clickable links with zero capacity growth.
export const GHOSTTY_MAX_HYPERLINK_ENTRIES = 2;
export const GHOSTTY_MAX_HYPERLINK_CELLS = 56;
export const GHOSTTY_MAX_HYPERLINK_STRING_BYTES = 1_536;
const MAX_CSI_BUF = 512;
const MAX_OSC_BUF = 8_192;
const MAX_ST_STRING_BUF = 8_192;

// Clear styled cells on active and primary screens (resetting SGR *after* leaving
// ?1049 so any saved SGR cannot survive into primary erase), then emit real ESC c
// (RIS) so Ghostty natively resets all VT input/terminal modes (bracketed paste,
// scroll region, origin mode, cursor, charsets, etc.).
const SAFE_RIS_NORMAL = new TextEncoder().encode(
  "\x1b[0m\x1b[2J\x1b[3J\x1b[?1049l\x1b[0m\x1b[2J\x1b[3J\x1bc",
);
const SAFE_RIS_PLAIN = new TextEncoder().encode(
  "\x1b[2J\x1b[3J\x1b[?1049l\x1b[2J\x1b[3J\x1bc",
);
const OSC8_CLOSE = new TextEncoder().encode("\x1b]8;;\x07");

const ANSI16_RGB: readonly [number, number, number][] = [
  [0, 0, 0],       // 0 black (30)
  [170, 0, 0],     // 1 red (31)
  [0, 170, 0],     // 2 green (32)
  [170, 85, 0],    // 3 yellow (33)
  [0, 0, 170],     // 4 blue (34)
  [170, 0, 170],   // 5 magenta (35)
  [0, 170, 170],   // 6 cyan (36)
  [170, 170, 170], // 7 white (37)
  [85, 85, 85],    // 8 bright black (90)
  [255, 85, 85],   // 9 bright red (91)
  [85, 255, 85],   // 10 bright green (92)
  [255, 255, 85],  // 11 bright yellow (93)
  [85, 85, 255],   // 12 bright blue (94)
  [255, 85, 255],  // 13 bright magenta (95)
  [85, 255, 255],  // 14 bright cyan (96)
  [255, 255, 255], // 15 bright white (97)
];

const CUBE_LEVELS = [0, 95, 135, 175, 215, 255] as const;

function colorToRgb(color: ColorValue): [number, number, number] | null {
  switch (color.kind) {
    case "default":
      return null;
    case "ansi":
      return ANSI16_RGB[color.code & 15] ?? ANSI16_RGB[7]!;
    case "indexed": {
      const idx = Math.max(0, Math.min(255, color.index));
      if (idx < 16) return ANSI16_RGB[idx]!;
      if (idx < 232) {
        const n = idx - 16;
        const r = CUBE_LEVELS[Math.floor(n / 36)]!;
        const g = CUBE_LEVELS[Math.floor((n % 36) / 6)]!;
        const b = CUBE_LEVELS[n % 6]!;
        return [r, g, b];
      }
      const gray = 8 + (idx - 232) * 10;
      return [gray, gray, gray];
    }
    case "rgb":
      return [color.r, color.g, color.b];
  }
}

function nearestAnsi16FgCode(color: ColorValue): number {
  if (color.kind === "ansi") {
    return color.code < 8 ? 30 + color.code : 90 + (color.code - 8);
  }
  const rgb = colorToRgb(color);
  if (!rgb) return 37;
  const [r, g, b] = rgb;
  let bestIdx = 7;
  let bestDist = Infinity;
  for (let i = 0; i < ANSI16_RGB.length; i += 1) {
    const [ar, ag, ab] = ANSI16_RGB[i]!;
    const dr = r - ar;
    const dg = g - ag;
    const db = b - ab;
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx < 8 ? 30 + bestIdx : 90 + (bestIdx - 8);
}

function formatColorParam(color: ColorValue, isFg: boolean): string {
  switch (color.kind) {
    case "default":
      return "";
    case "ansi": {
      const base = color.code < 8 ? (isFg ? 30 : 40) + color.code : (isFg ? 90 : 100) + (color.code - 8);
      return `;${base}`;
    }
    case "indexed":
      return `;${isFg ? 38 : 48};5;${color.index}`;
    case "rgb":
      return `;${isFg ? 38 : 48};2;${color.r};${color.g};${color.b}`;
  }
}

function formatCanonicalSgr(state: SgrState): string {
  if (isDefaultSgr(state)) return "\x1b[0m";
  let out = "\x1b[0";
  if (state.bold) out += ";1";
  if (state.dim) out += ";2";
  if (state.italic) out += ";3";
  if (state.underline) out += ";4";
  if (state.blink) out += ";5";
  if (state.inverse) out += ";7";
  if (state.hidden) out += ";8";
  if (state.strikeout) out += ";9";
  out += formatColorParam(state.fg, true);
  out += formatColorParam(state.bg, false);
  out += "m";
  return out;
}

function formatFallbackSgr(state: SgrState): string {
  if (isDefaultSgr(state)) return "\x1b[0m";
  if (state.fg.kind !== "default") {
    return `\x1b[0;${nearestAnsi16FgCode(state.fg)}m`;
  }
  if (state.inverse) return "\x1b[0;7m";
  if (state.dim) return "\x1b[0;2m";
  if (state.bold) return "\x1b[0;1m";
  return "\x1b[0m";
}

function clampByte(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 255) return 255;
  return n | 0;
}

function parseIntOrZero(raw: string | undefined): number {
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function applySgrParams(state: SgrState, paramsText: string): void {
  if (!paramsText) {
    Object.assign(state, createDefaultSgr());
    return;
  }
  const tokens = paramsText.split(";");
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.includes(":")) {
      const sub = token.split(":");
      const head = parseIntOrZero(sub[0]);
      if (head === 4) {
        const style = parseIntOrZero(sub[1]);
        state.underline = style > 0;
      } else if (head === 38 || head === 48) {
        const mode = parseIntOrZero(sub[1]);
        let color: ColorValue | null = null;
        if (mode === 5 && sub.length >= 3) {
          color = { kind: "indexed", index: clampByte(parseIntOrZero(sub[2])) };
        } else if (mode === 2) {
          // ITU T.416 allows either 38:2:colorspace:R:G:B or 38:2:R:G:B.
          if (sub.length >= 6) {
            color = {
              kind: "rgb",
              r: clampByte(parseIntOrZero(sub[3])),
              g: clampByte(parseIntOrZero(sub[4])),
              b: clampByte(parseIntOrZero(sub[5])),
            };
          } else if (sub.length >= 5) {
            color = {
              kind: "rgb",
              r: clampByte(parseIntOrZero(sub[2])),
              g: clampByte(parseIntOrZero(sub[3])),
              b: clampByte(parseIntOrZero(sub[4])),
            };
          }
        }
        if (color) {
          if (head === 38) state.fg = color;
          else state.bg = color;
        }
      }
      // 58:... underline color is not exposed by WTerm's cell struct; ignore to avoid
      // burning Ghostty StyleSet entries on invisible underline-color distinctions.
      continue;
    }

    const code = parseIntOrZero(token);
    if (code === 0) {
      Object.assign(state, createDefaultSgr());
    } else if (code === 1) {
      state.bold = true;
    } else if (code === 2) {
      state.dim = true;
    } else if (code === 3) {
      state.italic = true;
    } else if (code === 4 || code === 21) {
      state.underline = true;
    } else if (code === 5 || code === 6) {
      state.blink = true;
    } else if (code === 7) {
      state.inverse = true;
    } else if (code === 8) {
      state.hidden = true;
    } else if (code === 9) {
      state.strikeout = true;
    } else if (code === 22) {
      state.bold = false;
      state.dim = false;
    } else if (code === 23) {
      state.italic = false;
    } else if (code === 24) {
      state.underline = false;
    } else if (code === 25) {
      state.blink = false;
    } else if (code === 27) {
      state.inverse = false;
    } else if (code === 28) {
      state.hidden = false;
    } else if (code === 29) {
      state.strikeout = false;
    } else if (code >= 30 && code <= 37) {
      state.fg = { kind: "ansi", code: code - 30 };
    } else if (code === 39) {
      state.fg = DEFAULT_COLOR;
    } else if (code >= 40 && code <= 47) {
      state.bg = { kind: "ansi", code: code - 40 };
    } else if (code === 49) {
      state.bg = DEFAULT_COLOR;
    } else if (code >= 90 && code <= 97) {
      state.fg = { kind: "ansi", code: 8 + (code - 90) };
    } else if (code >= 100 && code <= 107) {
      state.bg = { kind: "ansi", code: 8 + (code - 100) };
    } else if (code === 38 || code === 48) {
      const mode = parseIntOrZero(tokens[i + 1]);
      if (mode === 5 && i + 2 < tokens.length) {
        const color: ColorValue = {
          kind: "indexed",
          index: clampByte(parseIntOrZero(tokens[i + 2])),
        };
        if (code === 38) state.fg = color;
        else state.bg = color;
        i += 2;
      } else if (mode === 2 && i + 4 < tokens.length) {
        const color: ColorValue = {
          kind: "rgb",
          r: clampByte(parseIntOrZero(tokens[i + 2])),
          g: clampByte(parseIntOrZero(tokens[i + 3])),
          b: clampByte(parseIntOrZero(tokens[i + 4])),
        };
        if (code === 38) state.fg = color;
        else state.bg = color;
        i += 4;
      }
    } else if (code === 58) {
      // Skip 58;5;N or 58;2;R;G;B underline color parameters cleanly.
      const mode = parseIntOrZero(tokens[i + 1]);
      if (mode === 5 && i + 2 < tokens.length) i += 2;
      else if (mode === 2 && i + 4 < tokens.length) i += 4;
    }
  }
}

type ParserState =
  | "ground"
  | "esc"
  | "esc_intermediate"
  | "csi"
  | "osc"
  | "osc_esc"
  | "osc_drop"
  | "osc_drop_esc"
  | "st_string"
  | "st_string_esc";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export class GhosttyStreamNormalizer {
  private readonly mode: GhosttyStreamMode;
  private state: ParserState = "ground";
  private readonly buf: number[] = [];
  private sgr: SgrState = createDefaultSgr();
  private savedSgr: SgrState = createDefaultSgr();
  private altSavedSgr: SgrState = createDefaultSgr();
  private readonly exactStyles = new Set<string>();
  private lastEmittedSgr = "\x1b[0m";
  private activeHyperlink = false;
  private hyperlinkEntries = 0;
  private hyperlinkStringBytes = 0;
  private hyperlinkedCells = 0;
  private readonly explicitHyperlinkKeys = new Set<string>();

  constructor(mode: GhosttyStreamMode = "normal") {
    this.mode = mode;
  }

  get exactStyleCount(): number {
    return this.exactStyles.size;
  }

  process(input: string | Uint8Array): Uint8Array {
    const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
    if (bytes.byteLength === 0) return bytes;

    const out: number[] = [];
    for (let i = 0; i < bytes.byteLength; i += 1) {
      const b = bytes[i]!;
      this.step(b, out);
    }
    return new Uint8Array(out);
  }

  private emitBytes(src: readonly number[] | Uint8Array, out: number[]): void {
    for (let i = 0; i < src.length; i += 1) {
      out.push(src[i]!);
    }
  }

  private emitAscii(text: string, out: number[]): void {
    for (let i = 0; i < text.length; i += 1) {
      out.push(text.charCodeAt(i));
    }
  }

  private emitSgrState(out: number[]): void {
    if (this.mode === "safe-redraw") {
      return;
    }
    const canonical = formatCanonicalSgr(this.sgr);
    let emitted: string;
    if (canonical === "\x1b[0m") {
      emitted = canonical;
    } else if (this.exactStyles.has(canonical)) {
      emitted = canonical;
    } else if (this.exactStyles.size < GHOSTTY_MAX_EXACT_STYLES) {
      this.exactStyles.add(canonical);
      emitted = canonical;
    } else {
      emitted = formatFallbackSgr(this.sgr);
    }
    if (emitted !== this.lastEmittedSgr) {
      this.emitAscii(emitted, out);
      this.lastEmittedSgr = emitted;
    }
  }

  private isOsc8Buffer(): boolean {
    // buf starts with [0x1b, 0x5d, ...]
    if (this.buf.length < 3 || this.buf[2] !== 0x38) return false; // '8'
    if (this.buf.length === 3) return true;
    const next = this.buf[3]!;
    return next === 0x3b || next === 0x07 || next === 0x1b; // ';', BEL, or ESC
  }

  private closeActiveHyperlink(out: number[]): void {
    if (!this.activeHyperlink) return;
    this.emitBytes(OSC8_CLOSE, out);
    this.activeHyperlink = false;
  }

  private handleCompleteOsc(out: number[], terminatorLen: number): void {
    if (!this.isOsc8Buffer()) {
      this.emitBytes(this.buf, out);
      return;
    }
    if (this.mode === "safe-redraw") {
      return;
    }

    const contentEnd = this.buf.length - terminatorLen;
    if (contentEnd <= 3 || this.buf[3] !== 0x3b) {
      // Malformed/bare OSC 8 close.
      this.closeActiveHyperlink(out);
      return;
    }

    let secondSemi = -1;
    for (let i = 4; i < contentEnd; i += 1) {
      if (this.buf[i] === 0x3b) {
        secondSemi = i;
        break;
      }
    }
    if (secondSemi === -1) {
      this.closeActiveHyperlink(out);
      return;
    }

    const uriStart = secondSemi + 1;
    const uriLen = contentEnd - uriStart;
    if (uriLen === 0) {
      // Standard OSC 8 close: preserve original terminator only when closing an active link.
      if (this.activeHyperlink) {
        this.emitBytes(this.buf, out);
        this.activeHyperlink = false;
      }
      return;
    }

    let explicitId = "";
    if (secondSemi > 4) {
      let params = "";
      for (let i = 4; i < secondSemi; i += 1) {
        params += String.fromCharCode(this.buf[i]!);
      }
      for (const pair of params.split(":")) {
        if (pair.startsWith("id=") && pair.length > 3) {
          explicitId = pair.slice(3);
          break;
        }
      }
    }

    const dedupKey = explicitId
      ? `${explicitId}\0${textDecoder.decode(new Uint8Array(this.buf.slice(uriStart, contentEnd)))}`
      : null;
    const isExistingExplicit = dedupKey !== null && this.explicitHyperlinkKeys.has(dedupKey);
    const neededEntries = isExistingExplicit ? 0 : 1;
    const neededStringBytes = isExistingExplicit ? 0 : uriLen + (secondSemi - 4);

    if (
      this.hyperlinkedCells < GHOSTTY_MAX_HYPERLINK_CELLS &&
      this.hyperlinkEntries + neededEntries <= GHOSTTY_MAX_HYPERLINK_ENTRIES &&
      this.hyperlinkStringBytes + neededStringBytes <= GHOSTTY_MAX_HYPERLINK_STRING_BYTES
    ) {
      if (neededEntries > 0) {
        this.hyperlinkEntries += 1;
        this.hyperlinkStringBytes += neededStringBytes;
        if (dedupKey !== null) this.explicitHyperlinkKeys.add(dedupKey);
      }
      this.activeHyperlink = true;
      this.emitBytes(this.buf, out);
    } else {
      // Budget reached: close any active hyperlink before dropping this open tag so
      // subsequent label text renders cleanly without triggering Page.adjustCapacity.
      this.closeActiveHyperlink(out);
    }
  }

  private handleCompleteCsi(out: number[]): void {
    // buf = [0x1b, 0x5b, ...params/intermediates, final]
    const finalByte = this.buf[this.buf.length - 1]!;
    let body = "";
    for (let i = 2; i < this.buf.length - 1; i += 1) {
      body += String.fromCharCode(this.buf[i]!);
    }

    // SGR: CSI <digits/;/:>* m (no private prefix or intermediate bytes).
    if (finalByte === 0x6d && /^[0-9;:]*$/.test(body)) {
      if (this.mode === "safe-redraw") {
        return;
      }
      applySgrParams(this.sgr, body);
      this.emitSgrState(out);
      return;
    }

    // In safe-redraw mode, drop CSI b (REP), which can trigger Ghostty's
    // InvalidSpacerTailLocation on wide-character boundaries. In normal mode,
    // bound repeated hyperlinked cells below Ghostty's hyperlink_bytes threshold.
    if (finalByte === 0x62 && /^[0-9;]*$/.test(body)) {
      if (this.mode === "safe-redraw") {
        return;
      }
      if (this.activeHyperlink) {
        const repeatCount = Math.max(1, parseIntOrZero(body.split(";")[0]));
        const worstCaseCells = repeatCount * 2;
        if (this.hyperlinkedCells + worstCaseCells > GHOSTTY_MAX_HYPERLINK_CELLS) {
          this.closeActiveHyperlink(out);
        } else {
          this.hyperlinkedCells += worstCaseCells;
        }
      }
    }

    // Track alt-screen SGR save/restore (?1049h / ?1049l) and DECSC/DECRC (?1048h/l).
    if ((finalByte === 0x68 || finalByte === 0x6c) && body.startsWith("?")) {
      const codes = body.slice(1).split(";");
      if (finalByte === 0x68 && (codes.includes("1049") || codes.includes("1048"))) {
        this.altSavedSgr = cloneSgr(this.sgr);
      } else if (finalByte === 0x6c && (codes.includes("1049") || codes.includes("1048"))) {
        this.sgr = cloneSgr(this.altSavedSgr);
        this.lastEmittedSgr = "";
      }
    }

    this.emitBytes(this.buf, out);
  }

  private step(b: number, out: number[]): void {
    switch (this.state) {
      case "ground":
        if (b === 0x1b) {
          this.buf.length = 0;
          this.buf.push(b);
          this.state = "esc";
        } else {
          if (this.activeHyperlink && b >= 0x20 && b !== 0x7f) {
            const cellCost = b < 0x80 ? 1 : b >= 0xc0 ? 2 : 0;
            if (cellCost > 0) {
              if (this.hyperlinkedCells + cellCost > GHOSTTY_MAX_HYPERLINK_CELLS) {
                this.closeActiveHyperlink(out);
              } else {
                this.hyperlinkedCells += cellCost;
              }
            }
          }
          out.push(b);
        }
        return;

      case "esc":
        if (b === 0x5b) {
          // CSI: ESC [
          this.buf.push(b);
          this.state = "csi";
        } else if (b === 0x5d) {
          // OSC: ESC ]
          this.buf.push(b);
          this.state = "osc";
        } else if (b === 0x50 || b === 0x58 || b === 0x5e || b === 0x5f) {
          // DCS / SOS / PM / APC string terminated by ST (ESC \)
          this.buf.push(b);
          this.state = "st_string";
        } else if (b === 0x63) {
          // RIS (ESC c): Ghostty's fullReset leaves stale style_ids on unmarked rows if
          // styled cells exist when RIS runs, causing UnmarkedStyleRow on subsequent
          // screen switches. Clear active/primary screens first, then emit real ESC c so
          // Ghostty resets all VT/input modes natively (bracketed paste, scroll region, etc.).
          this.closeActiveHyperlink(out);
          this.sgr = createDefaultSgr();
          this.savedSgr = createDefaultSgr();
          this.altSavedSgr = createDefaultSgr();
          this.lastEmittedSgr = "\x1b[0m";
          this.exactStyles.clear();
          this.hyperlinkEntries = 0;
          this.hyperlinkStringBytes = 0;
          this.hyperlinkedCells = 0;
          this.explicitHyperlinkKeys.clear();
          this.emitBytes(
            this.mode === "safe-redraw" ? SAFE_RIS_PLAIN : SAFE_RIS_NORMAL,
            out,
          );
          this.buf.length = 0;
          this.state = "ground";
        } else if (b >= 0x20 && b <= 0x2f) {
          this.buf.push(b);
          this.state = "esc_intermediate";
        } else if (b === 0x1b) {
          // Standalone ESC followed by another ESC.
          this.emitBytes(this.buf, out);
          this.buf.length = 0;
          this.buf.push(b);
        } else {
          if (b === 0x37) {
            // DECSC: ESC 7
            this.savedSgr = cloneSgr(this.sgr);
          } else if (b === 0x38) {
            // DECRC: ESC 8
            this.sgr = cloneSgr(this.savedSgr);
            this.lastEmittedSgr = "";
          }
          this.buf.push(b);
          this.emitBytes(this.buf, out);
          this.buf.length = 0;
          this.state = "ground";
        }
        return;

      case "esc_intermediate":
        if (b >= 0x20 && b <= 0x2f && this.buf.length < 16) {
          this.buf.push(b);
        } else if (b === 0x1b) {
          this.emitBytes(this.buf, out);
          this.buf.length = 0;
          this.buf.push(b);
          this.state = "esc";
        } else {
          this.buf.push(b);
          this.emitBytes(this.buf, out);
          this.buf.length = 0;
          this.state = "ground";
        }
        return;

      case "csi":
        if (b >= 0x40 && b <= 0x7e) {
          this.buf.push(b);
          this.handleCompleteCsi(out);
          this.buf.length = 0;
          this.state = "ground";
        } else if (b >= 0x20 && b <= 0x3f) {
          this.buf.push(b);
          if (this.buf.length >= MAX_CSI_BUF) {
            this.emitBytes(this.buf, out);
            this.buf.length = 0;
            this.state = "ground";
          }
        } else if (b === 0x1b) {
          this.emitBytes(this.buf, out);
          this.buf.length = 0;
          this.buf.push(b);
          this.state = "esc";
        } else if (b === 0x18 || b === 0x1a) {
          // CAN / SUB cancels CSI.
          this.buf.length = 0;
          this.state = "ground";
        } else {
          // C0 control embedded in CSI (VT allows execution without cancelling CSI).
          out.push(b);
        }
        return;

      case "osc":
        if (b === 0x07) {
          this.buf.push(b);
          this.handleCompleteOsc(out, 1);
          this.buf.length = 0;
          this.state = "ground";
        } else if (b === 0x1b) {
          this.buf.push(b);
          this.state = "osc_esc";
        } else {
          this.buf.push(b);
          if (this.buf.length >= MAX_OSC_BUF) {
            if (this.isOsc8Buffer()) {
              this.closeActiveHyperlink(out);
              this.buf.length = 0;
              this.state = "osc_drop";
            } else {
              this.emitBytes(this.buf, out);
              this.buf.length = 0;
              this.state = "ground";
            }
          }
        }
        return;

      case "osc_esc":
        if (b === 0x5c) {
          // ST: ESC \
          this.buf.push(b);
          this.handleCompleteOsc(out, 2);
          this.buf.length = 0;
          this.state = "ground";
        } else {
          // Malformed OSC interrupted by ESC; flush non-OSC-8 prefix and re-handle ESC.
          const lastEsc = this.buf.pop()!;
          if (!this.isOsc8Buffer()) {
            this.emitBytes(this.buf, out);
          }
          this.buf.length = 0;
          this.buf.push(lastEsc);
          this.state = "esc";
          this.step(b, out);
        }
        return;

      case "osc_drop":
        if (b === 0x07) {
          this.state = "ground";
        } else if (b === 0x1b) {
          this.state = "osc_drop_esc";
        }
        return;

      case "osc_drop_esc":
        if (b === 0x5c) {
          this.state = "ground";
        } else {
          this.buf.length = 0;
          this.buf.push(0x1b);
          this.state = "esc";
          this.step(b, out);
        }
        return;

      case "st_string":
        if (b === 0x1b) {
          this.buf.push(b);
          this.state = "st_string_esc";
        } else {
          this.buf.push(b);
          if (this.buf.length >= MAX_ST_STRING_BUF) {
            if (this.mode !== "safe-redraw") {
              this.emitBytes(this.buf, out);
            }
            this.buf.length = 0;
            this.state = "ground";
          }
        }
        return;

      case "st_string_esc":
        if (b === 0x5c) {
          this.buf.push(b);
          if (this.mode !== "safe-redraw") {
            this.emitBytes(this.buf, out);
          }
          this.buf.length = 0;
          this.state = "ground";
        } else {
          const lastEsc = this.buf.pop()!;
          if (this.mode !== "safe-redraw") {
            this.emitBytes(this.buf, out);
          }
          this.buf.length = 0;
          this.buf.push(lastEsc);
          this.state = "esc";
          this.step(b, out);
        }
        return;
    }
  }
}
