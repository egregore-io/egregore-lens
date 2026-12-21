import { describe, expect, it } from "vitest";
import {
  assertPaneContextCompatible,
  isPaneContextBinding,
  isPaneContextOpenSpec,
  isPaneContextRef,
  isPaneContextRequirement,
  matchesPaneContextRequirement,
  materializePaneContext,
  paneContextRefEquals,
  type PaneContextBinding,
} from "./paneContextBinding";
import { buildPaneContext, TRANSIENT_SMELL_FIXTURES } from "./paneContextFixtures";

const validSubject = { kind: "lens.plugins.nexus.thread", id: "egregore-lens", label: "#egregore-lens" };

describe("paneContextBinding: validator (I11 structural denylist)", () => {
  it("accepts a minimal durable binding", () => {
    const binding: PaneContextBinding = { subject: validSubject };
    expect(isPaneContextBinding(binding)).toBe(true);
  });
  it("rejects empty kind and empty id (I3)", () => {
    expect(isPaneContextRef({ kind: "", id: "x" })).toBe(false);
    expect(isPaneContextRef({ kind: "x", id: "" })).toBe(false);
  });
  it("rejects structurally non-durable values (functions, Dates, Maps, class instances)", () => {
    expect(isPaneContextBinding({ subject: validSubject, metadata: { fn: () => 1 } })).toBe(false);
    expect(isPaneContextBinding({ subject: validSubject, metadata: { d: new Date() } })).toBe(false);
    expect(isPaneContextBinding({ subject: validSubject, metadata: { m: new Map() } })).toBe(false);
  });
  it("rejects cyclic metadata", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(isPaneContextBinding({ subject: validSubject, metadata: cyclic })).toBe(false);
  });
});

describe("paneContextBinding: ref equality is kind+id only (contract §150)", () => {
  it("equal when kind and id match, ignoring role/label", () => {
    expect(paneContextRefEquals(
      { kind: "lens.profile", id: "default", role: "a", label: "A" },
      { kind: "lens.profile", id: "default", role: "b", label: "B" },
    )).toBe(true);
  });
  it("unequal when kind differs", () => {
    expect(paneContextRefEquals({ kind: "x", id: "1" }, { kind: "y", id: "1" })).toBe(false);
  });
  it("unequal when id differs", () => {
    expect(paneContextRefEquals({ kind: "x", id: "1" }, { kind: "x", id: "2" })).toBe(false);
  });
});

describe("matchesPaneContextRequirement (§2.4, generic exact-match only)", () => {
  const snap = {
    sourcePaneId: "p1",
    paneContextBinding: {
      subject: { kind: "lens.plugins.nexus.thread", id: "egregore-lens" },
      scope: { kind: "lens.profile", id: "default" },
      purpose: "lens.auxiliary",
      refs: [{ kind: "lens.plugins.nexus.agent", id: "helper" }],
    },
  } as const;

  it("subjectKinds matches subject.kind", () => {
    expect(matchesPaneContextRequirement(snap, { subjectKinds: ["lens.plugins.nexus.thread"] })).toBe(true);
    expect(matchesPaneContextRequirement(snap, { subjectKinds: ["lens.other"] })).toBe(false);
  });
  it("scopeKinds matches scope.kind", () => {
    expect(matchesPaneContextRequirement(snap, { scopeKinds: ["lens.profile"] })).toBe(true);
  });
  it("purposes matches purpose", () => {
    expect(matchesPaneContextRequirement(snap, { purposes: ["lens.auxiliary"] })).toBe(true);
    expect(matchesPaneContextRequirement(snap, { purposes: ["lens.settings"] })).toBe(false);
  });
  it("refKinds matches any of subject/scope/origin/refs kinds", () => {
    expect(matchesPaneContextRequirement(snap, { refKinds: ["lens.plugins.nexus.agent"] })).toBe(true);
    expect(matchesPaneContextRequirement(snap, { refKinds: ["lens.profile"] })).toBe(true);
  });
  it("empty requirement matches any present context; missing context never matches a constraint", () => {
    expect(matchesPaneContextRequirement(snap, {})).toBe(true);
    expect(matchesPaneContextRequirement({ sourcePaneId: "p2" }, { subjectKinds: ["x"] })).toBe(false);
    expect(matchesPaneContextRequirement({ sourcePaneId: "p2" }, {})).toBe(true);
  });
});

const activeSnap = {
  sourcePaneId: "p1",
  paneContextBinding: {
    subject: { kind: "lens.thread", id: "t1" },
    scope: { kind: "lens.profile", id: "default" },
    origin: { source: { kind: "lens.agent", id: "helper" } },
    purpose: "lens.auxiliary",
  },
} as const;

