// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { ChannelRowsCache, channelRowsEqual, type CachedHistoryRow } from "./channelHistoryCache";

function row(key: string, body: string, when = 1000, messageId = key): CachedHistoryRow {
  return {
    key,
    messageId,
    author: "trisha",
    authorKind: "agent",
    sessionId: null,
    mine: false,
    when,
    summary: null,
    body,
    presence: "online",
    currentWork: null,
    model: null,
    replies: [],
  };
}

describe("ChannelRowsCache (T-200)", () => {
  it("returns retained rows immediately when switching between channels on the same Gateway", () => {
    const cache = new ChannelRowsCache(4);
    const nexusRows = [row("m_1", "hello", 1000)];
    const teamRows = [row("m_2", "world", 2000)];
    cache.set("http://127.0.0.1:7777", "Nexus", nexusRows);
    cache.set("http://127.0.0.1:7777", "nexus-team", teamRows);

    expect(cache.get("http://127.0.0.1:7777", "Nexus")).toBe(nexusRows);
    expect(cache.get("http://127.0.0.1:7777", "nexus-team")).toBe(teamRows);
  });

  it("isolates cached rows by Gateway URL and clears on invalidation", () => {
    const cache = new ChannelRowsCache(4);
    cache.set("http://127.0.0.1:7777", "Nexus", [row("m_1", "gw1", 1000)]);
    expect(cache.get("http://127.0.0.1:8888", "Nexus")).toBeNull();

    cache.clear();
    expect(cache.get("http://127.0.0.1:7777", "Nexus")).toBeNull();
  });

  it("bounds memory by evicting the least recently used channel", () => {
    const cache = new ChannelRowsCache(2);
    cache.set("http://127.0.0.1:7777", "ch-1", [row("m_1", "one", 1000)]);
    cache.set("http://127.0.0.1:7777", "ch-2", [row("m_2", "two", 2000)]);
    // Touch ch-1 so ch-2 becomes LRU.
    expect(cache.get("http://127.0.0.1:7777", "ch-1")).not.toBeNull();
    cache.set("http://127.0.0.1:7777", "ch-3", [row("m_3", "three", 3000)]);
    expect(cache.get("http://127.0.0.1:7777", "ch-2")).toBeNull();
    expect(cache.get("http://127.0.0.1:7777", "ch-1")).not.toBeNull();
  });

  it("detects unchanged vs edited vs removed rows cleanly", () => {
    const a = [row("m_1", "hello", 1000), row("m_2", "world", 2000)];
    const same = [row("m_1", "hello", 1000), row("m_2", "world", 2000)];
    const edited = [row("m_1", "hello", 1000), row("m_2", "world edited", 2000)];
    const removed = [row("m_1", "hello", 1000)];

    expect(channelRowsEqual(a, same)).toBe(true);
    expect(channelRowsEqual(a, edited)).toBe(false);
    expect(channelRowsEqual(a, removed)).toBe(false);
  });
});
