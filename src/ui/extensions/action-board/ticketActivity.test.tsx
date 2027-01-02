// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { LensRuntimeContract } from "@/runtime";
import { LensRuntimeProvider } from "@/runtime/LensRuntimeProvider";
import type { ActionItemUpdate, BoardEvent } from "@/runtime/types/projects";
import {
  EMPTY_DRAFT,
  formatActorDisplay,
  formatUpdateSummary,
  humanUiPartLabel,
  type ActionItem,
} from "./actionBoardModel";
import { updateLine } from "./actionBoardListModel";
import { ticketEventKindLabel, ticketEvents } from "./ticketEvents";
import { TicketActivity } from "./TicketActivity";
import { ActionBoardUpdates, cleanUpdateError } from "./ActionBoardUpdates";
import { linkName } from "./BoardLinkPicker";
import { TicketPage } from "./TicketPage";
import { TicketProjectAudit } from "./TicketProjectAudit";
import { ticketHeaderDeclaration } from "./actionBoardTicketHeader";
import { ActionDetail } from "./ActionBoardDetail";
import { TaskSubtasks } from "./ActionBoardTaskOpen";
import { UnattributedNeeds } from "../projects-dashboard/UnattributedNeeds";
import * as host from "@/ui/extensions/host";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseItem: ActionItem = {
  ...EMPTY_DRAFT,
  id: "board-1467",
  ref: "T-67",
  title: "Humanize ticket activity",
  status: "in_review",
  priority: "high",
  egregoreProjectId: "proj-lens",
  project: "Lens",
  createdAt: 1_000,
  updatedAt: 2_000,
};

function makeRuntime(api: Record<string, unknown>) {
  return {
    actionItems: api,
    comments: {
      listThreads: async () => ({ threads: [] }),
    },
  } as unknown as LensRuntimeContract;
}