describe("materializePaneContext (§2.5 deterministic law)", () => {
  it("rule 4: no requiresContext, no paneContext → undefined", () => {
    expect(materializePaneContext({ activeContextSnapshot: activeSnap })).toBeUndefined();
  });
  it("rule 3: requiresContext matched, paneContext omitted → implicit {source:active}", () => {
    const out = materializePaneContext({
      activeContextSnapshot: activeSnap,
      requiresContext: { subjectKinds: ["lens.thread"] },
    });
    expect(out?.subject).toEqual(activeSnap.paneContextBinding.subject);
  });
  it("rule 2: requiresContext present but unmatched → throws (forced select fails loud)", () => {
    expect(() =>
      materializePaneContext({
        activeContextSnapshot: { sourcePaneId: "p2" },
        requiresContext: { subjectKinds: ["lens.thread"] },
      }),
    ).toThrow();
  });
  it("rule 5: {source:none} with requiresContext → throws (illegal)", () => {
    expect(() =>
      materializePaneContext({
        activeContextSnapshot: activeSnap,
        requiresContext: { subjectKinds: ["lens.thread"] },
        paneContext: { source: "none" },
      }),
    ).toThrow();
  });
  it("rule 5: {source:none} without requiresContext → undefined", () => {
    expect(materializePaneContext({ activeContextSnapshot: activeSnap, paneContext: { source: "none" } })).toBeUndefined();
  });
  it("rule 6: {source:active} may replace purpose, append refs (deduped), merge metadata; not subject/scope/origin", () => {
    const out = materializePaneContext({
      activeContextSnapshot: activeSnap,
      paneContext: {
        source: "active",
        purpose: "lens.inspector",
        appendRefs: [
          { kind: "lens.file", id: "f1", label: "keep" },
          { kind: "lens.file", id: "f1", label: "dropped-dup" },
        ],
        metadata: { mode: "x" },
      },
    });
    expect(out?.purpose).toBe("lens.inspector");
    expect(out?.subject).toEqual(activeSnap.paneContextBinding.subject);
    expect(out?.refs).toEqual([{ kind: "lens.file", id: "f1", label: "keep" }]);
    expect(out?.metadata).toEqual({ mode: "x" });
  });
  it("rule 7: {source:static} incompatible with requiresContext → throws", () => {
    expect(() =>
      materializePaneContext({
        activeContextSnapshot: activeSnap,
        requiresContext: { subjectKinds: ["lens.thread"] },
        paneContext: { source: "static", value: { subject: { kind: "lens.unrelated", id: "z" } } },
      }),
    ).toThrow();
  });
  it("rule 7: {source:static} that carries active subject as a durable ref → emitted exactly", () => {
    const value = {
      subject: { kind: "lens.settings.section", id: "appearance" },
      refs: [{ kind: "lens.thread", id: "t1" }],
    };
    const out = materializePaneContext({
      activeContextSnapshot: activeSnap,
      requiresContext: { subjectKinds: ["lens.thread"] },
      paneContext: { source: "static", value },
    });
    expect(out).toEqual(value);
  });
  it("emitted paneContextBinding never contains sourcePaneId (I12 raw-id guard)", () => {
    const snap = { sourcePaneId: "pane-raw-7f0260a", paneContextBinding: { subject: { kind: "lens.thread", id: "t1" } } };
    const out = materializePaneContext({ activeContextSnapshot: snap, paneContext: { source: "active" } });
    expect(JSON.stringify(out ?? {})).not.toContain("pane-raw-7f0260a");
  });
});

