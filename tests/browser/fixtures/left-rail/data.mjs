// Made-up people, channels, projects, tasks and jobs for the left rail, in an ordinary amount and in far too large a one.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const NAMES = "Ada Bruno Cleo Dora Emil Fay Gus Hana Ines Jules Kaya Lars Mira Nils Olga Paz Quin Rhea Sam Tove Una Vito Wade Xara Yuri Zoe".split(" ");
const PROJECTS = ["Atlas", "Beacon", "Cedar", "Delta works", "Ember", "Fjord", "Garden", "Harbour", "Juniper", "Kiosk", "Lantern", "Meadow"];
const CHANNELS = ["global", "atlas-team", "build-helpers", "shared-memory", "Beacon", "beacon-projects"];
const HARNESSES = ["claude", "codex", "opencode", "antigravity"];
export const OPERATOR = "host";
/** Not on this computer, so what is unread is asked for and not pushed. Nobody answers there. */
export const GATEWAY = "http://gateway.fixture.test:9/";
const [said, css] = ["theme.json", "theme.css"].map(file => readFileSync(fileURLToPath(new URL(`../../../../src/themes/obsidian-deco/${file}`, import.meta.url)), "utf8"));

export function buildLeftRailFixture({ agents = 30, channels = 6, projects = 6, tasks = 191 } = {}) {
  const now = Date.now();
  const people = Array.from({ length: agents }, (_, i) => `${NAMES[i % 26]}${i > 25 ? ` ${1 + Math.floor(i / 26)}` : ""}`);
  const members = [
    { name: OPERATOR, sessionId: "s_host", agent: "human", kind: "human", role: null, presence: "online", currentWork: null, project: "default" },
    ...people.map((name, i) => ({
      agentId: `a_${i + 1}`, identity: name, kind: "agent", name, sessionId: `s_${i + 1}`, agent: HARNESSES[i % 4], role: null, jobRole: null,
      project: "default", presence: i % 13 === 11 ? "offline" : i % 5 === 0 || i === 1 || i === 2 ? "busy" : "online", currentWork: null, turnActive: i % 5 === 0, backgroundTasks: 0,
    })),
  ];
  const threads = Array.from({ length: channels }, (_, i) => ({
    name: CHANNELS[i] ?? `channel-${i + 1}`, threadId: `th_${i + 1}`, members: [OPERATOR, ...people.slice(0, [15, 4, 3, 2, 2, 2][i % 6])], lastAt: now - i * 90_000,
  }));
  const shelf = Array.from({ length: projects }, (_, i) => ({
    id: `proj_${i + 1}`, name: `${PROJECTS[i % 12]}${i > 11 ? ` ${1 + Math.floor(i / 12)}` : ""}`, path: `/fixture/${i + 1}`, status: "active",
  }));
  const statuses = ["todo", "in_progress", "in_review", "done", "todo"];
  const items = Array.from({ length: tasks * 2 }, (_, i) => {
    const at = now - i * 60_000;
    const own = i % 2 ? shelf[(i >> 1) % shelf.length] : null;
    return {
      id: `item_${i + 1}`, ref: `T-${100 + i}`, title: `Something to do, number ${i + 1}`, description: "", status: statuses[i % 5], priority: "medium", owner: "human",
      assignee: { id: OPERATOR, name: OPERATOR, kind: "human" }, egregoreProjectId: own?.id ?? "", project: own?.name ?? "", createdAt: at, updatedAt: at, statusChangedAt: at, tags: [],
    };
  });
  const unread = new Map([["a_1", 1], ["a_3", 1], ["a_4", 1], ["a_9", 1], ...(agents > 40 ? [["a_20", 3], ["a_22", 1], ["a_31", 1]] : [])]);
  const jobs = Array.from({ length: 23 }, (_, i) => ({
    id: `job_${i + 1}`, name: `Job ${i + 1}`, kind: i % 3 ? "watcher" : "reminder", target: `agent:a_${1 + (i % 5)}`, delivery: "quiet", schedule: i < 10 ? "0 9 * * *" : null, command: "true",
    project: null, scheduler: "systemd", made_by: "host", origin: "managed", unit: null, enabled: true, last_run: null, next_run: null, result: null, attention: null, changed_at: null, can_manage: true,
  }));
  const usage = (label, weekly, percentLeft) => ({ windows: [{ label, weekly, percentLeft, resetsAt: new Date(now + 86_400_000).toISOString() }], observedAt: new Date(now).toISOString(), stale: false });
  const account = (id, harness, view) => ({ id, harness, label: harness, profileMode: "host_default", status: "active", configVersion: 1, configDrifted: false, authRevision: 1, attachedIdentities: [], usage: view });
  const accounts = [account("acc_1", "codex", usage("Week", true, 8)), account("acc_2", "antigravity", usage("5 hours", false, 12)), account("acc_3", "claude", usage("Week", true, 62))];

  return {
    operator: OPERATOR, members, threads, projects: shelf, items,
    reply(command, args) {
      switch (command) {
        case "themes.read_look": return { themes: [{ id: "obsidian-deco", said, css }], palette: null };
        case "nexus.rail_unread": {
          const marks = (args.agents ?? []).map((agent) => {
            const count = unread.get(agent.agentId);
            return { kind: "agent", agentId: agent.agentId, sessionId: agent.sessionId, state: count ? "unread" : "read", count: count ?? 0 };
          });
          const seen = (args.threads ?? []).map((thread, i) => ({ kind: "thread", name: thread.name ?? thread, state: i < 2 ? "unread" : "read", count: i < 2 ? 5 - 3 * i : 0 }));
          return { gatewayUrl: args.expectedGatewayUrl ?? GATEWAY, marks: [...marks, ...seen] };
        }
        case "themes.discover": return { root: "", themes: [{ id: "obsidian-deco", name: "Obsidian Deco" }], snippets: [], presets: [] };
        case "projects.get_project": {
          const project = shelf.find((entry) => entry.id === args.project_id) ?? shelf[0];
          const link = (kind, target, at, metadata = {}) => ({ id: `link_${target}`, project_id: project.id, kind, source: GATEWAY, target_id: target, role: "", created_at: at, updated_at: at, metadata, provider_id: "lens.nexus", integration_id: "nexus" });
          return {
            project, resources: [], resource_relations: [], work_links: [], sessions: [],
            runtime_links: [...members.slice(1, 4).map((member, i) => link("nexus-agent", member.agentId, i, { label: member.name, sessionId: member.sessionId })), link("nexus-thread", threads[0].name, 9, { label: threads[0].name })],
          };
        }
        case "nexus.status": return {
          configured: true, connected: true, gatewayUrl: GATEWAY, writeAuthenticated: true, localOperatorName: OPERATOR, localOperatorProject: "default", capabilitiesVersion: 1, sourceGeneration: "gen-1",
        };
        case "nexus.accounts_list": return { accounts, providerAvailable: true };
        case "nexus.loops_list": return { companion_ready: true, scheduler: "systemd", loops: jobs, candidates: [] };
        default: return undefined;
      }
    },
  };
}

/** What the person had arranged in the rail before this one. */
export function arrangedBefore({ pinned = 6, day = Math.floor(Date.now() / 86_400_000), pages } = {}) {
  const opened = (count) => ({ [day]: count });
  return {
    "lens.plugin:lens.nexus:rail-pinned-agents": JSON.stringify(Array.from({ length: pinned }, (_, i) => `a_${i + 1}`)),
    ...(pages === null ? {} : {
      "lens.left-rail.v1": JSON.stringify({
        version: 1, drawerOpen: false, sections: {}, folded: [], place: 0, rests: {},
        pages: pages ?? ["extension:lens.nexus:nexus-agents", "extension:lens.nexus:nexus-jobs", "extension:lens.action-board:action-board", "extension:lens.projects:projects-dashboard", "files"],
        opened: {
          "extension:lens.nexus:nexus-agents": opened(64), "extension:lens.action-board:action-board": opened(41), "extension:lens.projects:projects-dashboard": opened(22), files: opened(18),
          "extension:lens.nexus:nexus-jobs": opened(2), browser: opened(37), plugins: opened(4), libraries: opened(1),
        },
      }),
    }),
  };
}
