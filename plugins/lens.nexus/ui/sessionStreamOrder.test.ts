import { describe, expect, it } from "vitest";
import {
  NexusSessionStreamStore,
  rowIdentity,
  type NexusStreamRow,
  type NexusTranscriptPageMeta,
} from "./sessionStreamStore";

const row = (id: string, when = 0, sourceSeq = "1"): NexusStreamRow => ({
  id, occurrenceId: id, messageId: "reusable-native-id", role: "agent",
  when, sourceSeq, text: id,
});
const page = (rows: NexusStreamRow[]): NexusTranscriptPageMeta => ({
  hasBefore: false, hasAfter: false,
  beforeCursor: { rowId: rowIdentity(rows[0]) },
  afterCursor: { rowId: rowIdentity(rows.at(-1)!) },
  headRootId: "pact-root", headRevision: 1,
});
const ids = (store: NexusSessionStreamStore, lane = "Checker") =>
  [...store.getSnapshot(lane).rows.keys()];

describe("Nexus canonical message order", () => {
  it("weaves the wider live tail before shared canonical occurrences", () => {
    const store = new NexusSessionStreamStore();
    const older = row("older", 900, "9000");
    const saved = [row("commentary", 0, "1"), row("final", 0, "2")];
    const between = row("between", 800, "8000");
    const newer = row("newer", 0, "0");
    const liveOrder = [older, saved[0], between, saved[1], newer];
    store.seed("Checker", [...saved, older, between, newer], false, 0, {
      ...page(saved), canonicalRowIds: saved.map(rowIdentity),
      liveRowIds: liveOrder.map(rowIdentity),
    }, true);
    expect(ids(store)).toEqual(liveOrder.map(rowIdentity));
    expect(store.getSnapshot("Checker").rows.size).toBe(5);
  });

  it("keeps anchored older overlays in place through append and prepend pages", () => {
    const store = new NexusSessionStreamStore();
    const older = row("older");
    const final = row("final");
    store.seed("Checker", [older, final], false);
    store.appendPage("Checker", [final], page([final]));
    expect(ids(store)).toEqual(["older", "final"]);
    store.appendPage("Checker", [row("next")], page([row("next")]));
    expect(ids(store)).toEqual(["older", "final", "next"]);
    store.prependPage("Checker", [row("first")], page([row("first")]));
    expect(ids(store)).toEqual(["first", "older", "final", "next"]);
    store.prependPage("Checker", [older], page([older]));
    expect(ids(store)).toEqual(["older", "first", "final", "next"]);
  });

  it("does not reorder canonical anchors to match a contradictory tail", () => {
    const store = new NexusSessionStreamStore();
    const saved = [row("a"), row("b")];
    const stray = row("stray");
    store.seed("Checker", [...saved, stray], false, 0, {
      ...page(saved), canonicalRowIds: saved.map(rowIdentity),
      liveRowIds: ["b", "stray", "a"],
    }, true);
    expect(ids(store).filter((id) => id !== "stray")).toEqual(["a", "b"]);
    expect(ids(store)).toHaveLength(3);
    expect(ids(store)).toEqual(["a", "b", "stray"]);
  });

  it.each(["seed", "warm"] as const)("repairs an already inverted cache through %s", (mode) => {
    const store = new NexusSessionStreamStore();
    const saved = [row("b"), row("c")];
    const older = row("a");
    store.seed("Checker", saved, false, 0, page(saved), true);
    store.apply({ session: "Checker", op: "upsert", row: older });
    expect(ids(store)).toEqual(["b", "c", "a"]);
    const tail = [older, ...saved];
    if (mode === "seed") {
      store.seed("Checker", [...saved, older], false, store.getSnapshot("Checker").revision, {
        ...page(saved), canonicalRowIds: saved.map(rowIdentity),
        liveRowIds: tail.map(rowIdentity),
      }, true);
    } else {
      store.applyBatch(tail.map((r) => ({ session: "Checker", op: "upsert" as const, row: r })),
        { session: "Checker", rowIds: tail.map(rowIdentity) });
    }
    expect(ids(store)).toEqual(["a", "b", "c"]);
  });

  it("retains a missing uncommitted middle row's place through rebase and page growth", () => {
    const store = new NexusSessionStreamStore();
    const [a, b, u, c, v] = ["a", "b", "u", "c", "v"].map((id) => row(id));
    const saved = [b, c];
    store.seed("Checker", [b, c, a, u, v], false, 0, {
      ...page(saved), canonicalRowIds: ["b", "c"],
      liveRowIds: ["a", "b", "u", "c", "v"],
    }, true);
    store.seed("Checker", [b, c, a, v], false, store.getSnapshot("Checker").revision, {
      ...page(saved), canonicalRowIds: ["b", "c"],
      liveRowIds: ["a", "b", "c", "v"],
    }, true);
    expect(ids(store)).toEqual(["a", "b", "u", "c", "v"]);
    store.prependPage("Checker", [a], page([a]));
    store.appendPage("Checker", [v], page([v]));
    expect(ids(store)).toEqual(["a", "b", "u", "c", "v"]);
    expect(store.getSnapshot("Checker").rows.get("u")?.text).toBe(u.text);
  });

  it("repairs retained predecessors when only their successor is in the new tail", () => {
    const store = new NexusSessionStreamStore();
    const saved = [row("b"), row("c")];
    store.seed("Checker", saved, false, 0, page(saved), true);
    store.applyBatch([row("a"), row("x")].map((r) => ({ session: "Checker", op: "upsert", row: r })));
    expect(ids(store)).toEqual(["b", "c", "a", "x"]);
    const tail = [row("x"), ...saved];
    store.seed("Checker", [...saved, row("x")], false, store.getSnapshot("Checker").revision, {
      ...page(saved), canonicalRowIds: ["b", "c"], liveRowIds: tail.map(rowIdentity),
    }, true);
    expect(ids(store)).toEqual(["a", "x", "b", "c"]);
  });

  it("uses a shared canonical successor to place a newly observed older row", () => {
    const store = new NexusSessionStreamStore();
    const saved = [row("b"), row("c")];
    store.seed("Checker", saved, false, 0, page(saved), true);
    store.apply({ session: "Checker", op: "upsert", row: row("newer-live") });
    store.seed("Checker", [...saved, row("older")], false, store.getSnapshot("Checker").revision, {
      ...page(saved), canonicalRowIds: ["b", "c"], liveRowIds: ["older", "b", "c"],
    }, true);
    expect(ids(store)).toEqual(["older", "b", "c", "newer-live"]);
  });

  it("does not let old mixed positions reverse a newly observed live predecessor", () => {
    const store = new NexusSessionStreamStore();
    const saved = [row("b"), row("c")];
    store.seed("Checker", saved, false, 0, page(saved), true);
    store.applyBatch([row("a"), row("x")].map((r) => ({ session: "Checker", op: "upsert", row: r })));
    const tail = [row("a"), row("b"), row("z"), row("c"), row("x")];
    store.seed("Checker", [...saved, row("a"), row("z"), row("x")], false,
      store.getSnapshot("Checker").revision, {
        ...page(saved), canonicalRowIds: ["b", "c"], liveRowIds: tail.map(rowIdentity),
      }, true);
    expect(ids(store)).toEqual(["a", "b", "z", "c", "x"]);
  });

  it("retains an unanchored tail without inventing chronological authority", () => {
    const store = new NexusSessionStreamStore();
    const saved = [row("c", 9000, "9000")];
    store.seed("Checker", [...saved, row("x", 0, "1"), row("y", 0, "0")], false, 0, {
      ...page(saved), canonicalRowIds: ["c"], liveRowIds: ["x", "y"],
    }, true);
    expect(ids(store)).toEqual(["c", "x", "y"]);
    store.seed("Auditor", [row("auditor")], false);
    store.apply({ session: "Checker", op: "remove", rowId: "x" });
    store.apply({ session: "Checker", op: "upsert", row: row("x") });
    expect(ids(store)).toEqual(["c", "y", "x"]);
    store.discard("Checker");
    store.seed("Checker", [row("x"), row("c")], false);
    expect(ids(store)).toEqual(["x", "c"]);
    expect(ids(store, "Auditor")).toEqual(["auditor"]);
  });

  it("preserves every compatible observed subsequence across bounded overlap combinations", () => {
    const all = ["a", "b", "c", "d"];
    const subset = (mask: number) => all.filter((_, index) => mask & (1 << index));
    for (let canonicalMask = 1; canonicalMask < 16; canonicalMask += 1) {
      const canonical = subset(canonicalMask);
      const saved = canonical.map((id) => row(id));
      for (let retainedMask = 0; retainedMask < 16; retainedMask += 1) {
        const retained = subset(retainedMask).filter((id) => !canonical.includes(id));
        for (let tailMask = 0; tailMask < 16; tailMask += 1) {
          const tail = subset(tailMask);
          const store = new NexusSessionStreamStore();
          store.seed("Checker", saved, false, 0, page(saved), true);
          for (const id of retained) store.apply({ session: "Checker", op: "upsert", row: row(id) });
          store.seed("Checker", [...saved, ...tail.filter((id) => !canonical.includes(id)).map((id) => row(id))],
            false, store.getSnapshot("Checker").revision, {
              ...page(saved), canonicalRowIds: canonical, liveRowIds: tail,
            }, true);
          const actual = ids(store);
          const context = JSON.stringify({ canonical, retained, tail, actual });
          expect(actual.filter((id) => canonical.includes(id)), context).toEqual(canonical);
          expect(actual.filter((id) => retained.includes(id)), context).toEqual(retained);
          expect(actual.filter((id) => tail.includes(id)), context).toEqual(tail);
          expect(new Set(actual).size, context).toBe(new Set([...canonical, ...retained, ...tail]).size);
        }
      }
    }
  });

  it("keeps every row and authoritative subsequence even for contradictory tail permutations", () => {
    const all = ["a", "b", "c", "d"];
    const permutations = (values: string[]): string[][] => values.length === 0
      ? [[]]
      : values.flatMap((id, index) => permutations(values.filter((_, i) => i !== index))
        .map((tail) => [id, ...tail]));
    for (const tail of permutations(all)) {
      const store = new NexusSessionStreamStore();
      const saved = [row("b"), row("c")];
      store.seed("Checker", saved, false, 0, page(saved), true);
      store.applyBatch([row("a"), row("d")].map((r) => ({ session: "Checker", op: "upsert", row: r })));
      store.seed("Checker", all.map((id) => row(id)), false, store.getSnapshot("Checker").revision, {
        ...page(saved), canonicalRowIds: ["b", "c"], liveRowIds: tail,
      }, true);
      const actual = ids(store);
      expect(actual.filter((id) => ["b", "c"].includes(id)), tail.join()).toEqual(["b", "c"]);
      expect(actual.filter((id) => ["a", "d"].includes(id)), tail.join()).toEqual(["a", "d"]);
      expect([...actual].sort(), tail.join()).toEqual(all);
    }
  });

  it("keeps canonical page order when timestamps are absent or contradictory", () => {
    const store = new NexusSessionStreamStore();
    const rows = [row("prompt", 300), row("commentary", 100), row("final", 0)];
    store.seed("Checker", rows, false, 0, page(rows), true);
    expect(ids(store)).toEqual(["prompt", "commentary", "final"]);
  });

  it("puts a saved final after earlier live commentary without moving it on redraw", () => {
    const store = new NexusSessionStreamStore();
    const opening = [row("prompt", 100), row("commentary", 200, "34980")];
    store.seed("Checker", opening, true, 0, page(opening));
    const final = row("final", 0, "35005");
    store.appendPage("Checker", [final], page([final]));
    store.apply({ session: "Checker", op: "upsert", row: { ...opening[1], when: 500, sourceSeq: "34981" } });
    expect(ids(store)).toEqual(["prompt", "commentary", "final"]);
  });

  it("inserts newly committed predecessors before a final already seen live", () => {
    const store = new NexusSessionStreamStore();
    const old = row("old", 10, "9000");
    store.seed("Checker", [old], false, 0, page([old]));
    store.apply({ session: "Checker", op: "upsert", row: row("final", 1000, "20") });
    store.apply({ session: "Checker", op: "upsert", row: row("next-live", 1001, "30") });
    const saved = [row("prompt", 0, "10"), row("commentary", 0, "11"), row("final", 0, "20")];
    store.appendPage("Checker", saved, page(saved));
    store.appendPage("Checker", saved, page(saved));
    expect(ids(store)).toEqual(["old", "prompt", "commentary", "final", "next-live"]);
    expect(store.getSnapshot("Checker").rows.get("final")?.text).toBe("final");
  });

  it("prepends canonical pages without sorting newer rows ahead of them", () => {
    const store = new NexusSessionStreamStore();
    const tail = [row("commentary"), row("final")];
    store.seed("Checker", tail, false, 0, page(tail));
    store.apply({ session: "Checker", op: "upsert", row: row("next-live", 300) });
    const older = [row("old", 200), row("prompt", 100), row("final", 400)];
    store.prependPage("Checker", older, page(older));
    expect(ids(store)).toEqual(["old", "prompt", "commentary", "final", "next-live"]);
  });

  it("does not infer cross-boot order from source sequence or leak another lane", () => {
    const store = new NexusSessionStreamStore();
    const old = row("old-boot", 9000, "9000");
    store.seed("Checker", [old], false, 0, page([old]));
    store.seed("Auditor", [row("auditor")], false);
    const newer = [row("new-boot", 1, "1")];
    store.appendPage("Checker", newer, page(newer));
    expect(ids(store)).toEqual(["old-boot", "new-boot"]);
    expect(ids(store, "Auditor")).toEqual(["auditor"]);
  });

  it("does not treat live tail rows from a latest hydrate as canonical positions", () => {
    const store = new NexusSessionStreamStore();
    const old = row("old", 0);
    store.seed("Checker", [old, row("final", 500, "35005")], true, 0,
      { ...page([old]), canonicalRowIds: ["old"] }, true);
    const saved = [row("prompt"), row("commentary"), row("final", 0, "35005")];
    store.appendPage("Checker", saved, page(saved));
    expect(ids(store)).toEqual(["old", "prompt", "commentary", "final"]);
  });

  it("keeps surviving live-only order when a successful latest read omits an open predecessor", () => {
    const store = new NexusSessionStreamStore();
    const canonical = row("canonical");
    store.seed("Checker", [canonical], false, 0, page([canonical]));
    store.apply({ session: "Checker", op: "upsert", row: row("live-a", 100) });
    store.apply({ session: "Checker", op: "append_text", rowId: "live-a", delta: " still growing" });
    store.apply({ session: "Checker", op: "upsert", row: row("live-b", 200) });
    store.seed("Checker", [canonical, row("live-b", 200)], true,
      store.getSnapshot("Checker").revision,
      { ...page([canonical]), canonicalRowIds: ["canonical"] }, true);
    expect(ids(store)).toEqual(["canonical", "live-a", "live-b"]);
    expect(store.getSnapshot("Checker").rows.get("live-a")?.text).toBe("live-a still growing");
  });

  it("places snapshot-only live rows before a shared successor without moving existing predecessors", () => {
    const store = new NexusSessionStreamStore();
    const canonical = row("canonical");
    store.seed("Checker", [canonical], false, 0, page([canonical]));
    store.apply({ session: "Checker", op: "upsert", row: row("live-a", 100) });
    store.apply({ session: "Checker", op: "append_text", rowId: "live-a", delta: " growing" });
    store.apply({ session: "Checker", op: "upsert", row: row("live-c", 300) });
    store.seed("Checker", [canonical, row("live-b", 200), row("live-c", 300)], true,
      store.getSnapshot("Checker").revision,
      { ...page([canonical]), canonicalRowIds: ["canonical"] }, true);
    expect(ids(store)).toEqual(["canonical", "live-a", "live-b", "live-c"]);
  });

  it("drops canonical membership for removed rows and discarded lanes", () => {
    const store = new NexusSessionStreamStore();
    const saved = [row("removed"), row("kept")];
    store.seed("Checker", saved, false, 0, page(saved));
    store.apply({ session: "Checker", op: "remove", rowId: "removed" });
    store.apply({ session: "Checker", op: "upsert", row: row("removed", 1) });
    const incoming = [row("new"), row("removed")];
    store.appendPage("Checker", incoming, page(incoming));
    expect(ids(store)).toEqual(["kept", "new", "removed"]);
    store.discard("Checker");
    store.seed("Checker", [row("removed"), row("new")], false);
    expect(ids(store)).toEqual(["removed", "new"]);
  });

  it("replaces canonical membership on a new root and retains live-only order on read failure", () => {
    const store = new NexusSessionStreamStore();
    const old = [row("old"), row("reused", 999)];
    store.seed("Checker", old, false, 0, page(old));
    const latest = [row("new"), row("reused")];
    store.seed("Checker", latest, false, store.getSnapshot("Checker").revision,
      { ...page(latest), headRootId: "replacement" }, true);
    store.apply({ session: "Checker", op: "upsert", row: row("live-one", 100) });
    store.apply({ session: "Checker", op: "upsert", row: row("live-two", 50) });
    store.seed("Checker", [row("live-two", 50)], false, store.getSnapshot("Checker").revision);
    expect(ids(store)).toEqual(["new", "reused", "live-one", "live-two"]);
  });
});

