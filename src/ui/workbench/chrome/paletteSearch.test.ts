import { describe, expect, it, vi } from "vitest";
import type { PaletteItem } from "@/ports/palette";
import { fuzzyScore, rankPaletteItems } from "./paletteSearch";

function makeItem(overrides: Partial<PaletteItem> & Pick<PaletteItem, "id" | "kind" | "label">): PaletteItem {
  return {
    run: vi.fn(),
    ...overrides,
  };
}

describe("fuzzyScore", () => {
  it("matches case-insensitive subsequences and rewards tighter matches", () => {
    const tight = fuzzyScore("scout", "st");
    const loose = fuzzyScore("s_omething_t", "st");
    expect(tight).not.toBeNull();
    expect(loose).not.toBeNull();
    expect(tight!).toBeGreaterThan(loose!);
    expect(fuzzyScore("triage", "xyz")).toBeNull();
  });
});

describe("rankPaletteItems", () => {
  it("ranks exact name first ahead of prefix, substring, fuzzy, and sessions", () => {
    const items: PaletteItem[] = [
      makeItem({ id: "s1", kind: "session", label: "Open session: scout", hint: "session", recentAt: 9_000 }),
      makeItem({ id: "p-subscout", kind: "person", label: "subscout", exactNames: ["subscout"], recentAt: 8_000 }),
      makeItem({ id: "p-scout-lead", kind: "person", label: "scout-lead", exactNames: ["scout-lead"], recentAt: 7_000 }),
      makeItem({ id: "p-scout", kind: "person", label: "scout", exactNames: ["scout"], recentAt: 1_000 }),
    ];

    const ranked = rankPaletteItems(items, "scout");
    expect(ranked.map((item) => item.id)).toEqual([
      "p-scout",
      "p-scout-lead",
      "s1",
      "p-subscout",
    ]);
  });

  it("orders by recent within the same match tier", () => {
    const items: PaletteItem[] = [
      makeItem({ id: "p-scout", kind: "person", label: "scout", exactNames: ["scout"], recentAt: 1_000 }),
      makeItem({ id: "p-scribe", kind: "person", label: "scribe", exactNames: ["scribe"], recentAt: 5_000 }),
      makeItem({ id: "p-scanner", kind: "person", label: "scanner", exactNames: ["scanner"], recentAt: 3_000 }),
    ];

    expect(rankPaletteItems(items, "sc").map((item) => item.id)).toEqual([
      "p-scribe",
      "p-scanner",
      "p-scout",
    ]);
  });

  it("matches fuzzy subsequences for agent names and channels", () => {
    const items: PaletteItem[] = [
      makeItem({ id: "p-triage", kind: "person", label: "triage", exactNames: ["triage"] }),
      makeItem({ id: "p-scout", kind: "person", label: "scout", exactNames: ["scout"] }),
      makeItem({
        id: "c-lens",
        kind: "channel",
        label: "#egregore-lens",
        exactNames: ["egregore-lens", "#egregore-lens"],
        hint: "Nexus",
      }),
    ];

    expect(rankPaletteItems(items, "st").map((item) => item.id)).toEqual(["p-scout"]);
    expect(rankPaletteItems(items, "trg").map((item) => item.id)).toEqual(["p-triage"]);
    expect(rankPaletteItems(items, "#egln").map((item) => item.id)).toEqual(["c-lens"]);
  });

  it("handles bare # and #channel queries ordered by recency", () => {
    const items: PaletteItem[] = [
      makeItem({ id: "cmd", kind: "command", label: "New conversation", hint: "chat" }),
      makeItem({
        id: "c-old",
        kind: "channel",
        label: "#general",
        exactNames: ["general", "#general"],
        hint: "Nexus",
        recentAt: 1_000,
      }),
      makeItem({
        id: "c-new",
        kind: "channel",
        label: "#lens-ops",
        exactNames: ["lens-ops", "#lens-ops"],
        hint: "Nexus",
        recentAt: 9_000,
      }),
      makeItem({
        id: "p-gen",
        kind: "person",
        label: "gene",
        exactNames: ["gene"],
        recentAt: 9_999,
      }),
    ];

    expect(rankPaletteItems(items, "#").map((item) => item.id)).toEqual(["c-new", "c-old"]);
    expect(rankPaletteItems(items, "#general").map((item) => item.id)).toEqual(["c-old"]);
    expect(rankPaletteItems(items, "general").map((item) => item.id)).toEqual(["c-old"]);
  });

  it("keeps built-in commands first on empty query and orders people/channels by recent", () => {
    const items: PaletteItem[] = [
      makeItem({ id: "cmd-1", kind: "command", label: "New conversation", hint: "chat" }),
      makeItem({ id: "sess-1", kind: "session", label: "Open session: old", hint: "session", recentAt: 100 }),
      makeItem({ id: "p-a", kind: "person", label: "alice", recentAt: 1_000 }),
      makeItem({ id: "p-b", kind: "person", label: "bot", recentAt: 5_000 }),
      makeItem({ id: "c-1", kind: "channel", label: "#ops", recentAt: 3_000 }),
    ];

    expect(rankPaletteItems(items, "").map((item) => item.id)).toEqual([
      "cmd-1",
      "p-b",
      "c-1",
      "p-a",
      "sess-1",
    ]);
  });

  it("incorporates palette selection timestamps when ranking recent items", () => {
    const items: PaletteItem[] = [
      makeItem({ id: "p-scout", kind: "person", label: "scout", exactNames: ["scout"], recentAt: 1_000 }),
      makeItem({ id: "p-scribe", kind: "person", label: "scribe", exactNames: ["scribe"], recentAt: 5_000 }),
    ];

    const ranked = rankPaletteItems(items, "sc", (id) => (id === "p-scout" ? 9_000 : 0));
    expect(ranked.map((item) => item.id)).toEqual(["p-scout", "p-scribe"]);
  });
});
