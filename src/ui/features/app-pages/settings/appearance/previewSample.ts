import { BookOpen, Cpu, Gauge, GitMerge, LayoutGrid, Presentation, Settings, ShieldCheck, UserRound, Users, Wrench } from "lucide-react";
import type { AgentHealthAlert } from "@/ports/attention";
import type { PersistedActionItem } from "@/ui/extensions/host";
import type { ProjectsHomeCardRow } from "@/ui/extensions/projects-dashboard/ProjectsHomeCards";
import type { ProjectsHomeFleet } from "@/ui/extensions/projects-dashboard/ProjectsHomeFleet";
import type { AgentHelperFact, ChatFileFact } from "../../../../../../plugins/lens.nexus/ui/agentSessionFacts";
import type { BesideView } from "../../../../../../plugins/lens.nexus/ui/BesidePlace";

/** What the preview of a look shows. Everything is made up and always the same: nothing is asked for, and nothing happens. */
const NOTHING = () => {}, MINUTE = 60_000, DAY = 1440 * MINUTE;
/** The hour at which it all plays. */
export const NOW = Date.UTC(2030, 5, 14, 9, 30);

const project = (id: string, name: string, cover: string, counts: Partial<ProjectsHomeCardRow> = {}): ProjectsHomeCardRow => ({
  project: { id, name, status: "active", created_at: NOW, updated_at: NOW } as ProjectsHomeCardRow["project"],
  cover, working: 0, needs: 0, blocked: 0, review: 0, progress: 0, manager: null, ...counts,
});
export const PROJECTS: readonly ProjectsHomeCardRow[] = [
  project("harbour", "Harbour", "Sail", { review: 3, progress: 1, working: 2 }), project("radio", "Radio", "Relay", { progress: 2 }), project("house", "Old house", "Peaks"),
  project("map", "Town map", "Skyline", { blocked: 1 }), project("woods", "Woods", "Forest"),
];

const ticket = (id: string, number: number, title: string, status: string, of: string) =>
  ({ id, ref: `T-${number}`, title, status, egregoreProjectId: of, assignee: { type: "agent", id: "nora" }, createdAt: NOW - 5 * DAY, updatedAt: NOW - 2 * DAY }) as unknown as PersistedActionItem;
export const TICKETS: readonly PersistedActionItem[] = [
  ticket("sign", 15, "New sign for the ferry", "in_review", "harbour"), ticket("lamp", 9, "Lamp on the breakwater", "blocked", "harbour"),
];

const member = (id: string, label: string, activity: "working" | "idle", currentWork?: string) => ({ agentId: id, label, state: "online", activity, currentWork });
export const FLEETS: ReadonlyMap<string, ProjectsHomeFleet> = new Map([["harbour", {
  members: [member("tilda", "Tilda", "working", "The light comes on at dusk"), member("milo", "Milo", "working", "Counts the boats"), member("nora", "Nora", "idle")],
  links: [], loaded: true, open: NOTHING, manager: null, working: 2,
} as unknown as ProjectsHomeFleet]]);

export const ALERTS: readonly AgentHealthAlert[] = [{ key: "milo", kind: "unreachable", title: "", agent: { name: "Milo", harnessLabel: "" }, sinceMs: NOW - 16 * MINUTE } as AgentHealthAlert];

const section = (id: BesideView["opened"], label: string, Icon: BesideView["sections"][number]["Icon"], count = 0, startsGroup = false) => ({ id, label, Icon, count, attention: false, startsGroup });
export const BESIDE: BesideView = {
  name: "Tilda", project: "Harbour", stale: false, opened: null, open: NOTHING, files: 3, helpers: 1,
  sections: [
    section(null, "Now", Gauge), section("line", "Events", GitMerge), section("help", "Helpers", Users, 1), section("files", "Files", LayoutGrid, 3), section("msgs", "Others", UserRound),
    section("skills", "Skills", BookOpen, 4, true), section("tools", "Tools", Wrench, 9), section("access", "Access", ShieldCheck),
    section("use", "Use", Cpu, 0, true), section("ses", "Session", Presentation), section("ctl", "Controls", Settings),
  ],
};
const file = (name: string, minutes: number): ChatFileFact => ({ id: name, name, path: `src/${name}`, action: "edited", createdAt: NOW - minutes * MINUTE });
export const FILES: readonly ChatFileFact[] = [file("front.tsx", 2), file("front.css", 4), file("light.ts", 9)];
export const HELPERS: readonly AgentHelperFact[] = [{ id: "helper", name: "Milo", task: "Looks at the breakwater", startedAt: Date.now() - 2 * MINUTE }];

export const DECISION = { ref: "D-4", title: "Which lamp for the pier?", context: "Both fit the old posts. The warm one costs a little more.", options: ["The warm one", "The white one"] } as const;