it("repairs an old insertion-ordered live cache using a complete identity-only replay", () => {
  const store = new NexusSessionStreamStore();
  store.seed("Checker", [row("b"), row("c"), row("a")], false);
  store.seed("Checker", [], false, store.getSnapshot("Checker").revision, undefined, false, ["a", "b", "c"]);
  expect(ids(store)).toEqual(["a", "b", "c"]);
});

it("repositions an earlier disjoint observation when a partial replay supplies its anchors", () => {
  const store = new NexusSessionStreamStore();
  store.seed("Checker", ["b", "c", "d"].map(id => row(id)), false);
  store.seed("Checker", [row("a")], false, store.getSnapshot("Checker").revision);
  expect(ids(store)).toEqual(["b", "c", "d", "a"]);
  // The observed [a,b,c] now places a before b. The bridge also retains c before d.
  store.seed("Checker", [], false, store.getSnapshot("Checker").revision, undefined, false, ["a", "b", "c", "d"]);
  expect(ids(store)).toEqual(["a", "b", "c", "d"]);
});

it("keeps older observed prefix rows before shared anchors when tailOrder omits them", () => {
  const store = new NexusSessionStreamStore();
  // Incoming live tail has older prefix [p1, p2] followed by shared [s1, s2, s3],
  // while a bounded backend tailOrder only covers [s1, cached-mid, s2, s3].
  // Omitted prefix rows must stay ahead of s1 instead of being appended after s3.
  const incoming = ["p1", "p2", "s1", "s2", "s3"].map((id) => row(id));
  store.seed("Checker", [row("s1"), row("cached-mid"), row("s2"), row("s3")], false);
  store.seed(
    "Checker",
    incoming,
    false,
    store.getSnapshot("Checker").revision,
    undefined,
    false,
    ["s1", "cached-mid", "s2", "s3"],
  );
  expect(ids(store)).toEqual(["p1", "p2", "s1", "cached-mid", "s2", "s3"]);
});

