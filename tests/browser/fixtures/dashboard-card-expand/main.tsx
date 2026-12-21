// The Overview's Action Board panel (the project dashboard's widget), mounted
// alone with the app's shipped stylesheets, for the Chromium layout check
// (tests/browser/dashboard-card-expand.mjs): the real
// ActionBoardProjectIntegrationView in the Overview's widget frame, over the
// test backend (tickets, columns, comment threads), as wide as the page.
// Five tickets sit in "In Review" (so the group has "+2 more"), the first
// with a long title and description; one more sits in "Todo".
// `?view=list` stores the panel's List view before it mounts.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/extensions/action-board/action-board.css";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import { createRoot } from "react-dom/client";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { ActionBoardProjectIntegrationView } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";

const PROJECT = "p1";
const PANEL_VIEW_KEY = "lens:extension:action-board:overview-panel:view:v1";

const LONG_TITLE = "Permission requests answered by list position, not by what kind of answer each one is";
const LONG_DESCRIPTION = [
  "Reliability bug, confirmed at core/crates/nexus-agent/src/adapter/engine.rs:2701-2713 (nightly f668596)",
  "for all headless ACP harnesses: Nexus answered each permission request by its place in the list, not by",
  "what kind of answer it is. Interim fix (choose by kind, log every automatic answer) APPROVED by proctor",
  "through 4b2c2fc3; in nightly, not installed. Showing requests and agent questions to the operator still",
  "waits on Director. Owner: moderator.",
].join(" ");

const now = Date.now();
const ticket = (index: number, title: string, status: string, description = ""): ActionItem => ({
  ...EMPTY_DRAFT,
  id: `t${index}`,
  ref: `T-${128 + index}`,
  title,
  description,
  status,
  egregoreProjectId: PROJECT,
  assignee: { type: "user", id: "moderator" },
  createdAt: now - 86_400_000,
  updatedAt: now - 86_400_000 - index * 60_000,
} as unknown as ActionItem);

const items = [
  ticket(1, LONG_TITLE, "in_review", LONG_DESCRIPTION),
  ticket(2, "Record every automatic permission answer", "in_review", "One line per answer."),
  ticket(3, "Show agent questions to the operator", "in_review"),
  ticket(4, "Headless harness smoke for the interim fix", "in_review"),
  ticket(5, "Write the operator note for nightly", "in_review"),
  ticket(6, "Plan the follow-up", "todo", "Short."),
];

const backend = createFakeActionItemsBackend();
backend.install();
for (const item of items) backend.table.set(item.id, item);
installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments: domainCommentsRuntime() }));

if (new URLSearchParams(window.location.search).get("view") === "list") {
  window.localStorage.setItem(PANEL_VIEW_KEY, "list");
} else {
  window.localStorage.removeItem(PANEL_VIEW_KEY);
}

function Widget() {
  return (
    <main className="lens-projects-dashboard" style={{ padding: 16 }}>
      <section className="lens-project-integration-bento" data-slotted="true" data-status="ready">
        <header className="lens-projects-widget-head">
          <h2 className="lens-projects-widget-title">Action Board</h2>
        </header>
        <div className="lens-project-integration-body">
          <ActionBoardProjectIntegrationView
            items={items}
            mode="expanded"
            projectId={PROJECT}
            runtimeLinks={[]}
            selectedId={null}
            onSelect={() => undefined}
          />
        </div>
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Widget />);