describe("assertPaneContextCompatible (I7 / chat I9, §2.3)", () => {
  it("passes when chatBinding.bindingRef.subject and paneContext.subject agree on kind+id", () => {
    expect(() =>
      assertPaneContextCompatible({
        chatBinding: { resolverId: "nexus", target: { t: 1 }, bindingRef: { subject: { kind: "lens.thread", id: "t1" } } },
        paneContextBinding: { subject: { kind: "lens.thread", id: "t1", label: "differs-ok" } },
      }),
    ).not.toThrow();
  });
  it("throws when the same-role subject ref names a different id (silent conflict)", () => {
    expect(() =>
      assertPaneContextCompatible({
        chatBinding: { resolverId: "nexus", target: { t: 1 }, bindingRef: { subject: { kind: "lens.thread", id: "t1" } } },
        paneContextBinding: { subject: { kind: "lens.thread", id: "t2" } },
      }),
    ).toThrow();
  });
  it("no-op when either binding is absent", () => {
    expect(() => assertPaneContextCompatible({ paneContextBinding: { subject: { kind: "x", id: "1" } } })).not.toThrow();
    expect(() => assertPaneContextCompatible({ chatBinding: { resolverId: "r", target: {} } })).not.toThrow();
  });

  // --- SurfaceAssociation overlap, kind-overlap rule (§2.3:200, Integrator-ratified) ---
  it("(a) mismatch throws: project association id differs from a same-kind context ref", () => {
    expect(() =>
      assertPaneContextCompatible({
        associations: [{ type: "project", projectId: "proj-A", role: "home" }],
        paneContextBinding: { subject: { kind: "lens.settings.section", id: "x" }, refs: [{ kind: "lens.project", id: "proj-B" }] },
      }),
    ).toThrow();
  });
  it("(b) match passes: projected ref agrees on kind+id (role/label ignored)", () => {
    expect(() =>
      assertPaneContextCompatible({
        associations: [{ type: "project", projectId: "proj-A", role: "home" }],
        paneContextBinding: { subject: { kind: "lens.project", id: "proj-A", label: "differs-ok" } },
      }),
    ).not.toThrow();
  });
  it("(c) non-overlapping kinds are a no-op (session assoc, thread-only context)", () => {
    expect(() =>
      assertPaneContextCompatible({
        associations: [{ type: "session", sessionId: "s-9", role: "primary" }],
        paneContextBinding: { subject: { kind: "lens.thread", id: "t1" } },
      }),
    ).not.toThrow();
  });
  it("(d) empty associations are a no-op", () => {
    expect(() =>
      assertPaneContextCompatible({
        associations: [],
        paneContextBinding: { subject: { kind: "lens.thread", id: "t1" } },
      }),
    ).not.toThrow();
  });
});

describe("isPaneContextBinding: whole-object durability (§2.2/I11 — extras, nesting, arrays)", () => {
  const subject = { kind: "lens.thread", id: "t1" };

  it("rejects a non-durable EXTRA field on the binding", () => {
    expect(isPaneContextBinding({ subject, extra: () => 1 })).toBe(false);
  });
  it("rejects a non-durable EXTRA field nested inside a ref", () => {
    expect(isPaneContextBinding({ subject: { kind: "lens.thread", id: "t1", extra: () => 1 } })).toBe(false);
  });
  it("rejects a non-durable EXTRA field nested inside origin", () => {
    expect(isPaneContextBinding({ subject, origin: { source: { kind: "x", id: "y" }, extra: new Date() } })).toBe(false);
  });
  it("rejects a sparse refs array", () => {
    const refs: unknown[] = [];
    refs[2] = { kind: "a", id: "1" };
    expect(isPaneContextBinding({ subject, refs })).toBe(false);
  });
  it("rejects a refs array carrying extra (non-index) properties", () => {
    const refs: unknown[] = [{ kind: "a", id: "1" }];
    (refs as unknown as Record<string, unknown>).extra = "x";
    expect(isPaneContextBinding({ subject, refs })).toBe(false);
  });
  it("rejects a sparse origin.via array", () => {
    const via: unknown[] = [];
    via[1] = { kind: "a", id: "1" };
    expect(isPaneContextBinding({ subject, origin: { source: { kind: "x", id: "y" }, via } })).toBe(false);
  });
  it("rejects symbol-keyed metadata", () => {
    const metadata: Record<string | symbol, unknown> = {};
    metadata[Symbol("s")] = 1;
    expect(isPaneContextBinding({ subject, metadata })).toBe(false);
  });
  it("rejects non-enumerable metadata properties", () => {
    const metadata: Record<string, unknown> = {};
    Object.defineProperty(metadata, "hidden", { value: 1, enumerable: false });
    expect(isPaneContextBinding({ subject, metadata })).toBe(false);
  });
  it("still accepts a fully durable binding with nested refs/origin/metadata", () => {
    expect(isPaneContextBinding({
      subject,
      scope: { kind: "lens.profile", id: "default" },
      origin: { source: { kind: "lens.agent", id: "helper" }, via: [{ kind: "lens.step", id: "s1" }], reason: "opened-from" },
      refs: [{ kind: "lens.file", id: "f1" }],
      metadata: { mode: "thread", nested: { ok: true }, list: [1, 2, 3] },
    })).toBe(true);
  });
});

describe("isPaneContextRef: standalone durability", () => {
  it("rejects a ref carrying a non-durable extra field", () => {
    expect(isPaneContextRef({ kind: "x", id: "1", extra: () => 1 })).toBe(false);
  });
  it("accepts a clean ref with role/label", () => {
    expect(isPaneContextRef({ kind: "x", id: "1", role: "r", label: "L" })).toBe(true);
  });
});