it("self-heals an already inverted retained tail when partial tailOrder omits prefix rows", () => {
  const store = new NexusSessionStreamStore();
  // Cold seed with partial tailOrder previously produced [s1, s2, p1, p2].
  store.seed("Checker", ["s1", "s2", "p1", "p2"].map((id) => row(id)), false);
  expect(ids(store)).toEqual(["s1", "s2", "p1", "p2"]);
  const incoming = ["p1", "p2", "s1", "s2"].map((id) => row(id));
  store.seed(
    "Checker",
    incoming,
    false,
    store.getSnapshot("Checker").revision,
    undefined,
    false,
    ["s1", "s2"],
  );
  expect(ids(store)).toEqual(["p1", "p2", "s1", "s2"]);
});

it("preserves omitted prefix and interior rows in applyBatch with partial observedOrder", () => {
  const store = new NexusSessionStreamStore();
  store.seed("Checker", [row("s1"), row("s2")], false);
  const incoming = ["p1", "s1", "mid", "s2", "after"].map((id) => row(id));
  store.applyBatch(
    incoming.map((r) => ({ session: "Checker", op: "upsert" as const, row: r })),
    { session: "Checker", rowIds: ["s1", "s2"] },
  );
  expect(ids(store)).toEqual(["p1", "s1", "mid", "s2", "after"]);
});
