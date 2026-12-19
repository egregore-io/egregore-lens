// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { decodeBase64BytesOrThrow, tryDecodeBase64Bytes } from "./base64";
import { recentRendererEvents } from "./rendererLog";

describe("safe renderer base64 decoding", () => {
  it("decodes standard, whitespace-wrapped, unpadded, and URL-safe base64", () => {
    expect(Array.from(decodeBase64BytesOrThrow("SGVsbG8=", "test.std"))).toEqual([
      72, 101, 108, 108, 111,
    ]);
    expect(Array.from(decodeBase64BytesOrThrow("SGVs\nbG8", "test.ws"))).toEqual([
      72, 101, 108, 108, 111,
    ]);
    expect(
      Array.from(decodeBase64BytesOrThrow("-_8", "test.url", { urlSafe: true })),
    ).toEqual([251, 255]);
  });

  it("returns null and records a structured failure instead of throwing DOMException on malformed base64", () => {
    const before = recentRendererEvents(500).length;
    expect(tryDecodeBase64Bytes("not!valid@base64###", "test.malformed")).toBeNull();
    expect(tryDecodeBase64Bytes("a", "test.bad_len")).toBeNull();
    expect(() => decodeBase64BytesOrThrow("not!valid", "test.throw")).toThrow(
      "Invalid base64 payload (test.throw).",
    );
    const after = recentRendererEvents(500);
    expect(after.length).toBeGreaterThan(before);
    expect(after.some((e) => e.message.includes("base64.decode"))).toBe(true);
  });
});
