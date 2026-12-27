// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LENS_ACTION_ITEMS_REFRESH_EVENT,
  LENS_COMMENT_THREADS_REFRESH_EVENT,
} from "@/lib/protocol";
import type {
  PersistedActionItem,
  ProjectActivityEntry,
  ProjectActivityListInput,
  ProjectActivityListResult,
} from "@/ui/extensions/host";
import type { ProjectFleetLinkMember, ProjectFleetSessionMember } from "./projectFleet";
import { ProjectActivityPanel } from "./ProjectActivityPanel";

const mockOpenTaskTab = vi.fn();
const buildFeatures = vi.hoisted(() => ({ egregoreChatEnabled: true, paneSplittingEnabled: true }));
vi.mock("@/lib/buildFeatures", () => buildFeatures);

vi.mock("@/ui/extensions/host", async () => {
  const actual = await vi.importActual<typeof import("@/ui/extensions/host")>("@/ui/extensions/host");
  return {
    ...actual,
    useOpenTaskTabOptional: () => mockOpenTaskTab,
  };
});

function makeEntry(overrides: Partial<ProjectActivityEntry> = {}): ProjectActivityEntry {
  return {
    id: overrides.id ?? "upd:u1",
    source_kind: overrides.source_kind ?? "action_item_update",
    kind: overrides.kind ?? "started",
    auto: overrides.auto ?? false,
    actor: overrides.actor ?? "scribe",
    summary: overrides.summary ?? "Started implementing the activity feed",
    created_at: overrides.created_at ?? Date.now() - 5 * 60_000,
    target_kind: overrides.target_kind ?? "ticket",
    target_id: overrides.target_id ?? "item-1",
    target_ref: overrides.target_ref !== undefined ? overrides.target_ref : "T-42",
    ticket_id: overrides.ticket_id !== undefined ? overrides.ticket_id : "item-1",
    ticket_ref: overrides.ticket_ref !== undefined ? overrides.ticket_ref : "T-42",
  };
}

function makeAction(overrides: Partial<PersistedActionItem> = {}): PersistedActionItem {
  return {
    id: overrides.id ?? "item-1",
    ref: overrides.ref ?? "T-42",
    title: overrides.title ?? "Project Overview Activity Feed",
    description: "",
    status: overrides.status ?? "in_progress",
    priority: "medium",
    assignee: overrides.assignee ?? { id: "scribe", type: "profile" },
    egregoreProjectId: "proj-1",
    createdAt: Date.now() - 3_600_000,
    updatedAt: Date.now() - 60_000,
    metadata: overrides.metadata ?? {},
  } as PersistedActionItem;
}

function makeLinkMember(overrides: Partial<ProjectFleetLinkMember> = {}): ProjectFleetLinkMember {
  return {
    kind: "link",
    id: overrides.id ?? "link:lens.nexus:nexus:lnk-1",
    linkId: overrides.linkId ?? "lnk-1",
    extensionId: "lens.nexus",
    integrationId: "nexus",
    label: overrides.label ?? "scribe",
    kindLabel: "Nexus agent",
    providerTitle: "Nexus",
    state: overrides.state ?? "online",
    activity: overrides.activity,
    statusLabel: overrides.statusLabel ?? "online",
    detail: overrides.detail ?? "claude",
    live: true,
    openable: true,
  };
}

function makeSessionMember(overrides: Partial<ProjectFleetSessionMember> = {}): ProjectFleetSessionMember {
  return {
    kind: "session",
    id: overrides.id ?? "sess-1",
    title: overrides.title ?? "Fix gateway hang",
    agentLabel: overrides.agentLabel ?? "peer",
    contextLabel: "repo · claude",
    profileLabel: "claude",
    repoLabel: "repo",
    status: overrides.status ?? "running",
    statusLabel: overrides.status === "waiting" ? "waiting" : "running",
    taskId: overrides.taskId ?? null,
    updatedAt: Date.now() - 2 * 60_000,
    concierge: false,
    session: {
      id: overrides.id ?? "sess-1",
      title: overrides.title ?? "Fix gateway hang",
      created_at: Date.now() - 600_000,
      updated_at: Date.now() - 120_000,
      project_id: "proj-1",
      is_running: overrides.status !== "waiting" && overrides.status !== "idle",
      awaiting_assistant: overrides.status === "waiting",
    } as ProjectFleetSessionMember["session"],
  };
}

