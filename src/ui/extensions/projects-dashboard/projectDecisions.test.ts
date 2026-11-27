// Host admission of the Action Board's decisions snapshot (C35 "Decisions
// source") and the Decisions tab's labels. The host reads each provider field
// ONCE into plain frozen values and refuses anything that is not the current
// owner's open first page; confirmed zero, unknown and not-current counts
// never share a label.
import { describe, expect, it } from "vitest";
import type { ProjectDecisionsOwner } from "@/ports";
import type { ActionDecision } from "@/runtime/types/projects";
import {
  admitProjectDecisionsSnapshot,
  decisionOptionName,
  decisionsTabCount,
  needsYouCount,
  needsYouMore,
  type NeedsYouView,
} from "./projectDecisions";

const owner = (projectId = "p1"): ProjectDecisionsOwner =>
  Object.freeze({
    scope: Object.freeze({ kind: "project" as const, projectId }),
    limit: 5,
    readFirstPage: async () => {
      throw new Error("not read here");
    },
  });

function decision(overrides: Partial<ActionDecision> = {}): ActionDecision {
  return {
    id: "d1",
    ref: "D-3",
    project_id: "p1",
    track_id: null,
    title: "Ship the rail fix before the editor?",
    context: "Line one\n**not markdown**",
    area: "",
    options: [
      { key: "a", label: "Ship now", description: "Today." },
      { key: "b", label: "Wait for editor", description: "" },
    ],
    recommended_key: "a",
    recommendation: "Smaller risk.",
    state: "open",
    origin: "local_user",
    asked_by: { type: "user", id: "user", label: "User" },
    answer: null,
    revision: 1,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_000,
    decided_at: null,
    ...overrides,
  };
}

function current(target: ProjectDecisionsOwner, decisions: unknown[] = [decision()], openTotal = 1) {
  return { owner: target, state: "current", decisions, openTotal, readAt: 10 };
}

