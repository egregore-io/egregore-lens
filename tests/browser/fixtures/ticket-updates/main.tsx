import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/extensions/action-board/action-board.css";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import "@/ui/extensions/action-board/ActionBoardUpdates.css";
import { createRoot } from "react-dom/client";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend,
  domainActionItemsRuntime,
  domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import { ActionCardFace, ActionItemMeta } from "@/ui/extensions/action-board/ActionBoardCard";
import { ActionDetail } from "@/ui/extensions/action-board/ActionBoardDetail";
import { StatusRing } from "@/ui/extensions/action-board/ActionBoardShared";

const now = Date.now();

const openTicket: ActionItem = {
  ...EMPTY_DRAFT,
  id: "t156",
  ref: "T-156",
  title: "Slow and stuck sends",
  description:
    "A message sent to an agent takes half a second to go in when idle. When busy, Lens shows Dispatching for up to thirty seconds.",
  status: "in_review",
  priority: "urgent",
  labels: ["type:bug"],
  assignee: { type: "profile", id: "proctor" },
  project: "Nexus",
  egregoreProjectId: "p1",
  createdAt: now - 86_400_000,
  updatedAt: now - 120_000,
} as ActionItem;

const subtasks: ActionItem[] = [
  {
    ...EMPTY_DRAFT,
    id: "t157",
    ref: "T-157",
    title: "Add wake timer diagnostics",
    status: "done",
    parent_id: "t156",
    egregoreProjectId: "p1",
    createdAt: now - 50_000_000,
    updatedAt: now - 3_600_000,
  } as ActionItem,
  {
    ...EMPTY_DRAFT,
    id: "t158",
    ref: "T-158",
    title: "Defer retry on busy prompt",
    status: "in_progress",
    parent_id: "t156",
    egregoreProjectId: "p1",
    createdAt: now - 40_000_000,
    updatedAt: now - 1_800_000,
  } as ActionItem,
];

const closedRowTicket: ActionItem = {
  ...EMPTY_DRAFT,
  id: "t242",
  ref: "T-242",
  title: "Clear saved draft cleanly before bus delivery",
  status: "done",
  priority: "high",
  labels: ["type:bug"],
  assignee: { type: "profile", id: "moderator" },
  egregoreProjectId: "p1",
  createdAt: now - 86_400_000,
  updatedAt: now - 180_000,
  latestUpdate: {
    id: "u-closed-1",
    kind: "shipped",
    body: "Merged clean on main",
    author: "moderator",
    auto: false,
    createdAt: now - 180_000,
  },
  updateCount: 1,
} as ActionItem;

const boardCardTicket: ActionItem = {
  ...EMPTY_DRAFT,
  id: "t245",
  ref: "T-245",
  title: "Ensure bus messages land in active pane",
  description: "Messages should never type into a subagent transcript.",
  status: "in_review",
  priority: "medium",
  labels: ["type:feature"],
  assignee: { type: "profile", id: "proctor" },
  egregoreProjectId: "p1",
  createdAt: now - 86_400_000,
  updatedAt: now - 300_000,
  latestUpdate: {
    id: "u-card-1",
    kind: "held",
    body: "Two regressions found in review",
    author: "proctor",
    auto: false,
    createdAt: now - 300_000,
  },
  updateCount: 2,
} as ActionItem;

const backend = createFakeActionItemsBackend();
backend.install();
for (const item of [openTicket, ...subtasks, closedRowTicket, boardCardTicket]) {
  backend.table.set(item.id, item as never);
}

const actionItems = domainActionItemsRuntime();
const comments = domainCommentsRuntime();
installLensRuntime(createTestRuntime({ actionItems, comments }));

async function seedUpdates() {
  // Oldest first so newest ends up first
  await actionItems.addUpdate({
    item_id: "t156",
    kind: "note",
    body: "Initial trace captured on live daemon",
    author: "translator",
    source: "cli",
  });
  await actionItems.addUpdate({
    item_id: "t156",
    kind: "passed",
    body: "Round 1 unit suite green",
    author: "proctor",
    source: "cli",
  });
  await actionItems.addUpdate({
    item_id: "t156",
    kind: "held",
    body: "Two wake-delay regressions",
    findings: [
      "Wake timer resets on window focus",
      "Retry queue drops third pending message",
    ],
    author: "proctor",
    source: "cli",
  });
  // Trigger real auto status_change entry via updateActionItem
  backend.table.set("t156", { ...openTicket, status: "in_progress" } as never);
  await actionItems.update("t156", { status: "in_review" });
  await actionItems.addUpdate({
    item_id: "t156",
    kind: "sent_to_review",
    body: "Round 2 sent to proctor",
    author: "moderator",
    source: "cli",
  });
}

function Page() {
  return (
    <main
      className="lens-projects-dashboard lens-board-project-view"
      style={{ padding: 12, minWidth: 0, maxWidth: "100%", boxSizing: "border-box" }}
    >
      {/* 1. Closed list row */}
      <section data-testid="closed-row-wrap" style={{ marginBottom: 16 }}>
        <div className="lens-board-triage-row" data-testid="closed-row">
          <StatusRing status={closedRowTicket.status} scope={closedRowTicket.egregoreProjectId} />
          <span className="lens-board-ref-column">{closedRowTicket.ref}</span>
          <span className="lens-board-triage-title">{closedRowTicket.title}</span>
          <ActionItemMeta item={closedRowTicket} />
        </div>
      </section>

      {/* 2. Board card */}
      <section data-testid="board-card-wrap" style={{ marginBottom: 16, maxWidth: 320 }}>
        <article className="lens-board-kanban-card" data-testid="board-card">
          <ActionCardFace
            item={boardCardTicket}
            onMove={() => undefined}
            toggleProps={{}}
            dragProps={{}}
          />
        </article>
      </section>

      {/* 3. Open ticket */}
      <section className="lens-board-triage-item" data-open="true" data-testid="open-ticket-wrap">
        <ActionDetail
          placement="list-row"
          editing={false}
          pendingSave={false}
          changingStatus={false}
          stored={openTicket}
          draft={openTicket}
          dirty={false}
          selected={openTicket}
          subtasks={subtasks}
          renderSubtask={(sub) => <div>{sub.title}</div>}
          projects={[]}
          projectNameById={new Map()}
          onEdit={() => undefined}
          onCancel={() => undefined}
          onStatusChange={() => undefined}
          onChange={() => undefined}
          onClose={() => undefined}
          onDelete={() => undefined}
          onSave={() => undefined}
        />
      </section>
    </main>
  );
}

void seedUpdates().finally(() => {
  createRoot(document.getElementById("root")!).render(<Page />);
});