describe("ProjectActivityPanel", () => {
  it("uses shared panel, row, controls and event tones for the activity stream", async () => {
    const kinds = ["sent_to_review", "passed", "held", "blocked", "note"];
    const fetcher = async (): Promise<ProjectActivityListResult> => ({
      items: kinds.map(kind => makeEntry({ id: kind, kind, summary: kind })),
      actors: ["scribe"], kinds, has_more: true, next_cursor: "older",
    });
    render(<ProjectActivityPanel projectId="proj-1" members={[makeSessionMember()]}
      actions={[]} onOpenSession={vi.fn()} fetcher={fetcher} />);
    const review = await screen.findByTitle("Sent to review");
    expect(review.closest(".lens-panel-surface")).toBeTruthy();
    expect(review.closest("button")?.dataset.density).toBe("compact");
    expect(review.classList.contains("lens-status-badge")).toBe(true);
    for (const [label, tone] of [["Sent to review", "accent"], ["Passed", "good"], ["Held", "warning"], ["Blocked", "danger"], ["Note", "neutral"]]) {
      expect(screen.getByTitle(label).dataset.activityTone).toBe(tone);
    }
    expect(screen.getByRole("heading", { name: "Working now" }).closest(".lens-section-header-count")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Filter by agent" }).classList.contains("lens-select")).toBe(true);
    expect(screen.getByRole("button", { name: "Load older" }).classList.contains("lens-button")).toBe(true);
  });

  it("keeps an unlinked actor separate from the activity ticket", async () => {
    const fetcher = async (): Promise<ProjectActivityListResult> => ({
      items: [makeEntry()], actors: [], kinds: [], has_more: false, next_cursor: null,
    });
    render(<ProjectActivityPanel projectId="proj-1" members={[]} actions={[]} onOpenSession={vi.fn()} fetcher={fetcher} />);
    const actor = await screen.findByTitle("scribe");
    expect(actor.closest("button")).toBeNull();
    fireEvent.click(actor);
    expect(mockOpenTaskTab).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Started implementing the activity feed"));
    expect(mockOpenTaskTab).toHaveBeenCalledWith("T-42");
  });

  it("uses shared panel, row, controls and event tones for the activity stream", async () => {
    const kinds = ["sent_to_review", "passed", "held", "blocked", "note"];
    const fetcher = async (): Promise<ProjectActivityListResult> => ({
      items: kinds.map(kind => makeEntry({ id: kind, kind, summary: kind })),
      actors: ["scribe"], kinds, has_more: true, next_cursor: "older",
    });
    render(<ProjectActivityPanel projectId="proj-1" members={[makeSessionMember()]}
      actions={[]} onOpenSession={vi.fn()} fetcher={fetcher} />);
    const review = await screen.findByTitle("Sent to review");
    expect(review.closest(".lens-panel-surface")).toBeTruthy();
    expect(review.closest("button")?.dataset.density).toBe("compact");
    expect(review.classList.contains("lens-status-badge")).toBe(true);
    for (const [label, tone] of [["Sent to review", "accent"], ["Passed", "good"], ["Held", "warning"], ["Blocked", "danger"], ["Note", "neutral"]]) {
      expect(screen.getByTitle(label).dataset.activityTone).toBe(tone);
    }
    expect(screen.getByRole("heading", { name: "Working now" }).closest(".lens-section-header-count")).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Filter by agent" }).classList.contains("lens-select")).toBe(true);
    expect(screen.getByRole("button", { name: "Load older" }).classList.contains("lens-button")).toBe(true);
  });

  afterEach(() => {
    cleanup();
    buildFeatures.egregoreChatEnabled = true;
  });

  beforeEach(() => {
    mockOpenTaskTab.mockReset();
  });

  it.each([true, false])("opens Nexus-linked agents and tickets with native chat enabled: %s", async enabled => {
    buildFeatures.egregoreChatEnabled = enabled;
    const onOpenSession = vi.fn();
    const onOpenLinkMember = vi.fn();
    const fetcher = vi.fn(async (): Promise<ProjectActivityListResult> => ({
      items: [makeEntry()],
      has_more: false,
      next_cursor: null,
      actors: ["scribe"],
      kinds: ["started"],
    }));

    const members = [
      makeLinkMember({ id: "l1", linkId: "lnk-1", label: "scribe", state: "online", activity: "working" }),
      makeLinkMember({ id: "l2", linkId: "lnk-2", label: "triage", state: "online", activity: "waiting" }),
      makeLinkMember({ id: "l3", linkId: "lnk-3", label: "idle-link", state: "online", activity: "idle" }),
      makeLinkMember({ id: "l4", linkId: "lnk-4", label: "offline-link", state: "offline", activity: "working" }),
      makeSessionMember({ id: "s1", agentLabel: "peer", status: "running" }),
      makeSessionMember({ id: "s2", agentLabel: "idle-sess", status: "idle" }),
    ];

    const actions = [
      makeAction({ id: "item-1", ref: "T-306", title: "Activity feed", status: "in_progress", assignee: { id: "scribe", type: "profile" } }),
      makeAction({ id: "item-2", ref: "T-299", title: "Review schema", status: "blocked", assignee: { id: "triage", type: "profile" } }),
    ];

    render(
      <ProjectActivityPanel
        projectId="proj-1"
        members={members}
        actions={actions}
        onOpenSession={onOpenSession}
        onOpenLinkMember={onOpenLinkMember}
        fetcher={fetcher}
      />,
    );

    const workingList = await screen.findByRole("list", { name: "Agents working now" });
    expect(within(workingList).getByText("scribe")).toBeTruthy();
    expect(within(workingList).getByText("triage")).toBeTruthy();
    expect(Boolean(within(workingList).queryByText("peer"))).toBe(enabled);
    expect(within(workingList).queryByText("idle-link")).toBeNull();
    expect(within(workingList).queryByText("offline-link")).toBeNull();
    expect(within(workingList).queryByText("idle-sess")).toBeNull();

    // State labels
    expect(within(workingList).getAllByText("working")).toHaveLength(enabled ? 2 : 1);
    expect(within(workingList).getByText("waiting on the operator").dataset.activityTone).toBe("warning");

    // Ticket chip for guest opens T-42 in right rail without triggering link open
    const ticketBtn = within(workingList).getByRole("button", { name: /Open T-306/i });
    fireEvent.click(ticketBtn);
    expect(mockOpenTaskTab).toHaveBeenCalledWith("T-306");
    expect(onOpenLinkMember).not.toHaveBeenCalled();

    // Clicking the linked agent row opens the linked agent
    const authorRow = within(workingList).getByRole("button", { name: /^scribe,/ });
    fireEvent.click(authorRow);
    expect(onOpenLinkMember).toHaveBeenCalledWith(expect.objectContaining({ linkId: "lnk-1" }));
  });

  it("never hides the recent stream when zero agents are working", async () => {
    const fetcher = vi.fn(async (): Promise<ProjectActivityListResult> => ({
      items: [makeEntry({ summary: "Shipped the parser" })],
      has_more: false,
      next_cursor: null,
      actors: ["scribe"],
      kinds: ["started"],
    }));

    render(
      <ProjectActivityPanel
        projectId="proj-1"
        members={[makeLinkMember({ label: "idle-agent", state: "online", activity: "idle" })]}
        actions={[]}
        onOpenSession={vi.fn()}
        fetcher={fetcher}
      />,
    );

    expect(await screen.findByText("Shipped the parser")).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Agents working now" })).toBeNull();
  });

  it("groups entries by Today, Yesterday, and older date, renders row anatomy and auto styling", async () => {
    const now = new Date(2026, 10, 25, 15, 0, 0).getTime(); // Nov 25, 2026 15:00 local
    const todayTs = new Date(2026, 10, 25, 14, 30, 0).getTime();
    const yesterdayTs = new Date(2026, 10, 24, 18, 15, 0).getTime();
    const olderTs = new Date(2026, 10, 20, 9, 0, 0).getTime();

    const fetcher = vi.fn(async (): Promise<ProjectActivityListResult> => ({
      items: [
        makeEntry({ id: "upd:1", kind: "shipped", summary: "Merged activity feed", created_at: todayTs, actor: "scribe", target_ref: "T-306", ticket_ref: "T-306" }),
        makeEntry({ id: "upd:2", kind: "status_change", auto: true, summary: "Moved to in_review", created_at: yesterdayTs, actor: "peer", target_ref: "T-306", ticket_ref: "T-306" }),
        makeEntry({ id: "dec:1", kind: "decision_asked", summary: "Asked: Ship now?", created_at: olderTs, actor: "triage", target_kind: "decision", target_id: "d1", target_ref: "D-7", ticket_id: null, ticket_ref: null }),
      ],
      has_more: false,
      next_cursor: null,
      actors: ["peer", "scribe", "triage"],
      kinds: ["decision_asked", "shipped", "status_change"],
    }));

    render(
      <ProjectActivityPanel
        projectId="proj-1"
        members={[]}
        actions={[]}
        onOpenSession={vi.fn()}
        fetcher={fetcher}
        nowMs={now}
      />,
    );

    expect(await screen.findByText("Today")).toBeTruthy();
    expect(screen.getByText("Yesterday")).toBeTruthy();
    expect(screen.getByText(/Nov 20/)).toBeTruthy();

    // Auto row is marked lighter
    const autoRow = screen.getByText("Moved to in_review").closest("li");
    expect(autoRow?.getAttribute("data-activity-auto")).toBe("true");

    // Chips rendered
    expect(screen.getAllByText("T-306").length).toBe(2);
    expect(screen.getByText("D-7")).toBeTruthy();

    // Exact timestamp on hover title
    const ageEl = screen.getByText("Merged activity feed").closest("button")?.querySelector(".lens-act-age");
    expect(ageEl?.getAttribute("title")).toMatch(/2026/);
  });

  it("supports Load older pagination and server-side actor/kind filters", async () => {
    const calls: ProjectActivityListInput[] = [];
    const fetcher = vi.fn(async (input: ProjectActivityListInput): Promise<ProjectActivityListResult> => {
      calls.push(input);
      if (input.before_cursor === "cur-page-2") {
        return {
          items: [makeEntry({ id: "upd:older", summary: "Older row from page 2", actor: "peer" })],
          has_more: false,
          next_cursor: null,
          actors: ["peer", "scribe"],
          kinds: ["started", "shipped"],
        };
      }
      if (input.actor === "peer") {
        return {
          items: [makeEntry({ id: "upd:peer", summary: "Peer only row", actor: "peer" })],
          has_more: false,
          next_cursor: null,
          actors: ["peer", "scribe"],
          kinds: ["started", "shipped"],
        };
      }
      if (input.kind === "shipped") {
        return {
          items: [makeEntry({ id: "upd:ship", kind: "shipped", summary: "Shipped only row", actor: "scribe" })],
          has_more: false,
          next_cursor: null,
          actors: ["peer", "scribe"],
          kinds: ["started", "shipped"],
        };
      }
      return {
        items: [makeEntry({ id: "upd:p1", summary: "Newest row page 1", actor: "scribe" })],
        has_more: true,
        next_cursor: "cur-page-2",
        actors: ["peer", "scribe"],
        kinds: ["started", "shipped"],
      };
    });

    render(
      <ProjectActivityPanel
        projectId="proj-1"
        members={[]}
        actions={[]}
        onOpenSession={vi.fn()}
        fetcher={fetcher}
      />,
    );

    expect(await screen.findByText("Newest row page 1")).toBeTruthy();

    // Load older appends page 2
    fireEvent.click(screen.getByRole("button", { name: /Load older/i }));
    expect(await screen.findByText("Older row from page 2")).toBeTruthy();
    expect(screen.getByText("Newest row page 1")).toBeTruthy();

    // Filter by actor
    fireEvent.change(screen.getByLabelText("Filter by agent"), { target: { value: "peer" } });
    expect(await screen.findByText("Peer only row")).toBeTruthy();

    // Clear actor, filter by kind
    fireEvent.change(screen.getByLabelText("Filter by agent"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Filter by kind"), { target: { value: "shipped" } });
    expect(await screen.findByText("Shipped only row")).toBeTruthy();
    expect(calls.some((c) => c.actor === "peer")).toBe(true);
    expect(calls.some((c) => c.kind === "shipped")).toBe(true);
  });

  it("navigates on click: ticket -> openTaskTab, decision -> onOpenDecision, thread -> onOpenThread", async () => {
    const onOpenDecision = vi.fn();
    const onOpenThread = vi.fn();
    const fetcher = vi.fn(async (): Promise<ProjectActivityListResult> => ({
      items: [
        makeEntry({ id: "upd:1", summary: "Ticket row", target_kind: "ticket", target_id: "i1", target_ref: "T-42", ticket_id: "i1", ticket_ref: "T-42" }),
        makeEntry({ id: "dec:1", kind: "decision_asked", summary: "Decision row", target_kind: "decision", target_id: "d1", target_ref: "D-7", ticket_id: null, ticket_ref: null }),
        makeEntry({ id: "th:1", kind: "discussion_opened", summary: "Thread row", target_kind: "thread", target_id: "th-9", target_ref: "TH-9", ticket_id: null, ticket_ref: null }),
      ],
      has_more: false,
      next_cursor: null,
      actors: ["scribe"],
      kinds: ["started", "decision_asked", "discussion_opened"],
    }));

    render(
      <ProjectActivityPanel
        projectId="proj-1"
        members={[]}
        actions={[]}
        onOpenSession={vi.fn()}
        onOpenDecision={onOpenDecision}
        onOpenThread={onOpenThread}
        fetcher={fetcher}
      />,
    );

    fireEvent.click(await screen.findByText("Ticket row"));
    expect(mockOpenTaskTab).toHaveBeenCalledWith("T-42");

    fireEvent.click(screen.getByText("Decision row"));
    expect(onOpenDecision).toHaveBeenCalledWith("D-7");

    fireEvent.click(screen.getByText("Thread row"));
    expect(onOpenThread).toHaveBeenCalledWith("th-9");
  });

  it("shows empty state and refreshes quietly on action_items_changed and comment_threads_changed", async () => {
    let callCount = 0;
    const fetcher = vi.fn(async (): Promise<ProjectActivityListResult> => {
      callCount += 1;
      if (callCount === 1) {
        return { items: [], has_more: false, next_cursor: null, actors: [], kinds: [] };
      }
      return {
        items: [makeEntry({ id: `upd:${callCount}`, summary: `Live item ${callCount}` })],
        has_more: false,
        next_cursor: null,
        actors: ["scribe"],
        kinds: ["started"],
      };
    });

    render(
      <ProjectActivityPanel
        projectId="proj-1"
        members={[]}
        actions={[]}
        onOpenSession={vi.fn()}
        fetcher={fetcher}
      />,
    );

    expect(await screen.findByText("No activity yet")).toBeTruthy();

    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_ACTION_ITEMS_REFRESH_EVENT));
    });
    expect(await screen.findByText("Live item 2")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent(LENS_COMMENT_THREADS_REFRESH_EVENT));
    });
    await waitFor(() => expect(screen.getByText("Live item 3")).toBeTruthy());
  });
});

it("keeps Widget layout activity to six rows until expanded in place", async () => {
  const fetcher = async (): Promise<ProjectActivityListResult> => ({
    items: Array.from({ length: 8 }, (_, i) => makeEntry({ id: String(i), summary: `Widget change ${i}` })),
    actors: [], kinds: [], has_more: false, next_cursor: null,
  });
  render(<ProjectActivityPanel projectId="proj-1" collapsedRows={6} members={[]} actions={[]}
    onOpenSession={vi.fn()} fetcher={fetcher} />);
  await screen.findByText("Widget change 0");
  expect(screen.queryByText("Widget change 6")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "See all activity" }));
  expect(screen.getByText("Widget change 7")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show less activity" }));
  expect(screen.queryByText("Widget change 6")).toBeNull();
});
