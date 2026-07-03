import { describe, expect, it } from "vitest";
import {
  overlayBand,
  overlayRefKey,
  type OverlayRef,
} from "./overlayRef";

describe("overlayBand", () => {
  it('returns "modal" for command-palette', () => {
    expect(overlayBand({ kind: "command-palette" })).toBe("modal");
  });

  it('returns "modal" for create-project', () => {
    expect(overlayBand({ kind: "create-project" })).toBe("modal");
  });

  it('returns "modal" for session-details', () => {
    expect(overlayBand({ kind: "session-details", sessionId: "s-1" })).toBe("modal");
  });

  it('returns "modal" for session-search', () => {
    expect(overlayBand({ kind: "session-search" })).toBe("modal");
  });
});

describe("overlayRefKey", () => {
  it("returns a stable key for command-palette", () => {
    const ref: OverlayRef = { kind: "command-palette" };
    expect(overlayRefKey(ref)).toBe("command-palette");
    // calling again produces the same string
    expect(overlayRefKey(ref)).toBe("command-palette");
  });

  it("returns a stable key for create-project", () => {
    expect(overlayRefKey({ kind: "create-project" })).toBe("create-project");
  });

  it("returns a stable key for session-search", () => {
    expect(overlayRefKey({ kind: "session-search" })).toBe("session-search");
  });

  it("includes sessionId in the key for session-details", () => {
    expect(overlayRefKey({ kind: "session-details", sessionId: "abc-123" })).toBe(
      "session-details:abc-123",
    );
  });

  it("two refs with the same kind+props produce equal keys", () => {
    const a: OverlayRef = { kind: "session-details", sessionId: "xyz" };
    const b: OverlayRef = { kind: "session-details", sessionId: "xyz" };
    expect(overlayRefKey(a)).toBe(overlayRefKey(b));
  });

  it("two session-details refs with different sessionIds produce different keys", () => {
    expect(overlayRefKey({ kind: "session-details", sessionId: "1" })).not.toBe(
      overlayRefKey({ kind: "session-details", sessionId: "2" }),
    );
  });
});
