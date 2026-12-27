// The Projects Center with made-up projects, over the test backend: every kind
// of matter that can wait for the person, threads, agents at work and tickets
// that stand still. `?see=calm|first|loading` and `?theme=void` choose others.
// `?see=cards` puts one request of each kind there instead; with
// `&place=overview` the same ones stand on the project's own overview; `&busy`
// gives that project the size of a large one, `&phone` the phone's page.
import "@/app/layer-order.css";
import "@/app/styles.css";
import "@/ui/extensions/projects-dashboard/projects-dashboard.css";
import "@/ui/extensions/projects-dashboard/projectDock.css";
import "@/ui/extensions/projects-dashboard/projectDeco.css";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectMeta } from "@/ports";
import type { WaitingAgentRequest } from "@/ports/attention";
import { installLensRuntime } from "@/runtime/LensRuntimeProvider";
import { createTestRuntime } from "@/runtime/implementations/testRuntime";
import { createFakeActionItemsBackend, domainActionItemsRuntime, domainCommentsRuntime } from "@/runtime/agui/__tests__/fakeActionItemsBackend";
import { registerAgentHealthSource, registerWaitingAgentSource } from "@/stores/attention";
import { createActionBoardProjectIntegration } from "@/ui/extensions/action-board/ActionBoardProjectIntegration";
import { EMPTY_DRAFT } from "@/ui/extensions/action-board/actionBoardModel";
import { registerBundledExtension, type PersistedActionItem } from "@/ui/extensions/host";
import { ProjectsHome } from "@/ui/extensions/projects-dashboard/ProjectsHome";
import { ProjectOverviewAtAGlance } from "@/ui/extensions/projects-dashboard/ProjectOverviewAtAGlance";
import { DEFAULT_APPEARANCE, projectThemeScope } from "@/ui/extensions/projects-dashboard/projectAppearance";
import { useProjectOpenDecisions } from "@/ui/extensions/projects-dashboard/useProjectOpenDecisions";
import { ThemeScope, useThemeScopeProps } from "@/ui/design/ThemeScope";
import decoTheme from "../../../../src-tauri/src-python/lens/domains/themes/bundled/obsidian-deco/theme.css?raw";

const query = new URLSearchParams(location.search);
const see = query.get("see");
document.documentElement.dataset.theme = query.get("mode") ?? "dark";
if (query.get("theme") !== "void") {
  document.documentElement.dataset.lensTheme = "obsidian-deco";
  document.head.append(Object.assign(document.createElement("style"), { textContent: decoTheme }));
}

if (query.has("phone")) document.documentElement.setAttribute("data-lens-mobile", "");
if (query.has("surface")) document.documentElement.dataset.surface = query.get("surface")!;

const MIN = 60_000, DAY = 86_400_000, now = Date.now();
const SOURCE = "http://127.0.0.1:1";
const names: Record<string, string> = {
  harbor: "Harbor", lantern: "Lantern", meadow: "Meadow", ledger: "Ledger books", trial: "Sync trial", forge: "Forge", archive: "Old atlas",
};
const projects = Object.entries(names).map(([id, name]) => ({
  id, name, status: "active", session_count: 0, created_at: now - 40 * DAY,
  updated_at: id === "archive" && see !== "calm" ? now - 7 * DAY : now,
  description: id === "harbor" ? "Where people and their agents work side by side." : "",
})) as ProjectMeta[];
projects.push({ id: "past", name: "A finished one", status: "archived", session_count: 0, created_at: 1, updated_at: 1 } as ProjectMeta);

