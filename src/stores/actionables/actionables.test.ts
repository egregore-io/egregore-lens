// Actionables (Owner 2026-11-25: "actionables are decisions, tickets or
// anything that requires me"): one list of everything waiting on the person
// for a project, each with its kind, who asks, how long it has waited and
// the one action it needs. A pure source: the Overview, the inbox and a
// header mark read the same list.
import { describe, expect, it } from "vitest";
import { installWindowReviewMetadata, isPersonAssignee, projectActionables, ticketWaitsOnPerson, type ActionableTicket } from "./actionables";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

const ticket = (id: string, patch: Partial<ActionableTicket> = {}): ActionableTicket => ({
  id, ref: `T-${id}`, title: `Ticket ${id}`, description: "", status: "todo", egregoreProjectId: "p1",
  assignee: { type: "user", id: "owner" }, origin: { type: "agent", id: "triage" },
  createdAt: NOW - 10 * HOUR, updatedAt: NOW - HOUR, completedAt: null, statusChangedAt: NOW - HOUR, ...patch,
});

describe("projectActionables", () => {
  it("routes explicit Ready states by closer, independent of the builder assignment", () => {
    const tickets = [
      ticket("1", { status: "ready_for_owner", assignee: { type: "profile", id: "builder" } }),
      ticket("2", { status: "ready_for_pm" }),
      ticket("3", { status: "ready", description: "Now: Install this build" }),
    ];
    const rows = projectActionables({ projectId: "p1", now: NOW, tickets, decisions: [], discussions: [] });
    expect(rows.map(row => [row.ref, row.action, row.reasons])).toEqual([
      ["T-1", "review", ["Ready for Owner"]],
      ["T-3", "review", ["Ready for Owner"]],
    ]);
  });

  it("lists decisions and tickets, longest waiting first, each with its action and its reasons", () => {
    const list = projectActionables({
      projectId: "p1",
      now: NOW,
      tickets: [
        ticket("1", { status: "in_review", statusChangedAt: NOW - 5 * HOUR }),
        ticket("2", { status: "todo", description: "**Now:** Install Gateway package r9d", statusChangedAt: NOW - 2 * HOUR }),
        ticket("3", { status: "in_progress", statusChangedAt: NOW - 30 * 60_000 }),
        ticket("4", { status: "backlog", statusChangedAt: NOW - 20 * 60_000 }),
        ticket("5", { status: "done" }),
        ticket("5b", { status: "cancelled" }),
        ticket("6", { assignee: { type: "user", id: "nimbus" } }),
        ticket("7", { egregoreProjectId: "p2" }),
      ],
      decisions: [{ id: "d1", ref: "D-45", title: "Which recorder owns the window?", askedBy: { label: "triage" }, createdAt: NOW - 8 * HOUR }],
      discussions: [],
    });
    expect(list.map((entry) => [entry.kind, entry.ref, entry.action, entry.reasons, entry.waitedMs / HOUR])).toEqual([
      ["decision", "D-45", "decide", ["Open decision"], 8],
      ["ticket", "T-1", "review", ["In review with you"], 5],
      ["ticket", "T-2", "install", ["Assigned to you"], 2],
      ["ticket", "T-3", "do", ["Assigned to you"], 0.5],
      // Assigned and not terminal: the backlog counts too.
      ["ticket", "T-4", "do", ["Assigned to you"], 20 / 60],
    ]);
    expect(list[0]!.target).toEqual({ kind: "decision", decisionId: "d1", ref: "D-45" });
  });

  // The real board, 2026-11-25: 51 rows of "triage · Answer", each an agent's progress line
  // moved into a ticket's discussion, none sent to the person. Only an entry addressed TO the
  // person (one of its recipients is the person), with no reply from them since, is a question.
  it("never counts an agent's last word that was not addressed to the person", () => {
    const list = projectActionables({
      projectId: "p1", now: NOW, decisions: [],
      tickets: [ticket("6", { assignee: { type: "user", id: "nimbus" } })],
      discussions: [
        { taskId: "6", threadId: "th1", state: "open", latest: { id: "e1", preview: "Moved: history of T-6", author: { kind: "agent", label: "triage" }, createdAt: NOW - 6 * HOUR } },
        { taskId: "6", threadId: "th2", state: "open", latest: { id: "e2", preview: "Round 3 built", author: { kind: "agent", label: "nimbus" }, createdAt: NOW - HOUR, addressedToPerson: false } },
      ],
    });
    expect(list).toEqual([]);
  });

  it("counts a question addressed to the person, once per ticket, merged with the ticket's own reason", () => {
    const list = projectActionables({
      projectId: "p1", now: NOW, decisions: [],
      tickets: [ticket("1", { status: "in_review", statusChangedAt: NOW - 5 * HOUR }), ticket("6", { assignee: { type: "user", id: "nimbus" } })],
      discussions: [
        { taskId: "1", threadId: "a", state: "open", latest: { id: "x", preview: "Ship it?", author: { kind: "agent", label: "prism" }, createdAt: NOW - 3 * HOUR, addressedToPerson: true } },
        { taskId: "1", threadId: "b", state: "open", latest: { id: "y", preview: "And this?", author: { kind: "agent", label: "prism" }, createdAt: NOW - 2 * HOUR, addressedToPerson: true } },
        { taskId: "6", threadId: "c", state: "open", latest: { id: "z", preview: "Is 4 GB per agent?", author: { kind: "agent", label: "nimbus" }, createdAt: NOW - 4 * HOUR, addressedToPerson: true } },
        // The person answered last: nothing waits.
        { taskId: "6", threadId: "d", state: "open", latest: { id: "w", preview: "Per agent.", author: { kind: "user", label: "You" }, createdAt: NOW - HOUR, addressedToPerson: true } },
      ],
    });
    expect(list.map((entry) => [entry.kind, entry.ref, entry.action, entry.reasons])).toEqual([
      ["ticket", "T-1", "review", ["In review with you", "Asked you"]],
      ["discussion", "T-6", "answer", ["Asked you"]],
    ]);
    expect(list[1]!.target).toEqual({ kind: "discussion", taskId: "6", ref: "T-6", threadId: "c" });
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

  it("classifies dated Now install tickets via the shared brief parser and preserves install-window metadata", () => {
    const dated = ticket("dated-install", {
      egregoreProjectId: "",
      status: "todo",
      scheduledStart: "2026-11-29T13:00",
      description: "Context line.\n\nNow (2026-11-29 ~13:00): Install r8g package\nLeft:\n1. Owner runs it.",
      statusChangedAt: NOW - HOUR,
    });
    const [entry] = projectActionables({ projectId: "", now: NOW, tickets: [dated], decisions: [], discussions: [] });
    expect(entry?.action).toBe("install");
    expect(entry?.why).toContain("install");
    const approvedMeta = installWindowReviewMetadata(dated, "approved");
    expect(approvedMeta.installWindowRequest).toBe("Install r8g package");
    expect(ticketWaitsOnPerson({ ...dated, metadata: approvedMeta }, NOW)).toBe(false);
  });

  it("preserves existing single-line install approvals for unchanged multiline Now briefs while catching real changes", () => {
    const multiline = ticket("multi-install", {
      egregoreProjectId: "",
      status: "todo",
      scheduledStart: "2026-11-29T13:00",
      description: "Now (2026-11-29 ~13:00): Install reviewed patch.\nKeep prior configuration.\nLeft:\n1. Verify.",
      metadata: {
        installWindowDecision: "approved",
        installWindowRequest: "Install reviewed patch.",
        installWindowStart: "2026-11-29T13:00",
        installWindowEnd: "",
        installWindowDeferredUntil: null,
      },
      statusChangedAt: NOW - HOUR,
    });
    expect(ticketWaitsOnPerson(multiline, NOW)).toBe(false);

    // Real request change or window change still returns the ticket to Needs you.
    const changedRequest = {
      ...multiline,
      description: "Now (2026-11-29 ~13:00): Install v2 patch.\nKeep prior configuration.",
    };
    expect(ticketWaitsOnPerson(changedRequest, NOW)).toBe(true);
    const changedWindow = { ...multiline, scheduledStart: "2026-11-29T15:00" };
    expect(ticketWaitsOnPerson(changedWindow, NOW)).toBe(true);
  });
});
