import { describe, expect, it } from "vitest";
import {
  acquireReader,
  hasReader,
  readerRefKey,
  releaseReader,
  SESSION_WILDCARD,
  type ReaderRefs,
} from "./scaffoldReaderRefs";

describe("scaffold reader ref-counting", () => {
  it("signals load only on the first acquire of a key", () => {
    const refs: ReaderRefs = new Map();
    const k = readerRefKey("s1", "file_manager");
    expect(acquireReader(refs, k)).toBe(true); // 0 -> 1: load
    expect(acquireReader(refs, k)).toBe(false); // 1 -> 2: already loaded
    expect(acquireReader(refs, k)).toBe(false); // 2 -> 3
  });

  it("signals last-release only when the final reader leaves", () => {
    const refs: ReaderRefs = new Map();
    const k = readerRefKey("s1", "shell");
    acquireReader(refs, k);
    acquireReader(refs, k);
    expect(releaseReader(refs, k)).toBe(false); // 2 -> 1
    expect(releaseReader(refs, k)).toBe(true); // 1 -> 0: last out
  });

  it("releasing an unknown key is a no-op (no negative counts)", () => {
    const refs: ReaderRefs = new Map();
    expect(releaseReader(refs, readerRefKey("s1", "ghost"))).toBe(false);
    expect(refs.size).toBe(0);
  });

  it("hasReader is true while a direct reader is mounted, false after release", () => {
    const refs: ReaderRefs = new Map();
    const release = (() => {
      acquireReader(refs, readerRefKey("s1", "task_list"));
      return () => releaseReader(refs, readerRefKey("s1", "task_list"));
    })();
    expect(hasReader(refs, "s1", "task_list")).toBe(true);
    release();
    expect(hasReader(refs, "s1", "task_list")).toBe(false);
  });

  it("a session-wildcard reader keeps every scaffold of that session live", () => {
    const refs: ReaderRefs = new Map();
    acquireReader(refs, readerRefKey("s1", SESSION_WILDCARD));
    // No direct reader of these keys, but the wildcard covers the whole session.
    expect(hasReader(refs, "s1", "file_manager")).toBe(true);
    expect(hasReader(refs, "s1", "internal_notes")).toBe(true);
    // A different session is unaffected.
    expect(hasReader(refs, "s2", "file_manager")).toBe(false);
  });

  it("scopes reader counts per session", () => {
    const refs: ReaderRefs = new Map();
    acquireReader(refs, readerRefKey("s1", "file_manager"));
    expect(hasReader(refs, "s1", "file_manager")).toBe(true);
    expect(hasReader(refs, "s2", "file_manager")).toBe(false);
  });
});
