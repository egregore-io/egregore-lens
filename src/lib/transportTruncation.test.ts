import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  addsTransportTruncation,
  countTransportTruncationMarkers,
  editBaselineIsWhole,
} from "./transportTruncation";

// The note lens/json_safety.py transport_truncation_marker appends.
const note = (dropped: number) =>
  `\n...[truncated ${dropped.toLocaleString("en-US")} chars for Electron UI transport; backend data unchanged]`;

function opened(bytes: Buffer, text: string, bom = false) {
  return {
    text,
    size_bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bom,
  };
}

// Bob's fixture shape (T-517): above the bridge's 500,000-character string cap.
const large = Array.from({ length: 16000 }, (_, index) => `export const value${index} = ${index}; // filler\n`).join("") +
  "// END-OF-FILE-MARKER-T517\n";

describe("transport truncation", () => {
  it("counts the bridge's notes and nothing else", () => {
    expect(countTransportTruncationMarkers("plain text")).toBe(0);
    expect(countTransportTruncationMarkers(`a${note(176908)}`)).toBe(1);
    expect(countTransportTruncationMarkers(`a${note(1)}b${note(2)}`)).toBe(2);
    // The chat cache's own note and the bridge's source text are not the transport note.
    expect(countTransportTruncationMarkers("a\n...[truncated 9 chars for chat UI cache]")).toBe(0);
    expect(countTransportTruncationMarkers("[truncated {len(value):,} chars for Electron UI transport")).toBe(0);
  });

  it("flags only a note the baseline did not carry", () => {
    expect(addsTransportTruncation("base", `base${note(3)}`)).toBe(true);
    expect(addsTransportTruncation(`log${note(3)}`, `log${note(3)}\nmore`)).toBe(false);
  });

  it("accepts a whole baseline above the preview cap, byte for byte", async () => {
    expect(large.length).toBeGreaterThan(500_000);
    await expect(editBaselineIsWhole(opened(Buffer.from(large, "utf8"), large))).resolves.toBe(true);
  });

  it("rejects the shortened preview of that baseline", async () => {
    const whole = Buffer.from(large, "utf8");
    const shortened = large.slice(0, 500_000) + note(large.length - 500_000);
    await expect(editBaselineIsWhole({ ...opened(whole, large), text: shortened })).resolves.toBe(false);
  });

  it("rejects same-length text with different bytes", async () => {
    const whole = Buffer.from("abcdef", "utf8");
    await expect(editBaselineIsWhole({ ...opened(whole, "abcdef"), text: "abcdeX" })).resolves.toBe(false);
  });

  it("counts the byte-order mark the door keeps outside the text", async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("héllo\n", "utf8")]);
    await expect(editBaselineIsWhole(opened(bytes, "héllo\n", true))).resolves.toBe(true);
    await expect(editBaselineIsWhole(opened(bytes, "héllo\n", false))).resolves.toBe(false);
  });

  it("rejects a baseline with no text, size or digest", async () => {
    await expect(editBaselineIsWhole({ text: null, size_bytes: 0, sha256: "x", bom: false })).resolves.toBe(false);
    await expect(editBaselineIsWhole({ text: "", size_bytes: null, sha256: "x", bom: false })).resolves.toBe(false);
    await expect(editBaselineIsWhole({ text: "", size_bytes: 0, sha256: null, bom: false })).resolves.toBe(false);
  });
});