let number = 0;
const ticket = (project: string, status: string, title: string, more: Partial<PersistedActionItem> = {}) => ({
  ...EMPTY_DRAFT, id: `ticket-${++number}`, ref: `T-${100 + number}`, title, status, description: "", egregoreProjectId: project,
  assignee: { type: "agent", id: "a_scout" }, origin: { type: "agent", id: "a_scout" },
  createdAt: now - 9 * DAY, updatedAt: now, statusChangedAt: now, metadata: {}, ...more,
}) as unknown as PersistedActionItem;
const old = { updatedAt: now - 7 * DAY, statusChangedAt: now - 7 * DAY };
const tickets = [
  ticket("harbor", "in_progress", "Deleted notes come back with their comments", { assignee: { type: "agent", id: "a_keeper" } }),
  ticket("harbor", "in_progress", "Join the new reader for the next version"),
  ticket("harbor", "in_review", "The large panes, once more", { assignee: { type: "agent", id: "a_sailor" } }),
  ticket("harbor", "todo", "Two views of a conversation"),
  ...[1, 2, 3].map(n => ticket("harbor", "in_progress", `Waits for another one, part ${n}`, { blocked: true })),
  ...["The storage for threads", "New agents answer faster", "The Windows version", "Model changes", "Stability", "A third", "A fourth"]
    .map(title => ticket("lantern", "in_progress", title)),
  ticket("meadow", "in_progress", "The garden plan", { blocked: true, assignee: { type: "agent", id: "a_resting" }, ...old }),
  ticket("ledger", "in_progress", "Set passwords from the access tab", { assignee: { type: "agent", id: "a_baker" } }),
  ...["Alerts for sign-ins", "A list for new customers"].map(title => ticket("trial", "in_progress", title, { assignee: { type: "agent", id: "" }, ...old })),
  ...Array.from({ length: 7 }, (_, n) => ticket("forge", "todo", `Step ${n + 1}`)),
  ...Array.from({ length: 21 }, (_, n) => ticket("harbor", "done", `Done ${n}`, { completedAt: now - (n % 11) * DAY })),
];
const waiting = [
  ticket("harbor", "oversight_ready", "The first page in the new colours", {
    statusChangedAt: now - 3 * 3600_000, description: "Now: The first page has the new colours.\nLeft:\n- Look at it at night",
    metadata: { what_changed: "Colours only.", how_to_test: "Open the first page." },
  }),
  ticket("lantern", "todo", "Install the small update", {
    assignee: { type: "user", id: "you" }, statusChangedAt: now - 2 * 3600_000, scheduledStart: "2030-01-01T09:00", description: "Now: Install the small update.",
  }),
];
const cards = see === "cards";
const all = see === "calm" ? tickets : cards ? [...tickets, waiting[0]] : [...tickets, ...waiting];

// A large project: tickets on every stage, two weeks of records, many pages and agents.
const busy = query.has("busy");
const WORDS = ["Messages stand open until they are read", "Accounts can be taken away again", "A long text becomes a page of its own", "The list opens where one left it",
  "Closing a ticket shows in the chat of its agent", "Six faults in the storage of threads", "The settings in the new look", "An agent that was away gets one summary",
  "Names are the same in every window", "A picture opens beside the text"];
