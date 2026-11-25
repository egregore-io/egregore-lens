// Actionables (Owner 2026-11-25: "actionables are decisions, tickets or
// anything that requires me"): one list of everything waiting on the person
// for a project, each with its kind, who asks, how long it has waited and
// the one action it needs. A pure source: the Overview, the inbox and a
// header mark read the same list.
import { describe, expect, it } from "vitest";
import { isPersonAssignee, projectActionables, type ActionableTicket } from "./actionables";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

const ticket = (id: string, patch: Partial<ActionableTicket> = {}): ActionableTicket => ({
  id, ref: `T-${id}`, title: `Ticket ${id}`, description: "", status: "todo", egregoreProjectId: "p1",
  assignee: { type: "user", id: "owner" }, origin: { type: "agent", id: "triage" },
  createdAt: NOW - 10 * HOUR, updatedAt: NOW - HOUR, completedAt: null, statusChangedAt: NOW - HOUR, ...patch,
});

describe("projectActionables", () => {
  it("lists decisions, tickets and unanswered questions, longest waiting first, each with its action", () => {
    const list = projectActionables({
      projectId: "p1",
      now: NOW,
      tickets: [
        ticket("1", { status: "in_review", statusChangedAt: NOW - 5 * HOUR }),
        ticket("2", { status: "todo", description: "**Now:** Install Gateway package r9d", statusChangedAt: NOW - 2 * HOUR }),
        ticket("3", { status: "in_progress", statusChangedAt: NOW - 30 * 60_000 }),
        ticket("4", { status: "backlog" }),
        ticket("5", { status: "done" }),
        ticket("6", { assignee: { type: "user", id: "nimbus" } }),
        ticket("7", { egregoreProjectId: "p2" }),
      ],
      decisions: [{ id: "d1", ref: "D-45", title: "Which recorder owns the window?", askedBy: { label: "triage" }, createdAt: NOW - 8 * HOUR }],
      discussions: [
        { taskId: "6", threadId: "th1", state: "open", latest: { id: "e1", preview: "Is 4 GB per agent?", author: { kind: "agent", label: "nimbus" }, createdAt: NOW - 3 * HOUR } },
        { taskId: "6", threadId: "th2", state: "open", latest: { id: "e2", preview: "Thanks", author: { kind: "user", label: "You" }, createdAt: NOW - HOUR } },
        { taskId: "6", threadId: "th3", state: "closed", latest: { id: "e3", preview: "Done?", author: { kind: "agent", label: "nimbus" }, createdAt: NOW - HOUR } },
      ],
    });
    expect(list.map((entry) => [entry.kind, entry.ref, entry.action, entry.askedBy, entry.waitedMs / HOUR])).toEqual([
      ["decision", "D-45", "decide", "triage", 8],
      ["ticket", "T-1", "review", "triage", 5],
      ["discussion", "T-6", "answer", "nimbus", 3],
      ["ticket", "T-2", "install", "triage", 2],
      ["ticket", "T-3", "do", "triage", 0.5],
    ]);
    expect(list[2]!.target).toEqual({ kind: "discussion", taskId: "6", ref: "T-6", threadId: "th1" });
    expect(list[0]!.target).toEqual({ kind: "decision", decisionId: "d1", ref: "D-45" });
    expect(list[1]!.why).toMatch(/review/i);
  });

  it("names no asker for a decision the person put on the board themself", () => {
    const [entry] = projectActionables({ projectId: "p1", now: NOW, tickets: [], discussions: [],
      decisions: [{ id: "d2", ref: "D-4", title: "Ship it?", askedBy: { type: "user", label: "User" }, createdAt: NOW - HOUR }] });
    expect(entry!.askedBy).toBeNull();
  });

  it("is empty when nothing waits, and keeps a slot for terminal requests (regression, not built)", () => {
    expect(projectActionables({ projectId: "p1", now: NOW, tickets: [], decisions: [], discussions: [] })).toEqual([]);
    const withTerminal = projectActionables({
      projectId: "p1", now: NOW, tickets: [], decisions: [], discussions: [],
      terminalRequests: [{ id: "tr1", title: "Allow Bash: npm test", askedBy: "nimbus", createdAt: NOW - HOUR }],
    });
    expect(withTerminal.map((entry) => [entry.kind, entry.action])).toEqual([["terminal", "answer"]]);
  });

  it("knows the person by the board's assignee name", () => {
    expect(isPersonAssignee("owner")).toBe(true);
    expect(isPersonAssignee("OWNER")).toBe(true);
    expect(isPersonAssignee("nimbus")).toBe(false);
    expect(isPersonAssignee("")).toBe(false);
  });
});