describe("isPaneContextBinding: array index descriptor durability (§2.2/I11)", () => {
  const subject = { kind: "lens.thread", id: "t1" };

  it("rejects a refs array with a NON-ENUMERABLE index element", () => {
    const refs: unknown[] = [{ kind: "a", id: "1" }];
    Object.defineProperty(refs, "0", { value: { kind: "a", id: "1" }, enumerable: false, writable: true, configurable: true });
    expect(isPaneContextBinding({ subject, refs })).toBe(false);
  });
  it("rejects a refs array with an ACCESSOR index element", () => {
    const refs: unknown[] = [];
    Object.defineProperty(refs, "0", { get: () => ({ kind: "a", id: "1" }), enumerable: true, configurable: true });
    expect(isPaneContextBinding({ subject, refs })).toBe(false);
  });
  it("rejects an origin.via array with a NON-ENUMERABLE index element", () => {
    const via: unknown[] = [{ kind: "a", id: "1" }];
    Object.defineProperty(via, "0", { value: { kind: "a", id: "1" }, enumerable: false, writable: true, configurable: true });
    expect(isPaneContextBinding({ subject, origin: { source: { kind: "x", id: "y" }, via } })).toBe(false);
  });
  it("rejects an origin.via array with an ACCESSOR index element", () => {
    const via: unknown[] = [];
    Object.defineProperty(via, "0", { get: () => ({ kind: "a", id: "1" }), enumerable: true, configurable: true });
    expect(isPaneContextBinding({ subject, origin: { source: { kind: "x", id: "y" }, via } })).toBe(false);
  });
  it("still accepts a normal dense refs array of plain data elements", () => {
    expect(isPaneContextBinding({ subject, refs: [{ kind: "a", id: "1" }, { kind: "b", id: "2" }] })).toBe(true);
  });
});

describe("I12 semantic denylist (fixture-driven review aid)", () => {
  it("builder produces a valid minimal binding", () => {
    expect(isPaneContextBinding(buildPaneContext({ kind: "lens.thread", id: "t1" }))).toBe(true);
  });
  it("transient-smell fixtures are DURABLE-valid but flagged for human review (I12 is NOT validator-enforced)", () => {
    // Each smell fixture PASSES the structural validator (proves I11 != I12):
    // they must be caught by review, not by isPaneContextBinding.
    for (const f of TRANSIENT_SMELL_FIXTURES) expect(isPaneContextBinding(f.value)).toBe(true);
    expect(TRANSIENT_SMELL_FIXTURES.length).toBeGreaterThan(0);
  });
});

describe("I10 / rule 8: core is opaque to plugin-specific kinds", () => {
  it("materialization + matching behave identically for two arbitrary plugin kinds", () => {
    const mk = (kind: string) => ({ sourcePaneId: "p", paneContextBinding: { subject: { kind, id: "x" } } });
    const req = { subjectKinds: ["lens.plugins.A.thing"] };
    // Same shape, different plugin namespace → matching depends only on the
    // declared requirement, never on a hard-coded core branch for the kind.
    expect(matchesPaneContextRequirement(mk("lens.plugins.A.thing"), req)).toBe(true);
    expect(matchesPaneContextRequirement(mk("lens.plugins.B.thing"), req)).toBe(false);
    // materialize spreads whatever kind it is given — no per-kind branch.
    expect(
      materializePaneContext({ activeContextSnapshot: mk("lens.plugins.B.thing"), paneContext: { source: "active" } })?.subject.kind,
    ).toBe("lens.plugins.B.thing");
  });
});

describe("isPaneContextRequirement + isPaneContextOpenSpec (B3 registration validators)", () => {
  it("accepts a valid requirement (string arrays) and rejects non-string-array fields", () => {
    expect(isPaneContextRequirement({ subjectKinds: ["lens.thread"], purposes: ["p"] })).toBe(true);
    expect(isPaneContextRequirement({})).toBe(true);
    expect(isPaneContextRequirement({ subjectKinds: [42] })).toBe(false);
    expect(isPaneContextRequirement({ subjectKinds: "x" })).toBe(false);
    expect(isPaneContextRequirement({ disabledReason: 5 })).toBe(false);
    expect(isPaneContextRequirement(null)).toBe(false);
  });
  it("accepts valid open specs and rejects invalid source / non-durable static value", () => {
    expect(isPaneContextOpenSpec({ source: "none" })).toBe(true);
    expect(isPaneContextOpenSpec({ source: "active" })).toBe(true);
    expect(isPaneContextOpenSpec({ source: "static", value: { subject: { kind: "x", id: "y" } } })).toBe(true);
    expect(isPaneContextOpenSpec({ source: "bogus" })).toBe(false);
    expect(isPaneContextOpenSpec({ source: "static", value: { subject: { kind: "x", id: "y" }, metadata: { live: () => 1 } } })).toBe(false);
    expect(isPaneContextOpenSpec({ source: "static" })).toBe(false);
  });
});