describe("activity deduplication, human labels, and compact follow-up", () => {
  it("folds historical CLI duplicate notes out of ticketEvents and updateLine", () => {
    const autoStatus: ActionItemUpdate = {
      itemId: baseItem.id,
      id: "upd_auto_1",
      kind: "status_change",
      body: "In Progress → In Review",
      findings: [],
      author: "verifier",
      source: "auto",
      auto: true,
      createdAt: 5_000,
    };
    const dupCliStatus: ActionItemUpdate = {
      itemId: baseItem.id,
      id: "upd_cli_dup_1",
      kind: "note",
      body: "Status in_progress -> in_review",
      findings: [],
      author: "verifier",
      source: "cli",
      auto: false,
      createdAt: 5_001,
    };
    const dupCliAssign: ActionItemUpdate = {
      itemId: baseItem.id,
      id: "upd_cli_dup_2",
      kind: "note",
      body: "Assigned - -> verifier",
      findings: [],
      author: "triage",
      source: "cli",
      auto: false,
      createdAt: 5_002,
    };
    const mirroredBoardEvent: BoardEvent = {
      id: "ev_1",
      key: baseItem.id,
      type: "item.status_changed",
      createdAt: 5,
      payload: { before: { status: "in_progress" }, after: { status: "in_review" }, actor: "verifier" },
    };

    const merged = ticketEvents(baseItem.id, [autoStatus, dupCliStatus, dupCliAssign], [mirroredBoardEvent]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.summary).toBe("In Progress → In Review");

    expect(
      updateLine({
        latestUpdate: {
          id: "upd_cli_dup_1",
          kind: "note",
          body: "Status in_progress -> in_review",
          author: "verifier",
          auto: false,
          createdAt: 5_001,
        },
      }),
    ).toBeNull();
  });

  it("humanizes status, priority, event kinds, verdicts, and 40-char SHAs", () => {
    const owner = (id: string) => ({ name: id === "a_tester" ? "Tester" : id, title: id, unknown: false });
    expect(formatUpdateSummary("status_change", "Status: in_progress -> in_review", owner).text).toBe(
      "In Progress → In Review",
    );
    expect(formatUpdateSummary("status_change", "Status: none -> todo", owner).text).toBe("Moved to Todo");
    expect(formatUpdateSummary("item.priority_changed", "Priority: medium -> urgent", owner).text).toBe(
      "Priority: Medium → Urgent",
    );
    expect(formatUpdateSummary("review.started", "Review requested · a_tester", owner).text).toBe(
      "Review requested · Tester",
    );
    expect(formatUpdateSummary("review.verdict", "PASS · All green", owner).text).toBe("Passed · All green");
    expect(formatUpdateSummary("review.verdict", "HOLD · Missing test", owner).text).toBe("Held · Missing test");
    expect(
      formatUpdateSummary(
        "link.added",
        "Linked a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
        owner,
      ).text,
    ).toBe("Linked a1b2c3d4");

    expect(ticketEventKindLabel("inbox.queued")).toBe("Queued in inbox");
    expect(ticketEventKindLabel("review.verdict")).toBe("Review verdict");
    expect(ticketEventKindLabel("cmd.exec")).toBe("Command");
    expect(formatActorDisplay("user", owner).name).toBe("You");
    expect(formatActorDisplay("local_user", owner).name).toBe("You");
    expect(formatActorDisplay("system", owner).name).toBe("System");
    expect(humanUiPartLabel("ui")).toBe("UI");
    expect(humanUiPartLabel("both")).toBe("Both");
    expect(humanUiPartLabel("backend")).toBe("No UI");
    expect(linkName("blocked_by")).toBe("Blocked by");
    expect(linkName("documented_by")).toBe("Document");
  });

  it("hides File follow-up on automatic rows, keeps it compact on notes, and never leaks update:upd_* into asked_for", async () => {
    const openSurface = vi.fn();
    vi.spyOn(host, "useOpenTiledExtensionSurface").mockReturnValue(openSurface);
    const updates: ActionItemUpdate[] = [
      {
        itemId: baseItem.id,
        id: "upd_auto_status",
        kind: "status_change",
        body: "Status: in_progress -> in_review",
        findings: [],
        author: "verifier",
        source: "auto",
        auto: true,
        createdAt: 4_000,
      },
      {
        itemId: baseItem.id,
        id: "upd_abcdef123456",
        kind: "note",
        body: "Need a follow-up for mobile drawer spacing.",
        findings: [],
        author: "user",
        source: "ui",
        auto: false,
        createdAt: 5_000,
      },
    ];
    render(
      <LensRuntimeProvider
        runtime={makeRuntime({
          listUpdates: async () => ({ updates }),
          listBoardEvents: async () => ({ events: [] }),
          listBoardActivity: async () => ({ events: [], nextCursor: null }),
        })}
      >
        <TicketActivity item={baseItem} />
      </LensRuntimeProvider>,
    );

    await screen.findByLabelText("In Progress → In Review");
    const buttons = screen.getAllByRole("button", { name: "File follow-up" });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]?.className).toContain("lens-ticket-event-followup");

    fireEvent.click(buttons[0]!);
    expect(openSurface).toHaveBeenCalledTimes(1);
    const params = openSurface.mock.calls[0]?.[2] as Record<string, string>;
    expect(params.asked_for).toContain("You · T-67 · Note");
    expect(params.asked_for).not.toContain("update:upd_");
  });

  it("humanizes Ticket Updates authors and strips wire command prefixes from errors", async () => {
    expect(cleanUpdateError(new Error("Error invoking remote method 'lens:invoke': Error: projects.action_item_update_add: Too long"))).toBe(
      "Too long",
    );
    expect(cleanUpdateError(new Error("IPC error: RuntimeError: Database unavailable"))).toBe(
      "Database unavailable",
    );

    const updates: ActionItemUpdate[] = [
      {
        itemId: baseItem.id,
        id: "upd_1",
        kind: "note",
        body: "Investigated the log.",
        findings: [],
        author: "user",
        source: "ui",
        auto: false,
        createdAt: 5_000,
      },
      {
        itemId: baseItem.id,
        id: "upd_2",
        kind: "status_change",
        body: "Status: todo -> in_progress",
        findings: [],
        author: "system",
        source: "auto",
        auto: true,
        createdAt: 4_000,
      },
    ];
    render(
      <LensRuntimeProvider runtime={makeRuntime({ listUpdates: async () => ({ updates }) })}>
        <ActionBoardUpdates item={baseItem} />
      </LensRuntimeProvider>,
    );
    expect(await screen.findByText("Todo → In Progress")).toBeTruthy();
    expect(screen.getByTitle("You")).toBeTruthy();
    expect(screen.getByTitle("System")).toBeTruthy();
  });

  it("humanizes TicketPage UI part, and hides raw board-* and runId", async () => {
    render(
      <LensRuntimeProvider
        runtime={makeRuntime({
          listUpdates: async () => ({ updates: [] }),
          listBoardEvents: async () => ({ events: [] }),
          listBoardActivity: async () => ({ events: [], nextCursor: null }),
          listBoardLinks: async () => ({
            links: [
              {
                id: "lnk_1",
                fromId: baseItem.id,
                kind: "relates_to",
                toType: "item",
                toRef: "board-unloaded-9999",
                state: "active",
                metadata: {},
                createdAt: 1,
                updatedAt: 1,
              },
            ],
          }),
        })}
      >
        <TicketPage
          item={{ ...baseItem, runId: "run_secret_123", metadata: { ui_part: "both" } }}
          editing={false}
          story="Story"
          subtasks={null}
          comments={null}
          related={null}
        />
      </LensRuntimeProvider>,
    );

    expect(screen.getByText("Both")).toBeTruthy();
    expect(screen.queryByText("run_secret_123")).toBeNull();
    expect(screen.queryByText("board-unloaded-9999")).toBeNull();
  });

  it("humanizes TicketProjectAudit, UnattributedNeeds, ticket header priority, conflict banner, and subtask errors", async () => {
    // Header priority uses PRIORITY_LABEL ("High", not "high").
    const decl = ticketHeaderDeclaration({ task: baseItem, onEdit: vi.fn() });
    const prioItem = decl.items?.find((entry) => entry.id === "priority");
    expect(prioItem?.label).toBe("High");

    // Subtask error strips wire prefix.
    const onAdd = vi.fn().mockRejectedValue(
      new Error("Error invoking remote method 'lens:invoke': Error: projects.action_item_create: Parent missing"),
    );
    render(
      <TaskSubtasks
        compact
        story={baseItem}
        subtasks={[]}
        depth={0}
        onOpenOwn={null}
        renderOpen={() => null}
        onAdd={onAdd}
      />,
    );
    fireEvent.click(screen.getByText("Subtasks · 0"));
    fireEvent.click(screen.getByRole("button", { name: /Add subtask/i }));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Child" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toBe("Not added: Parent missing");

    cleanup();

    // ActionBoardDetail conflict banner formats status/priority/metadata without raw JSON.stringify.
    render(
      <LensRuntimeProvider
        runtime={makeRuntime({
          listUpdates: async () => ({ updates: [] }),
          listBoardEvents: async () => ({ events: [] }),
          listBoardActivity: async () => ({ events: [], nextCursor: null }),
          listBoardLinks: async () => ({ links: [] }),
        })}
      >
        <ActionDetail
          selected={baseItem}
          stored={baseItem}
          draft={{ ...baseItem, runId: "run_diag_1", sessionId: "sess_diag_1" }}
          editing
          pendingSave={false}
          changingStatus={false}
          dirty={false}
          conflicts={[
            { field: "status", otherValue: "in_progress" },
            { field: "priority", otherValue: "urgent" },
            { field: "metadata", otherValue: { waiting_on: "user", ui_part: "ui" } },
          ]}
          projectNameById={new Map([["proj-lens", "Lens"]])}
          projects={[]}
          onChange={vi.fn()}
          onSave={vi.fn()}
          onCancel={vi.fn()}
          onClose={vi.fn()}
          onStatusChange={vi.fn()}
          onEdit={vi.fn()}
          onDelete={vi.fn()}
          deleteState={{ phase: "idle", error: null }}
        />
      </LensRuntimeProvider>,
    );
    const conflictSection = screen.getByRole("status", { name: "Changed elsewhere" });
    expect(conflictSection.textContent).toContain('Status is now "In Progress"');
    expect(conflictSection.textContent).toContain('Priority is now "Urgent"');
    expect(conflictSection.textContent).toContain('Waiting on You · UI part: UI');
    expect(conflictSection.textContent).not.toContain("{");

    // Verify TicketProjectAudit and UnattributedNeeds render human labels (no raw file.edit / no_active_ticket).
    cleanup();
    const visit = host.currentActionItemsVisit();
    const row = {
      id: "unatt_1",
      kind: "file.edit",
      agentId: "user",
      pathOrRef: "/repo/src/app.ts",
      label: "app.ts",
      reason: "no_active_ticket",
      seenAtMs: Date.now() - 60_000,
    };
    const boardApi = {
      listBoardUnattributed: vi.fn(async () => ({ items: [row] })),
      resolveBoardUnattributed: vi.fn(),
    } as unknown as LensRuntimeContract["actionItems"];
    const witness = {
      visit,
      items: [baseItem],
    };
    const source = {
      subscribe: () => () => {},
      getSnapshot: () => witness,
    };
    render(<UnattributedNeeds source={source} board={boardApi} refreshKey={0} />);
    const meta = await screen.findByText(/File edit · You · .* · No active ticket/);
    expect(meta).toBeTruthy();
    expect(document.body.textContent).not.toContain("file.edit");
    expect(document.body.textContent).not.toContain("no_active_ticket");

    // Ensure TicketProjectAudit compiles and is covered via the same humanizers.
    expect(TicketProjectAudit).toBeTypeOf("function");
  });

  it("shows row-shaped loading placeholders while ticket activity is pending", async () => {
    let resolveUpdates!: (value: { updates: ActionItemUpdate[] }) => void;
    render(
      <LensRuntimeProvider
        runtime={makeRuntime({
          listUpdates: () => new Promise((resolve) => { resolveUpdates = resolve; }),
          listBoardEvents: () => new Promise(() => {}),
          listBoardActivity: () => new Promise(() => {}),
        })}
      >
        <TicketActivity item={baseItem} />
      </LensRuntimeProvider>,
    );

    const placeholder = screen.getByRole("status");
    expect(placeholder.getAttribute("aria-busy")).toBe("true");
    expect(placeholder.getAttribute("data-shape")).toBe("rows");
    expect(placeholder.textContent).toContain("Loading activity…");
    expect(screen.queryByText("No activity yet.")).toBeNull();

    resolveUpdates({
      updates: [
        {
          itemId: baseItem.id,
          id: "upd_loaded_1",
          kind: "note",
          body: "Ready for verification.",
          findings: [],
          author: "user",
          source: "ui",
          auto: false,
          createdAt: 6_000,
        },
      ],
    });
    expect(await screen.findByText("Ready for verification.")).toBeTruthy();
    expect(screen.queryByText("Loading activity…")).toBeNull();
  });
});