const wordOf = (n: number) => WORDS[n % WORDS.length] + (n < WORDS.length ? "" : `, part ${Math.floor(n / WORDS.length) + 1}`);
const crew = ["Scout", "Keeper", "Sailor", "Weaver", "Mason", "Potter", "Baker"];
if (busy) {
  const many = (count: number, status: string, more: (n: number) => object = () => ({})) => Array.from({ length: count }, (_, n) =>
    ticket("harbor", status, wordOf(n + status.length), { assignee: { type: "agent", id: crew[n % crew.length] }, updatedAt: now - (n * 47 + 4) * MIN, ...more(n) }));
  all.push(...many(22, "in_review"), ...many(14, "in_progress"), ...many(101, "todo"), ...many(60, "done", n => ({ completedAt: now - n * DAY / 5 })));
}
// The same every time: no dice.
const steady = (n: number) => { const x = Math.sin(n * 12.9898) * 43758.5453; return x - Math.floor(x); };
const midnight = new Date(now).setHours(0, 0, 0, 0);
const records = !busy ? [] : Array.from({ length: 14 }, (_, day) => Array.from({ length: 24 }, (_, hour) => {
  const awake = hour > 7 && hour < 23 ? 1 : .12, count = Math.floor(steady(day * 24 + hour) ** 3 * 16 * awake);
  return Array.from({ length: count }, (_, n) => ({ day, hour, n }));
})).flat(2).flatMap(({ day, hour, n }) => {
  const at = midnight - day * DAY + hour * 3_600_000 + n * 61_000, seed = day * 1000 + hour * 40 + n;
  if (at > now) return [];
  const subject = all.filter(item => item.egregoreProjectId === "harbor")[seed % 40];
  const [kind, summary] = seed % 5 === 0 ? ["ticket_created", `Created ${subject.title}`]
    : ["status_change", `Status: todo -> ${["in_review", "in_progress", "done", "blocked"][seed % 4]}`];
  return [{ id: `record-${seed}`, source_kind: "action_item_update", kind, auto: true, actor: ["Scout", "Keeper", "Sailor", "Weaver"][seed % 4], summary, created_at: at,
    target_kind: "ticket", target_id: subject.id, target_ref: subject.ref, ticket_id: subject.id, ticket_ref: subject.ref }];
}).sort((a, b) => b.created_at - a.created_at);
const listActivity = async ({ kind, overview, limit = 50, before_cursor }: { kind?: string; overview?: string; limit?: number; before_cursor?: string }) => {
  const told = (summary: string) => summary.endsWith("in_review") ? "column_review" : summary.endsWith("done") ? "column_done" : summary.endsWith("blocked") ? "column_waiting" : "minor";
  const rows = kind ? records.filter(row => row.kind === kind) : overview ? records.map(row => ({ ...row, kind: told(row.summary) })) : records, from = Number(before_cursor ?? 0);
  return { items: rows.slice(from, from + limit), has_more: rows.length > from + limit, next_cursor: rows.length > from + limit ? String(from + limit) : null, actors: [], kinds: [] };
};
const listDocs = async (project: string, kind: string) => ({
  project_id: project, kind, docs: Array.from({ length: busy ? { reports: 43, plans: 21, docs: 10 }[kind] ?? 0 : 2 }, (_, n) => ({
    slug: `${kind}-${n}`, title: wordOf(n + kind.length), kind, project_id: project, path: `/work/${kind}-${n}.md`, updated_at: now - (n * 190 + 15) * MIN,
    metadata: {}, last_author: ["Scout", "Keeper", "Sailor"][n % 3],
  })),
});

const backend = createFakeActionItemsBackend();
backend.install();
backend.state.clock = now - 30 * MIN;
for (const project of projects) backend.seedProject(project);
for (const item of all) backend.table.set(item.id, item as never);
if (cards) {
  const asked = (made: number, input: object, more: object = {}) => {
    const { id } = backend.seedDecision({ project_id: "harbor", ...input } as never);
    Object.assign(backend.decisions.get(id)!, { created_at: now - made, ...more, asker: { kind: "agent", id: "a_scout" }, asked_by: { type: "agent", id: "a_scout", label: "Scout" } });
  };
  asked(40 * MIN, {
    title: "What should the new page be called?", recommended_key: "a",
    context: "Keeper is building it now. The name stands in the list and on the tab. Until it goes in, it is easy to change.",
    options: [
      { label: "Changes", description: "Everybody understands it, and the tab has that name already" },
      { label: "Trail", description: "Shorter, but one has to learn what it means" },
      { label: "Review", description: "Leaves out the builds and the history" },
    ],
  }, { linked_ticket_id: tickets[0].id });
  asked(2 * DAY, { title: "The lines for the first page, and the look of the light version" });
} else if (see !== "calm") {
  const decision = backend.seedDecision({
    title: "Should the comments you have now come along to the new threads?", project_id: "harbor",
    context: "Tickets, files and mock-ups, with their answers and who wrote them.",
    options: [{ label: "The open ones" }, { label: "All of them" }], recommended_key: "a",
  } as never);
  Object.assign(backend.decisions.get(decision.id)!, { created_at: now - 9 * DAY, asked_by: { type: "agent", id: "a_scout", label: "Scout" } });
  const comments = domainCommentsRuntime();
  const thread = await comments.openThread({ kind: "decision", decisionId: decision.id } as never);
  for (const [id, label, body] of [
    ["a_scout", "Scout", "Shall your old comments come along? My pick: the open ones, with their answers."],
    ["a_keeper", "Keeper", "The closed ones stay where they are, and one can still read them."],
  ]) backend.comments.relayEntry(thread.id, { author: { type: "agent", id, label }, body } as never);
}