describe("admitProjectDecisionsSnapshot", () => {
  it("admits the current owner's open page as plain frozen values", () => {
    const target = owner();
    const admitted = admitProjectDecisionsSnapshot(current(target, [decision()], 7), target);
    expect(admitted.ok).toBe(true);
    if (!admitted.ok || admitted.view.state !== "current") throw new Error("not admitted");
    const [row] = admitted.view.decisions;
    expect(admitted.view.openTotal).toBe(7);
    expect(admitted.view.readAt).toBe(10);
    expect(row).toEqual({
      id: "d1",
      ref: "D-3",
      projectId: "p1",
      title: "Ship the rail fix before the editor?",
      context: "Line one\n**not markdown**",
      options: [
        { key: "a", label: "Ship now", description: "Today.", recommended: true },
        { key: "b", label: "Wait for editor", description: "", recommended: false },
      ],
      recommendation: "Smaller risk.",
      askedBy: { type: "user", id: "user", label: "User" },
      asker: null, linkedTicketId: null,
      createdAt: 1_700_000_000_000,
      revision: 1,
    });
    expect(Object.isFrozen(admitted.view)).toBe(true);
    expect(Object.isFrozen(admitted.view.decisions)).toBe(true);
    expect(Object.isFrozen(row)).toBe(true);
    expect(Object.isFrozen(row.options)).toBe(true);
    expect(Object.isFrozen(row.options[0])).toBe(true);
    expect(Object.isFrozen(row.askedBy)).toBe(true);
  });

  it("admits loading, failed and stale snapshots of the current owner", () => {
    const target = owner();
    expect(admitProjectDecisionsSnapshot({ owner: target, state: "loading" }, target)).toEqual({
      ok: true,
      view: { state: "loading" },
    });
    expect(admitProjectDecisionsSnapshot({ owner: target, state: "failed", error: "offline" }, target)).toEqual({
      ok: true,
      view: { state: "failed", error: "offline" },
    });
    const stale = admitProjectDecisionsSnapshot({ ...current(target), state: "stale", error: "offline" }, target);
    expect(stale.ok && stale.view).toMatchObject({ state: "stale", openTotal: 1, error: "offline" });
  });

  it.each([
    ["another owner's snapshot", () => current(owner())],
    ["an unknown state", (target: ProjectDecisionsOwner) => ({ owner: target, state: "fresh" })],
    ["more rows than the page", (target: ProjectDecisionsOwner) =>
      current(target, Array.from({ length: 6 }, (_, index) => decision({ id: `d${index}`, ref: `D-${index + 1}` })), 6)],
    ["a row that is not open", (target: ProjectDecisionsOwner) => current(target, [decision({ state: "decided" })])],
    ["a row of another project", (target: ProjectDecisionsOwner) => current(target, [decision({ project_id: "p2" })])],
    ["a row with no project", (target: ProjectDecisionsOwner) => current(target, [decision({ project_id: null })])],
    ["an empty id", (target: ProjectDecisionsOwner) => current(target, [decision({ id: "" })])],
    ["a bad alias", (target: ProjectDecisionsOwner) => current(target, [decision({ ref: "T-3" })])],
    ["more than eight options", (target: ProjectDecisionsOwner) =>
      current(target, [decision({ options: Array.from({ length: 9 }, (_, index) => ({ key: `k${index}`, label: `L${index}`, description: "" })) })])],
    ["a negative total", (target: ProjectDecisionsOwner) => current(target, [], -1)],
    ["a fractional total", (target: ProjectDecisionsOwner) => current(target, [], 1.5)],
    ["a total below the rows", (target: ProjectDecisionsOwner) => current(target, [decision(), decision({ id: "d2", ref: "D-4" })], 1)],
    ["a read time that is not finite", (target: ProjectDecisionsOwner) => ({ ...current(target), readAt: Number.NaN })],
    ["a stale snapshot without words", (target: ProjectDecisionsOwner) => ({ ...current(target), state: "stale" })],
    ["no object at all", () => "nope"],
  ])("refuses %s with a fixed host reason", (_name, build) => {
    const target = owner();
    const admitted = admitProjectDecisionsSnapshot(build(target), target);
    expect(admitted.ok).toBe(false);
    if (admitted.ok) return;
    expect(admitted.reason).toMatch(/^[a-z ,'-]+$/);
  });

  it("contains throwing getters and reads each field once", () => {
    const target = owner();
    const throwing = Object.defineProperty({ owner: target }, "state", {
      get() {
        throw new Error("provider getter broke");
      },
    });
    expect(admitProjectDecisionsSnapshot(throwing, target)).toMatchObject({ ok: false });
    const reads = { state: 0 };
    const counted = Object.defineProperty({ ...current(target) }, "state", {
      get() {
        reads.state += 1;
        return reads.state === 1 ? "current" : "failed";
      },
    });
    const admitted = admitProjectDecisionsSnapshot(counted, target);
    expect(admitted.ok && admitted.view.state).toBe("current");
    expect(reads.state).toBe(1);
  });
});

describe("Needs you labels", () => {
  const rows = (count: number) => {
    const target = owner();
    const admitted = admitProjectDecisionsSnapshot(
      current(target, Array.from({ length: count }, (_, index) => decision({ id: `d${index}`, ref: `D-${index + 1}` })), 7),
      target,
    );
    if (!admitted.ok) throw new Error("not admitted");
    return admitted.view;
  };
  const view = (value: unknown) => value as NeedsYouView;

  it("keeps confirmed zero, unknown and not-current apart on the header badge", () => {
    expect(needsYouCount(view({ state: "current", decisions: [], openTotal: 0, readAt: 1 }))).toEqual({
      text: null,
      name: "No open decisions",
    });
    expect(needsYouCount(view({ state: "current", decisions: [], openTotal: 1, readAt: 1 }))).toEqual({
      text: "1 open",
      name: "1 open decision",
    });
    expect(needsYouCount(rows(5))).toEqual({ text: "7 open", name: "7 open decisions" });
    expect(needsYouCount(view({ state: "stale", decisions: [], openTotal: 7, readAt: 1, error: "x" }))).toEqual({
      text: "7 open",
      name: "7 open decisions, not current",
    });
    for (const unknown of [{ state: "loading" }, { state: "failed", error: "x" }, { state: "unavailable" }]) {
      expect(needsYouCount(view(unknown))).toEqual({ text: "?", name: "Open decisions unknown" });
    }
  });

  it("shows a number on the tab only for a confirmed count above zero", () => {
    expect(decisionsTabCount(rows(5))).toEqual({ text: "7", name: "Decisions, 7 open" });
    expect(decisionsTabCount(view({ state: "current", decisions: [], openTotal: 0, readAt: 1 }))).toEqual({
      text: null,
      name: "Decisions, none open",
    });
    expect(decisionsTabCount(view({ state: "stale", decisions: [], openTotal: 7, readAt: 1, error: "x" }))).toEqual({
      text: "?",
      name: "Decisions, open count not current",
    });
    for (const unknown of [{ state: "loading" }, { state: "failed", error: "x" }, { state: "unavailable" }]) {
      expect(decisionsTabCount(view(unknown))).toEqual({ text: "?", name: "Decisions, open count unknown" });
    }
  });

  it("counts '+N more' from the backend's total, never from loaded rows alone", () => {
    expect(needsYouMore(rows(5))).toBe(2);
    expect(needsYouMore(view({ state: "current", decisions: [], openTotal: 0, readAt: 1 }))).toBe(0);
    expect(needsYouMore(view({ state: "loading" }))).toBe(0);
  });

  it("names an option by key and label, and says when it is recommended", () => {
    expect(decisionOptionName({ key: "a", label: "Ship now", description: "", recommended: true })).toBe(
      "(a) Ship now, recommended",
    );
    expect(decisionOptionName({ key: "b", label: "Wait", description: "", recommended: false })).toBe("(b) Wait");
  });
});
