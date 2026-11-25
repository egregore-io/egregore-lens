// A task opened on each surface that opens one, mounted with the app's
// shipped stylesheets for the Chromium layout check (tests/browser/task-open.mjs):
// `?surface=widget` is the Overview's Action Board panel in its widget frame,
// `?surface=tab` the project page's Action Board tab; `?view=list|board`.
// Over the test backend (tickets, columns, comment threads), as wide as the page.
// The story (T-209) has a long title, a description with authored line
// breaks, acceptance criteria, a type label, an owner, twelve subtasks and one
// comment thread. T-230 has nothing but a title.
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
import { ActionBoardProjectView } from "@/ui/extensions/action-board/ActionBoardSurface";
import { projectTabBoardScope } from "@/ui/extensions/action-board/actionBoardStore";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";

const PROJECT = "p1";
const PANEL_VIEW_KEY = "lens:extension:action-board:overview-panel:view:v1";
const query = new URLSearchParams(window.location.search);
const surface = query.get("surface") === "tab" ? "tab" : "widget";
const view = query.get("view") === "board" ? "kanban" : "list";

const TITLE = "Hooks redesign: write events down first; observers read from the record, and nothing an observer does can hold up a send";
const DESCRIPTION = [
  "Approved by Earl 2026-11-25. Hard rule: Nexus is a broker, not a store. Events are written down as part of the send; observers read afterwards. Agent output is held by the daemon in a rolling 4 GB window; PACT (our recorder) keeps history; the Gateway remains the store for messages; daemon and Gateway keep separate databases.",
  "Design: specs/2026-11-25-hooks-producer-consumer-design.md in the private documents.",
  "C2 is T-208 (disk space notice), filed in the Lens project; the board does not allow a subtask in another project. C5 (T-212) depends on it.",
  "Trace: /home/user/.local/state/nexus/recordings/2026-11-25/hooks-producer-consumer/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jsonl",
].join("\n");
// An owner name longer than a narrow card is wide.
const LONG_OWNER = "release-coordination-agent-for-the-nexus-daemon-and-gateway-night-shift";
const CRITERIA = [
  "- [x] Every send writes its event before any observer runs",
  "- [ ] An observer that stalls for a minute delays no send",
  "- [ ] The rolling window never passes 4 GB on disk",
].join("\n");
const SUBTASKS = [
  ["C1 Event record format and writer", "done"], ["C2 Disk space notice", "done"], ["C3 Observer cursor and replay", "in_progress"],
  ["C4 Rolling 4 GB window with eviction", "in_progress"], ["C5 Recorder reads from the record", "blocked"],
  ["C6 Gateway keeps its own database", "todo"], ["C7 Hook scripts as observers", "todo"], ["C8 Back-pressure never reaches the sender", "todo"],
  ["C9 Crash between write and observe is replayed once", "todo"], ["C10 Migration of the present hooks file", "backlog"],
  ["C11 Operator notes for the nightly", "backlog"], ["C12 Remove the old forwarder path once the new one has run for a week without a stall", "cancelled"],
] as const;

const now = Date.now();
let count = 0;
const ticket = (ref: number, title: string, status: string, patch: Partial<ActionItem> = {}): ActionItem => ({
  ...EMPTY_DRAFT,
  id: `t${ref}`,
  ref: `T-${ref}`,
  title,
  status,
  project: "Nexus",
  egregoreProjectId: PROJECT,
  createdAt: now - 86_400_000,
  updatedAt: now - 3_600_000 - (count++) * 60_000,
  ...patch,
} as unknown as ActionItem);

const items = [
  ticket(220, "Gateway: bring database access back behind one storage layer so the store can be swapped", "backlog"),
  ticket(109, "First real message path with hooks", "backlog", { assignee: { type: "profile", id: "trisha" } }),
  ticket(209, TITLE, "todo", {
    description: DESCRIPTION, acceptance_criteria: CRITERIA, labels: ["type:feature", "nexus"],
    priority: "high", assignee: { type: "profile", id: LONG_OWNER },
  }),
  ticket(230, "Loops: schedule reminders", "todo"),
  ticket(203, "Daemon uses most of a processor re-reading a long Claude transcript", "in_progress", {
    description: "Found 2026-11-25 (neon, peeta). The Claude forwarder re-reads, re-parses and re-hashes the whole transcript and hooks file every 250 ms.",
    labels: ["type:bug"], assignee: { type: "profile", id: "peeta" },
  }),
  ticket(400, "Cursor file format", "todo", { parent_id: "t302", labels: ["type:chore"] }),
  ticket(401, "Replay after a crash mid-write", "todo", { parent_id: "t400" }),
  ...SUBTASKS.map(([title, status], index) => ticket(300 + index, title, status, {
    parent_id: "t209", assignee: index % 3 === 0 ? { type: "profile", id: "peeta" } : { type: "user", id: "" },
  })),
];

const backend = createFakeActionItemsBackend();
backend.install();
for (const item of items) backend.table.set(item.id, item);
const comments = domainCommentsRuntime();
installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments }));
window.localStorage.setItem(PANEL_VIEW_KEY, view === "kanban" ? "kanban" : "list");
if (view === "kanban") projectTabBoardScope(PROJECT).writeParams({ view: "kanban" });

async function seedThread() {
  if (query.get("thread") === "0") return;
  const thread = await comments.openThread({ kind: "task", v: 1, taskId: "t209" } as never);
  await comments.append(thread.id, { kind: "note", body: "Is 4 GB per agent or for the whole daemon? It changes the eviction order." } as never);
}

function Page() {
  if (surface === "tab") {
    return (
      <main className="lens-projects-dashboard" style={{ padding: 16 }}>
        <ActionBoardProjectView projectId={PROJECT} projectName="Nexus" />
      </main>
    );
  }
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

void seedThread().catch((error) => console.error("seed thread", error)).finally(() => {
  createRoot(document.getElementById("root")!).render(<Page />);
});