const agents: Record<string, [string, string][]> = {
  harbor: [["a_scout", "Scout"], ["a_keeper", "Keeper"], ["a_sailor", "Sailor"]],
  lantern: [["a_weaver", "Weaver"], ["a_mason", "Mason"], ["a_potter", "Potter"]],
  ledger: [["a_baker", "Baker"]],
  meadow: [["a_resting", "Gardener"]],
};
if (busy) agents.harbor.push(...["Weaver", "Mason", "Potter", "Baker", ...(query.has("crowd") ? Array.from({ length: 17 }, (_, n) => `Helper ${n + 1}`) : [])]
  .map((name): [string, string] => [`a_${name.toLowerCase().replaceAll(" ", "_")}`, name]));
const work: Record<string, string> = {
  a_scout: "Joining the new reader for your next version", a_sailor: "Checking the large panes",
  a_weaver: "New agents answer faster", a_mason: "The storage for threads", a_potter: "The Windows version",
};
const linksOf = (project: string) => (agents[project] ?? []).map(([id, label]) => ({
  id: `link-${id}`, project_id: project, kind: "nexus-agent", source: SOURCE, target_id: id, role: "member",
  created_at: 1, updated_at: 1, metadata: { label }, provider_id: "lens.nexus", integration_id: "nexus",
}));
const helpers = Array.from({ length: 9 }, (_, n) => ({ id: `helper-${n}`, who: "reader", task: "Reads the notes", live: true, startedAt: now - n * MIN }));
const fleet = Object.values(agents).flat().map(([id, label]) => ({
  linkId: `link-${id}`, label, agentId: id, state: "online", 
  activity: id === "a_resting" || (busy && !["a_scout", "a_keeper", "a_sailor"].includes(id)) ? "idle" : "working", currentWork: work[id],
  ...(id === "a_scout" ? { subagents: helpers } : {}),
}));
const note = (what: string) => { document.body.dataset.opened = what; };
registerBundledExtension({ id: "lens.nexus", name: "Agents", description: "", status: "installed", Icon: () => null }, host => {
  host.projectIntegrations.register({
    id: "nexus", title: "Agents", goToLabel: "Open", contract: "lens.project-nexus", version: 1, Render: () => null,
    open: ({ selectedId }: { selectedId: string }) => { note(`agent ${selectedId}`); return null; },
    fleetDeclaration: { kinds: ["nexus-agent"], label: "Agent" },
    fleet: { getSnapshot: (links: readonly { id: string }[]) => fleet.filter(row => links.some(link => link.id === row.linkId)),
      subscribe: () => () => undefined, refresh: async () => null },
    commentDelivery: { send: async ({ message }: { message: string }) => {
      note(`sent ${message}`);
      return query.has("deaf") ? { status: "refused", reason: "The agent is not reachable right now." } : { status: "accepted", messageId: "m1" };
    } },
  } as never);
});
registerBundledExtension({ id: "lens.action-board", name: "Action Board", description: "", status: "installed", Icon: () => null }, host => {
  host.projectIntegrations.register(createActionBoardProjectIntegration());
});

