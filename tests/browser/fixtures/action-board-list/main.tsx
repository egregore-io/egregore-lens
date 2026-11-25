// The redrawn Action Board list (Earl approved 2026-11-25), mounted with the
// app's shipped stylesheets for the Chromium layout check
// (tests/browser/action-board-list.mjs): `?surface=tab` is the project
// page's Action Board tab (the real ActionBoardProjectView over the test
// backend), `?surface=widget` the Overview's panel. 270 tickets shaped like
// the Nexus board of 2026-11-25 (made up, deterministic): most done, a few
// in review, in progress, blocked; stories with 3, 7 and 12 subtasks; long
// titles; the person's own tickets; times in status from minutes to days.
// `window.__expected` carries what the check compares against, computed here
// by simple rules independent of the list's own model.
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
import { ActionBoardProjectIntegrationView, createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { ProjectIntegrationBento } from "@/ui/extensions/projects-dashboard/ProjectIntegrationBento";
import { OverviewActionablesBlock, useOverviewActionables } from "@/ui/extensions/projects-dashboard/OverviewActionables";
import type { ProjectOpenDecisions } from "@/ui/extensions/projects-dashboard/useProjectOpenDecisions";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import type { ProjectIntegrationRenderProps } from "@/ui/extensions/host";
import { ActionBoardProjectView, ActionBoardTicketDetail } from "@/ui/extensions/action-board/ActionBoardSurface";
import { useEffect, useState } from "react";
import { EMPTY_DRAFT, type ActionItem } from "@/ui/extensions/action-board/actionBoardModel";
import { projectTabBoardScope } from "@/ui/extensions/action-board/actionBoardStore";

declare global {
  interface Window {
    __expected?: { groups: [string, number][]; needsYou: string[]; stale: string; staleAge: string; story12: string; total: number };
  }
}

const PROJECT = "p1";
const query = new URLSearchParams(window.location.search);
const surface = query.get("surface") === "widget" ? "widget" : "tab";
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const now = Date.now();

const SUBJECTS = ["Daemon", "Gateway", "Recorder", "Lens", "Hooks", "Relay", "Agent lane", "Timers", "Composer", "Board"];
const VERBS = ["never reaps finished child processes", "re-reads a long transcript four times a second", "drops a reply after a restart",
  "shows a reply's paragraphs in the wrong order", "holds a send while an observer stalls", "loses history on resume",
  "counts the backlog twice", "keeps its position in the commit", "writes events down first", "refills a gap from the harness transcript"];
const TAILS = ["", "", " (found 2026-11-25)", ": admin-only routes reachable by an ordinary agent through a double slash", " and the stuck sends", " in the narrow pane"];
const OWNERS = ["trisha", "neon", "peeta", "paul", "helper-agent", "pm-agent", "vega", "", "earl"];
const TYPES = ["type:bug", "type:feature", "type:chore", "type:improvement", ""];
const PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;

let seed = 7;
const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = <T,>(list: readonly T[]) => list[Math.floor(rand() * list.length)]!;

let ref = 0;
function ticket(status: string, patch: Partial<ActionItem> = {}): ActionItem {
  ref += 1;
  const title = `${pick(SUBJECTS)} ${pick(VERBS)}${pick(TAILS)}`;
  const age = Math.floor(rand() * 4 * DAY) + 2 * MIN;
  const label = pick(TYPES);
  return {
    ...EMPTY_DRAFT,
    id: `t${ref}`,
    ref: `T-${ref}`,
    title,
    description: rand() < 0.5 ? `**Now:** Round ${1 + Math.floor(rand() * 3)} by ${pick(OWNERS) || "peeta"} with paul; waits for !T-12 and @neon, then the daemon build\n\n**Left:**\n- review` : "",
    status,
    priority: pick(PRIORITIES),
    labels: label ? [label] : [],
    assignee: { type: "user", id: status === "backlog" || status === "todo" ? pick(OWNERS.filter((owner) => owner !== "earl")) : pick(OWNERS.filter((owner) => owner !== "earl")) },
    project: "Nexus",
    egregoreProjectId: PROJECT,
    createdAt: now - 20 * DAY,
    updatedAt: now - age,
    statusChangedAt: now - age,
    completedAt: status === "done" ? now - age : null,
    ...patch,
  } as ActionItem;
}

const items: ActionItem[] = [];
const add = (list: ActionItem[]) => { items.push(...list); return list; };
// The person's own: in review, todo, and one in the backlog (all Needs you: assigned and not terminal).
add([
  ticket("in_review", { assignee: { type: "user", id: "earl" }, title: "Gateway r9: fixes found after installing r8", statusChangedAt: now - 33 * MIN,
    description: "**Now:** Install Gateway package r9d: passed paul, restarts the Gateway only" }),
  ticket("todo", { assignee: { type: "user", id: "earl" }, title: "Gateway: admin-only routes reachable by an ordinary agent through a double slash" }),
  ticket("backlog", { assignee: { type: "user", id: "earl" }, title: "Someday: a backlog ticket of the person" }),
]);
// A stale one: in progress for three days.
const stale = add([ticket("in_progress", { title: "Daemon revives all sessions that were online before a restart", statusChangedAt: now - 3 * DAY - HOUR })])[0]!;
// Stories: 12, 7 and 3 subtasks.
function story(status: string, kids: string[], title: string) {
  const parent = add([ticket(status, { title })])[0]!;
  add(kids.map((kid) => ticket(kid, { parent_id: parent.id })));
  return parent;
}
const story12 = story("todo", ["in_progress", "in_progress", "in_review", "todo", "todo", "todo", "todo", "backlog", "backlog", "done", "done", "cancelled"],
  "Hooks redesign: write events down first; observers read from the record");
story("in_progress", ["in_progress", "todo", "todo", "done", "done", "done", "in_review"], "Timers: schedule reminders and registered scripts through Nexus");
story("todo", ["in_review", "in_review", "todo"], "Reviving headless agents via resume loses conversation history");
// The rest, until 270: mostly done, as the board stood.
const SPREAD: [string, number][] = [["in_review", 6], ["in_progress", 4], ["blocked", 3], ["todo", 18], ["backlog", 14], ["cancelled", 4]];
for (const [status, count] of SPREAD) add(Array.from({ length: count }, () => ticket(status)));
const COUNT = Number(query.get("count")) || 270;
while (items.length < COUNT) add([ticket("done")]);
// A build for the screenshots beside the hand check swaps in a copy of a real board (read-only export).
declare const __FIXTURE_ITEMS__: ActionItem[] | undefined;
if (typeof __FIXTURE_ITEMS__ !== "undefined" && __FIXTURE_ITEMS__) {
  items.length = 0;
  items.push(...__FIXTURE_ITEMS__.map((item) => ({ ...EMPTY_DRAFT, ...item, egregoreProjectId: PROJECT }) as ActionItem));
}

// What the check expects, by simple rules: Needs you is a top-level ticket of "earl"
// that is not done or cancelled (the backlog too); the other top-level tickets by status, by attention.
const top = items.filter((item) => !item.parent_id);
const mine = (item: ActionItem) => item.assignee.id === "earl" && !["done", "cancelled"].includes(item.status);
const needsYou = top.filter(mine);
const order: [string, string][] = [["in_review", "In Review"], ["in_progress", "In Progress"], ["blocked", "Blocked"], ["todo", "Todo"], ["backlog", "Backlog"], ["done", "Done"], ["cancelled", "Cancelled"]];
window.__expected = {
  groups: [["Needs you", needsYou.length] as [string, number], ...order.map(([status, label]) => [label, top.filter((item) => item.status === status && !mine(item)).length] as [string, number])]
    .filter(([, count]) => count > 0),
  needsYou: needsYou.map((item) => item.ref!),
  stale: stale.ref!,
  staleAge: "3d",
  story12: story12.ref!,
  total: items.length,
};

const backend = createFakeActionItemsBackend();
backend.install();
for (const item of items) backend.table.set(item.id, item);
// The screenshot build's real tracks (read-only export), on this fixture's project.
declare const __FIXTURE_TRACKS__: Record<string, unknown>[] | undefined;
if (typeof __FIXTURE_TRACKS__ !== "undefined" && __FIXTURE_TRACKS__) {
  for (const track of __FIXTURE_TRACKS__) backend.tracks.set(String(track.id), { ...track, project_id: PROJECT } as never);
}
const comments = domainCommentsRuntime();
installLensRuntime(createTestRuntime({ actionItems: domainActionItemsRuntime(), comments }));
// Discussions on the open tickets (the talk column, and a crowded card foot).
async function seedThreads() {
  for (const item of items.filter((entry) => entry.status !== "done" && entry.status !== "cancelled").slice(0, 40)) {
    const thread = await comments.openThread({ kind: "task", v: 1, taskId: item.id } as never);
    await comments.append(thread.id, { kind: "note", body: `Checking ${item.ref}` } as never);
  }
}
if (query.get("view") === "board") projectTabBoardScope(PROJECT).writeParams({ view: "kanban" });

function Page() {
  if (surface === "tab" && query.get("rail") === "1") return <WithRail />;
  if (surface === "tab") {
    return (
      <main className="lens-projects-dashboard" style={{ padding: 0 }}>
        <ActionBoardProjectView projectId={PROJECT} projectName={query.get("name") ?? "Lane review"} />
      </main>
    );
  }
  return <Widget />;
}

// `?rail=1`: the board beside a right region that draws the opened ticket with the real detail
// component (the workbench's rail tab does the same), for the click measurements
// (tests/browser/action-board-click.mjs).
function WithRail() {
  const [ref, setRef] = useState<string | null>(null);
  useEffect(() => {
    const on = (event: Event) => setRef((event as CustomEvent<string>).detail);
    window.addEventListener("fixture-rail", on);
    return () => window.removeEventListener("fixture-rail", on);
  }, []);
  const task = ref ? items.find((item) => item.ref === ref) ?? null : null;
  return (
    <div style={{ display: "grid", gridTemplateColumns: ref ? "minmax(0, 1fr) 420px" : "minmax(0, 1fr)", height: "100vh" }}>
      <main className="lens-projects-dashboard" style={{ padding: 0, overflow: "auto", minWidth: 0 }}>
        <ActionBoardProjectView projectId={PROJECT} projectName="Lane review" />
      </main>
      {ref ? (
        <aside data-region="right" style={{ overflow: "auto", borderInlineStart: "1px solid var(--lens-border-default)" }}>
          {task ? <ActionBoardTicketDetail taskId={task.id} onClose={() => setRef(null)} /> : null}
        </aside>
      ) : null}
    </div>
  );
}

// The Overview's open decisions, as the dashboard's owner gives them (`?empty=1`: none, and no
// ticket of the person's: the empty line).
const EMPTY = query.get("empty") === "1";
const DECISIONS = {
  view: { state: "current", readAt: now, openTotal: EMPTY ? 0 : 1, decisions: EMPTY ? [] : [{
    id: "d1", ref: "D-45", projectId: PROJECT, title: "Which recorder owns the rolling window, the daemon or the Gateway, once replay lands?",
    context: "", recommendation: "", options: [{ key: "a", label: "The daemon", description: "", recommended: true }],
    askedBy: { type: "agent", id: "trisha", label: "trisha" }, createdAt: now - 26 * HOUR, revision: 1,
  }] },
  retry: null, answer: null, remove: null,
} as unknown as ProjectOpenDecisions;
const THREADS = EMPTY ? [] : items.filter((item) => item.status === "in_progress").slice(0, 2).map((item, index) => ({
  taskId: item.id, threadId: `th${index}`, state: "open", count: 2, createdAt: now - 6 * HOUR,
  latest: { id: `e${index}`, preview: "Is the 4 GB window per agent, or for the whole daemon? It changes the eviction order.", author: { kind: "agent", label: "helper-agent" }, createdAt: now - (3 + index) * HOUR, addressedToPerson: true },
})) as never;

function Widget() {
  // The Overview's Action Board widget in the real bento (its header and link), with the
  // Overview's Actionables at the top of its body.
  const shown = EMPTY ? items.map((item) => ({ ...item, assignee: { type: "user" as const, id: "neon" } })) : items;
  const actionables = useOverviewActionables({ projectId: PROJECT, actions: shown as never, actionsUnavailable: false, decisions: DECISIONS, discussionThreads: THREADS });
  const contract = { ...createActionBoardProjectIntegration(), Render: (props: ProjectIntegrationRenderProps) => <ActionBoardProjectIntegrationView {...props} items={shown} /> };
  return (
    <main className="lens-projects-dashboard" style={{ padding: 0 }}>
      <ProjectIntegrationBento
        state={{ status: "ready", pluginId: "lens.action-board", version: "1", contract } as never}
        expanded projectId={PROJECT} runtimeLinks={[]} selectedId={null}
        onSelect={() => undefined} onNavigate={() => undefined} onGoTo={() => undefined}
        bodyTop={<OverviewActionablesBlock actionables={actionables} decisions={DECISIONS} onOpenActionBoardTab={() => undefined} />}
      />
    </main>
  );
}

void seedThreads().catch((error) => console.error("seed threads", error)).finally(() => {
  createRoot(document.getElementById("root")!).render(<Page />);
});
