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
import { updateActionItem } from "@/runtime/implementations/tauriDomains";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import {
  createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime,
} from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { ActionBoardProjectIntegrationView } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { ActionBoardDetailSurface, ActionBoardProjectView } from "@/ui/extensions/action-board/ActionBoardSurface";
import { globalActionBoardSelection, projectTabBoardScope } from "@/ui/extensions/action-board/actionBoardStore";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import discussionVerification from "@/runtime/agui/__tests__/fixtures/discussion-verification-fixture.md?raw";

const PROJECT = "p1";
const PANEL_VIEW_KEY = "lens:extension:action-board:overview-panel:view:v1";
const query = new URLSearchParams(window.location.search);
// `?pane=1`: the page is one window-high scrolling pane, as the app's dashboard and right rail are.
const PANE = query.get("pane") === "1" ? { height: "100vh", boxSizing: "border-box" as const } : {};
const surface = query.get("surface") === "tab" ? "tab" : query.get("surface") === "companion" ? "companion" : "widget";
const view = query.get("view") === "board" ? "kanban" : "list";

const TITLE = "Hooks redesign: write events down first; observers read from the record, and nothing an observer does can hold up a send";
const DESCRIPTION = [
  "Approved by Operator 2026-11-25. Hard rule: Nexus is a broker, not a store. Events are written down as part of the send; observers read afterwards. Agent output is held by the daemon in a rolling 4 GB window; PACT (our recorder) keeps history; the Gateway remains the store for messages; daemon and Gateway keep separate databases.",
  "Design: specs/2026-11-25-hooks-producer-consumer-design.md in the private documents.",
  "C2 is T-208 (disk space notice), filed in the Lens project; the board does not allow a subtask in another project. C5 (T-212) depends on it.",
  "Trace: /home/developer/.local/state/nexus/recordings/2026-11-25/hooks-producer-consumer/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jsonl",
].join("\n");
// `?description=fourpart`: the board's four-part Markdown shape, a ticket and
// an unbreakable path inside list items, and a ticket inside a code span. `?description=wall`: a long
// description written as one unformatted run (the old T-111).
const FOUR_PART = [
  "**Now:** Round 2 (0b8ce48a) closed prism's three earlier findings but is held on a new one: with dimmed wide characters in the terminal's history an empty, ready input line can be rejected forever. discussion builds round 3, after `T-156 r2 Builder` (`c8b81b14`).",
  "",
  "**Left:**",
  "- round 3 fixes the line-count mismatch between the two screen readings",
  "- a refused message is retried (deferred), never replayed after a paste may have happened",
  "- built together with T-245 (same screen-read-before-paste path)",
  "",
  "**What it is:** Seen live 2026-11-25 on r4. The daemon tries to clear the terminal's input line before pasting, fails, and returns a plain error that is never retried. Cause (discussion): agy draws the `>` of its empty prompt dimmed; \"the filter that hides dimmed text blanked it\".",
  "",
  "**Evidence:**",
  "- c41b7476 on `fix/agy-empty-draft-false-positive-20261125` (round 1, held)",
  "- /home/developer/Projects/egregore-project/egregore-nexus/.git/internal-docs/reviews/2026-11-25-t242-c41b7476-prism-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.md",
].join("\n");
const WALL = "Design at revision 7 (2026-11-22). prism found no remaining Core or Gateway blocker at revision 6; revision 7 applies Bravo's Lens rulings and waits for his confirmation. Six decisions (D-32 to D-37 on the Decisions board (D-34 replaced by D-48)) still wait on Operator. Not approved to build; nothing implemented. Audit 2026-11-25: design only, specs/2026-11-22-agent-api-design-v7-coordinator.md plus specs/2026-11-23-harness-hooks-as-acp-shapes-design-v2-coordinator.md; prism's last review is of v6; no code. Blocked: six design decisions wait on Operator (D-32 to D-37 on the Decisions board). D-33 decided 2026-11-25: # looks up both. To do: verify Codex's native # meaning from the real program. D-32 decided 2026-11-25: new names follow the ACP convention (web-address style); existing names unchanged. Design text to update. Design omission found by Operator 2026-11-25: agy (Antigravity) is not covered anywhere in the v7 design; needs its own source and translation table. D-35 and D-37 withdrawn as premature 2026-11-25; design defaults stand (permission modes shown as not available; existing access checks kept). Remaining open for T-111: D-48 (programs covered, agy added), D-36 (skills found on disk). 2026-11-25: no 'first release' framing; we build and try it ourselves. Order by use: agy and Claude, then Codex, then OpenCode.";
const VARIANT = new URLSearchParams(window.location.search).get("description");
const STORY_DESCRIPTION = VARIANT === "fourpart" ? FOUR_PART : VARIANT === "wall" ? WALL : DESCRIPTION;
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
  ticket(109, "First real message path with hooks", "backlog", { assignee: { type: "profile", id: "coordinator" } }),
  ticket(209, TITLE, "todo", {
    description: STORY_DESCRIPTION, acceptance_criteria: CRITERIA, labels: ["type:feature", "nexus"],
    priority: "high", assignee: { type: "profile", id: LONG_OWNER },
  }),
  ticket(230, "Loops: schedule reminders", "todo"),
  ticket(203, "Daemon uses most of a processor re-reading a long Claude transcript", "in_progress", {
    description: "Found 2026-11-25 (discussion, worker). The Claude forwarder re-reads, re-parses and re-hashes the whole transcript and hooks file every 250 ms.",
    labels: ["type:bug"], assignee: { type: "profile", id: "worker" },
  }),
  ticket(400, "Cursor file format", "todo", { parent_id: "t302", labels: ["type:chore"] }),
  ticket(401, "Replay after a crash mid-write", "todo", { parent_id: "t400" }),
  ...SUBTASKS.map(([title, status], index) => ticket(300 + index, title, status, {
    parent_id: "t209", assignee: index % 3 === 0 ? { type: "profile", id: "worker" } : { type: "user", id: "" },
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
  const body = query.get("markdown") === "1"
    ? discussionVerification
    : "Is 4 GB per agent or for the whole daemon? It changes the eviction order.";
  await comments.append(thread.id, { kind: "note", body } as never);
  // `?closed=1`: a second discussion, then the ticket moved to Done, which
  // closes both (the discussion lifecycle): the closed look, the disabled
  // new-discussion control and the closed-thread row.
  if (query.get("closed") === "1") {
    const second = await comments.openThread({ kind: "task", v: 1, taskId: "t209" } as never);
    await comments.append(second.id, { kind: "note", body: "Rollout order: the cursor format lands first, then replay." } as never);
    await updateActionItem("t209", { status: "done" } as never);
  }
}

function Page() {
  // `?surface=companion`: the task on its own, as the right rail's task tab shows it.
  if (surface === "companion") {
    globalActionBoardSelection.write("t209");
    const props = { contract: { actions: { close: () => undefined, updateParams: () => undefined }, params: {}, title: "" } } as unknown as Parameters<typeof ActionBoardDetailSurface>[0];
    return (
      <main className="lens-projects-dashboard" style={{ padding: 16, ...PANE }}>
        <aside style={{ maxWidth: 520, height: query.get("pane") === "1" ? "calc(100vh - 32px)" : undefined }}><ActionBoardDetailSurface {...props} /></aside>
      </main>
    );
  }
  if (surface === "tab") {
    return (
      <main className="lens-projects-dashboard" style={{ padding: 16, ...PANE }}>
        <ActionBoardProjectView projectId={PROJECT} projectName="Nexus" />
      </main>
    );
  }
  return (
    <main className="lens-projects-dashboard" style={{ padding: 16, ...PANE }}>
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