// What agents asked for outside the board: a command, a sign-in, an answer in a chat.
const asksOf = (id: string, type: string, hours: number, more: object) => ({
  id, ref: id, type, status: "open", project_id: "harbor", project_name: "Harbor", agent_id: "a_keeper", agent_name: "Keeper",
  reason: "", detail: "", link: "", dedupe_key: id, version_key: "", created_at: now - hours * 3_600_000, updated_at: now, revision: 1,
  request_count: 1, resolved_at: null, resolved_by: null, resolution_reason: "", decision: null, conversation: null, action: null, metadata: {}, ...more,
});
let requests = cards ? [
  asksOf("ask-command", "action", 9, {
    reason: "Install the small update", detail: "Stop works again, and nothing hangs after a crash. There is a way back.",
    action: { action_kind: "command", command: "sh install.sh --next", cwd: "/work/harbor", sign_in_url: null, gateway_url: SOURCE, link: "" },
  }),
  asksOf("ask-sign-in", "action", 5, {
    reason: "Sign in to the package registry", detail: "Without it the finished version cannot be sent there.",
    action: { action_kind: "sign_in", command: null, cwd: null, sign_in_url: "https://sign-in.invalid/start?key=secret", gateway_url: SOURCE, link: "" },
  }),
  asksOf("ask-chat", "conversation", 0.3, {
    reason: "Shall the old notes stay readable?", detail: "Closed ones are hidden today. Some people look for them.",
    conversation: { agent_id: "a_keeper", agent_name: "Keeper", session_id: "s_1", message_id: "m_2", gateway_url: SOURCE, link: "", ask_user: null, ask_user_set_id: null },
  }),
] : [];
const requestDoors = {
  listNeedsYou: async () => ({ items: requests, counts: { total: requests.length, decision: 0, conversation: 1, action: 2 }, has_more: false, limit: 50 }),
  resolveNeedsYou: async ({ id }: { id?: string }) => {
    requests = requests.filter(item => item.id !== id);
    window.dispatchEvent(new Event("lens:needs-you-refresh"));
    return { cleared: true, item: null, verification: null, agent_notified: true, agent_notify_error: null };
  },
  prepareDecisionOutcome: async (id: string, revision: number, recipient: object, answerId = "answer") => {
    return { id: `outcome-${id}-${revision}`, decision_id: id, answer_id: answerId, status: "pending", recipient, delivery_key: `${id}-${revision}`,
      body: "Your question was answered." };
  },
  recordDecisionOutcome: async (id: string, receipt: { status: string; detail?: string }) => ({ id, ...receipt }),
};
window.addEventListener("lens:plugin-nav-open-surface", event => {
  const { detail } = event as CustomEvent<{ params: { target?: string; focusMessage?: string }; handled: boolean }>;
  detail.handled = true;
  note(`chat ${detail.params.target}${detail.params.focusMessage ? " at the message" : ""}`);
});

installLensRuntime(createTestRuntime({
  actionItems: { ...domainActionItemsRuntime(), ...requestDoors } as never,
  comments: domainCommentsRuntime(),
  sessions: { list: async () => ({ sessions: [] }) } as never,
  projects: {
    list: async () => projects,
    get: async (id: string) => ({
      project: projects.find(item => item.id === id), sessions: [], runtime_links: linksOf(id),
      resources: id === "harbor" ? [{ id: "r1", project_id: id, kind: "repo", label: "harbor", path: "/work/harbor" }, { id: "r2", project_id: id, kind: "folder", label: "notes", path: "/work/notes" }] : [],
    }),
    getManager: async (id: string) => {
      const [link] = linksOf(id);
      return link ? { project_id: id, status: "set", link: { link_row_id: link.id, kind: link.kind, source: link.source, target_id: link.target_id } }
        : { project_id: id, status: "unset", link: null };
    },
    listActivity, listDocs,
    readSections: async (id: string) => ({ project_id: id, path: "", sections: [["plans", "Plans"], ["specs", "Specs"], ["briefs", "Briefs"], ["reports", "Reports"], ["documents", "Documents"], ["rcas", "RCAs"]]
      .map(([section, label]) => ({ id: section, label, kind: "docs", template: null, icon: null, hidden: false, source: "seeded", created_by: "Lens", created_at: 1, page_count: 0 })) }),
    update: async (id: string, patch: object) => ({ ...projects.find(item => item.id === id), ...patch, status_revision: 1 }),
  } as never,
}));

const respond = (action: string) => { note(`answered ${action}`); return Promise.resolve({ status: "answered" }); };
const request = (key: string, kind: WaitingAgentRequest["kind"], title: string, name: string, minutes: number, control: object): WaitingAgentRequest => ({
  key, kind, title, projectId: "lantern", openedAtMs: now - minutes * MIN, agent: { name, harnessLabel: "Claude" },
  openLane: () => note(`chat ${name}`),
  control: { key, id: key, purpose: "permission", audience: "user", allowedActions: ["accept", "decline"], metadata: {}, respond, ...control },
} as never);
if (see !== "calm") {
  const rows = query.has("asks") ? [
    request("command", "command", "npm run build", "Weaver", 4, { presentation: { kicker: "", title: "", actionLabels: { accept: "Allow", decline: "Deny" }, details: { command: "npm run build", formattedArgs: "npm run build" } } }),
    request("form", "form", "Which region?", "Mason", 3, { purpose: "form", presentation: { kicker: "", title: "", actionLabels: { accept: "Send", decline: "Decline" }, formPrompt: { fields: [{ id: "region", label: "Region", type: "text", required: true }] } } }),
  ] : [];
  registerWaitingAgentSource({ getSnapshot: () => rows, subscribe: () => () => undefined });
  const stuck = ["Porter", "Carter at the shed", "Miller", "Builder two"].map((name, n) => ({
    key: name, kind: n % 2 ? "setup" : "unreachable", title: `${name} takes no messages`, agent: { name, harnessLabel: "Claude" },
    sinceMs: now - (n + 1) * MIN, open: () => note(`chat ${name}`),
  }));
  if (!cards) registerAgentHealthSource({ getSnapshot: () => stuck as never, subscribe: () => () => undefined });
}

function Page() {
  const [returnTo] = useState<{ current: null }>({ current: null });
  const first = see === "first", loading = see === "loading";
  return <div style={{ position: "fixed", inset: 0 }}>
    <div className="lens-projects-dashboard lens-projects-dashboard-home"><div className="lens-projects-dashboard-inner">
      {query.has("error") && <div className="lens-projects-error">The projects could not be read.</div>}
      <ProjectsHome returnTo={returnTo} projects={first || loading ? [] : projects} actions={all} actionsUnavailable={false}
        projectsLoaded={!loading} homePaneId="home" homeActive
        onOpenProject={id => note(`project ${id}`)} onOpenItem={key => note(`side ${key}`)} />
    </div></div>
  </div>;
}

const harbor = {
  project: projects[0], sessions: [], runtime_links: linksOf("harbor"),
  resources: [{ id: "r1", project_id: "harbor", kind: "repo", label: "harbor", path: "/work/harbor" }],
} as never;
function Overview() {
  const decisions = useProjectOpenDecisions({ kind: "project", projectId: "harbor" }, true);
  const scope = useThemeScopeProps();
  return <div style={{ position: "fixed", inset: 0 }}>
    <div className="lens-projects-dashboard"><div className="lens-projects-dashboard-inner" data-project data-glance>
      <div className="lens-projects-tab-row pc-dock">
        <div className="pc-crumbs"><button type="button">Projects</button><span>/</span><button type="button" className="pc-switch"><b>Harbor</b></button></div>
        <div className="lens-projects-tabs">{["Overview", "Nerve Center", "Action Board", "Jobs", "Threads"].map((name, n) =>
          <button key={name} type="button" data-highlight={n ? undefined : true}><span>{name}</span></button>)}</div>
        <div className="pc-quick" />
      </div>
      <div className="lens-projects-tab-panel" id="project-dashboard-panel" data-project-page="overview" data-control-layout="horizon" {...scope}>
      <ProjectOverviewAtAGlance layout="horizon" projectId="harbor" detail={harbor} sessions={[]} statusDigest={null}
        actions={all} actionsUnavailable={false} decisions={decisions} integrations={[]} discussionThreads={[]}
        navigate={tab => note(`tab ${tab}`)} onStatistics={() => note("statistics")} showAgents={() => note("team")}
        threads={busy ? WORDS.map((title, n) => ({ key: `t${n}`, title, ref: null, open: n < 4, by: ["Scout", "You", "Keeper"][n % 3], at: now - (n * 90 + 15) * MIN })) : []}
        onThread={thread => note(`thread ${thread.key}`)} onPage={page => note(`page ${page.slug}`)} onSection={section => note(`section ${section}`)}
        renderHeader={() => null} onOpenTicket={id => note(`ticket ${id}`)} onOpenSession={() => {}} onOpenPlan={() => {}}
        onBrowseFolder={async () => null} onDetachFolder={() => {}} onLinkFolder={async () => null as never} />
      </div>
    </div></div>
  </div>;
}
createRoot(document.getElementById("root")!).render(query.get("place") === "overview"
  ? <ThemeScope value={projectThemeScope(DEFAULT_APPEARANCE, "control", query.get("theme") === "void" ? "starlight" : "deco")}><Overview /></ThemeScope> : <Page />);
