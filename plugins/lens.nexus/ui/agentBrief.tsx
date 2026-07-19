// Nexus agent-lane filler for the shared session brief renderer.
// HONEST DATA ONLY (Earl 2026-07-05): every value here comes from the gateway
// (roster members, /api/v1/runtimes rows, thread membership) or a real verb
// (compact). Sections the gateway cannot answer yet — context usage,
// artifacts, subagents/background tasks, skills — render their empty /
// "not reported" states instead of deterministic stubs. Stub pools live in
// the WIRE harness only; in the app they are confabulated telemetry.
//
// Pending gateway feeds (fill these the moment the verb lands):
// - context usage per agent session  -> contract.context.used/max/total
// - artifact + task feeds            -> drilldown/tasks
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  SessionBrief,
  buildDrilldown,
  useSessionArtifacts,
  type EgregoreBriefArtifacts,
  type SessionBriefArtifact,
  type SessionBriefContract,
} from "@/ui/features/sessionBrief";
import { requestExplorerFileOpen } from "@/stores/workbench/explorer";
import { FILES_SURFACE_ID } from "@/ui/features/files/filesSurface";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { SessionArtifactGroup } from "@/runtime/implementations/tauriCommands";
import type { NexusUi } from "./runtime";
import { avatarForMember, type NexusAvatar } from "./store";
import type { NexusMember, NexusRuntime, NexusThread } from "./model";
import {
  harnessKind,
  isLivePresence,
  memberIdentity,
  runtimeCapabilities,
  shortSession,
} from "./model";
import { useNexusSnapshot } from "./hooks";
import { Identicon } from "./identicon";
import { harnessDescriptor, modelCatalogForHarness } from "./harnesses";
import {
  latestArtifactsFromStream,
  overlayLatestArtifacts,
} from "./liveArtifacts";

const MODEL_KEY = (agent: string) => `model:${agent}`;
type LifecycleVerb = "kill_agent" | "evict_agent" | "delete_agent";
const LIFECYCLE_REFRESH_ATTEMPTS = 5;
const LIFECYCLE_REFRESH_DELAY_MS = 200;

/** Live wire report > explicit operator selection > null. NO defaults —
 * null renders as "not reported", never as a confabulated model name. */
export function agentModel(
  ui: NexusUi,
  member: NexusMember | null,
  runtime?: NexusRuntime | null,
): string | null {
  if (!member) return null;
  const live = (runtime as { model?: string | null } | null | undefined)?.model;
  if (typeof live === "string" && live) return live;
  return ui.ctx.storage?.get<string | null>(MODEL_KEY(member.name), null) ?? null;
}

export function AgentBrief({
  ui,
  name,
  backLabel,
  onBack,
}: {
  ui: NexusUi;
  name: string;
  backLabel?: string;
  onBack?: () => void;
}) {
  const snapshot = useNexusSnapshot(ui.store);
  const member =
    snapshot.members.find((candidate) => candidate.name === name) ?? null;
  const identity = member ? memberIdentity(member) : name;
  const avatar = member
    ? avatarForMember(member, snapshot.avatars)
    : ({ kind: "identicon", identity, seed: identity } satisfies NexusAvatar);
  const [runtimes, setRuntimes] = useState<readonly NexusRuntime[] | null>(
    null,
  );
  const [model, setModel] = useState<string | null>(() =>
    agentModel(ui, member, null),
  );
  const readRuntimes = useCallback(async (): Promise<
    readonly NexusRuntime[]
  > => {
    try {
      const result = await ui.ctx.backend.invoke<{ runtimes: NexusRuntime[] }>(
        "agent_runtimes",
        { agentId: name },
      );
      return result.runtimes;
    } catch {
      return [];
    }
  }, [name, ui.ctx.backend]);

  useEffect(() => {
    let cancelled = false;
    setRuntimes(null);
    void readRuntimes().then((result) => {
      if (!cancelled) setRuntimes(result);
    });
    return () => {
      cancelled = true;
    };
  }, [readRuntimes]);

  const runtime =
    runtimes?.find((candidate) => isLivePresence(candidate.presence)) ??
    runtimes?.[0] ??
    null;

  useEffect(() => {
    const live = (runtime as { model?: string | null } | null)?.model;
    if (typeof live === "string" && live) setModel(live);
  }, [runtime]);

  const refreshAfterLifecycle = useCallback(
    async (verb: LifecycleVerb) => {
      await pollLifecycleProjection({
        ui,
        name,
        verb,
        beforeMember: member,
        beforeRuntimes: runtimes,
        readRuntimes,
        setRuntimes,
      });
    },
    [member, name, readRuntimes, runtimes, ui],
  );

  // The PACT recorder (plugin backend) keys each observed feed by the
  // observe target — the agent name — recorded into the plugin's OWN
  // sessions space (C23), read back through the plugin's OWN command.
  // Refetch signal: the recorder's commit event (events:pact — fires once
  // after a completed turn's canonical seal/save). Roster churn does not
  // reopen PACT; useSessionArtifacts retains the last good projection until
  // this canonical update arrives.
  const [pactCommits, setPactCommits] = useState(0);
  useEffect(() => {
    const events = ui.ctx.events;
    if (!events) return;
    return events.on("pact", (event) => {
      const session = (event as { session?: unknown } | null)?.session;
      if (session === name) setPactCommits((count) => count + 1);
    });
  }, [name, ui.ctx.events]);
  const fetchArtifacts = useCallback(
    async (query?: string) => {
      const args = query ? { name, query, limit: 200 } : { name, limit: 200 };
      const read = () =>
        ui.ctx.backend.invoke<{
          groups: readonly SessionArtifactGroup[];
          total: number;
        }>("session_artifacts", args);
      const result = await read();
      if (query) return result;
      const retained = result.groups.reduce(
        (count, group) => count + group.artifacts.length,
        0,
      );
      // A rolling backend/HMR handoff can return a total from the full PACT
      // selection with only the head group serialized. Never cache that torn
      // projection as if Earlier were empty; retry the same bounded read once.
      if (retained < Math.min(result.total, 200)) {
        const retry = await read();
        const retried = retry.groups.reduce(
          (count, group) => count + group.artifacts.length,
          0,
        );
        return retried >= retained ? retry : result;
      }
      return result;
    },
    [name, ui.ctx.backend],
  );
  const artifacts = useSessionArtifacts(name, {
    refresh: pactCommits,
    fetch: fetchArtifacts,
    cacheScope: ui.ctx.backend,
  });
  const liveArtifactRevision = useSyncExternalStore(
    ui.sessionStream.subscribe,
    () => ui.sessionStream.getArtifactRevision(name),
    () => ui.sessionStream.getArtifactRevision(name),
  );
  const openLiveArtifact = useCallback((path: string) => {
    requestPaneActivation(FILES_SURFACE_ID);
    requestExplorerFileOpen(path);
  }, []);
  const liveArtifactProjection = useMemo(() => {
    const stream = ui.sessionStream.getSnapshot(name);
    return {
      artifacts: latestArtifactsFromStream(
        [...stream.rows.values()],
        openLiveArtifact,
      ),
      turnActive: stream.turnActive,
    };
  }, [liveArtifactRevision, name, openLiveArtifact, ui.sessionStream]);

  const contract = useMemo(
    () =>
      buildAgentBriefContract({
        ui,
        name,
        member,
        runtime,
        runtimes,
        avatar,
        model,
        setModel,
        threads: snapshot.threads,
        artifacts,
        liveArtifacts: liveArtifactProjection.artifacts,
        turnActive: liveArtifactProjection.turnActive,
        refreshAfterLifecycle,
        onAttach: () => openAgentTerminal(ui, name),
      }),
    [
      artifacts,
      avatar,
      member,
      model,
      name,
      liveArtifactProjection,
      refreshAfterLifecycle,
      runtime,
      runtimes,
      snapshot.threads,
      ui,
    ],
  );

  return (
    <SessionBrief
      contract={contract}
      backLabel={backLabel}
      onBack={onBack}
      testId="nexus-agent-brief"
    />
  );
}

export function openAgentTerminal(ui: NexusUi, name: string): void {
  ui.ctx.terminal?.open(
    {
      endpoint: {
        providerId: "lens.plugins.nexus.terminal",
        endpointId: name,
        title: name,
        writable: true,
        // tmux-client semantics (Earl 2026-07-10): the pane being resized drives the
        // pty; the daemon broadcasts the new size so every other viewer stays a
        // coherent viewport instead of rendering a stale grid.
        resizePty: true,
      },
    },
    // SHARED TERMINAL (Earl 2026-07-11): the name carries the contract —
    // commands typed here explicitly run in the agent's context (claude:
    // `! <command>` executes in the agent's session/cwd and lands in its
    // context). Lens-owned; opens SPLIT so the session stays visible beside it.
    { title: `${name} — shared terminal`, placement: "split" },
  );
}

function buildAgentBriefContract({
  ui,
  name,
  member,
  runtime,
  runtimes,
  avatar,
  model,
  setModel,
  threads,
  artifacts,
  liveArtifacts,
  turnActive,
  refreshAfterLifecycle,
  onAttach,
}: {
  ui: NexusUi;
  name: string;
  member: NexusMember | null;
  runtime: NexusRuntime | null;
  runtimes: readonly NexusRuntime[] | null;
  avatar: NexusAvatar;
  model: string | null;
  setModel: (model: string) => void;
  threads: readonly NexusThread[];
  artifacts: EgregoreBriefArtifacts | null;
  liveArtifacts: readonly SessionBriefArtifact[];
  turnActive: boolean;
  refreshAfterLifecycle: (verb: LifecycleVerb) => Promise<void>;
  onAttach?: () => void;
}): SessionBriefContract {
  const harness = harnessKind(member?.agent);
  const descriptor = harnessDescriptor(harness);
  const presence = member?.presence ?? "offline";
  const live = isLivePresence(presence);
  const lastSeen = runtime?.lastHeartbeat ?? runtime?.startedAt ?? null;
  const joinedThreads = threads.filter((thread) =>
    thread.members.includes(name),
  );
  const cwd = runtime?.cwd ?? null;
  const capabilities = runtime?.capabilities ?? [];
  const runLifecycle = async (verb: LifecycleVerb) => {
    try {
      if (verb === "kill_agent") {
        await ui.killAgent(member?.agentId ?? name);
      } else {
        await ui.ctx.backend.invoke(verb, { name });
      }
      await refreshAfterLifecycle(verb);
    } catch (error) {
      ui.ctx.fail(`nexus.${verb}(${name})`, error);
      throw error;
    }
  };
  // C18 entry criteria (inert): attach is exposed only for PTY runtimes that
  // advertise it. It lives on the Lifecycle storage row (not section-level
  // actions) because DetailCardView renders card actions only for cards WITHOUT
  // storage, and the Runtime card has storage.
  const attachAction =
    runtime && runtimeCapabilities(runtime).includes("attach")
      ? {
          label: "Open terminal",
          tone: "normal" as const,
          run: onAttach ?? (() => undefined),
        }
      : null;

  return {
    hero: {
      name,
      avatar: {
        kind: "custom",
        key: avatar.identity,
        node: <Identicon name={avatar.seed} />,
      },
      status: {
        state: presence === "busy" ? "running" : live ? "online" : "offline",
        label:
          presence === "busy"
            ? "busy"
            : live
              ? "online"
              : `offline · ${relTime(lastSeen)}`,
      },
      // NO defaults: absent telemetry/selection renders as "not reported".
      // The switcher is only offered when a real catalog exists for the
      // harness — an unknown harness gets a plain label and no picker.
      model: {
        id: model ?? "not reported",
        ...(modelCatalogForHarness(harness).length > 0
          ? {
              options: modelCatalogForHarness(harness),
              onSwitch: async (next: string) => {
                await ui.ctx.storage?.set(MODEL_KEY(name), next);
                setModel(next);
              },
            }
          : {}),
      },
      project: projectFromCwd(cwd),
      worktree: worktreeFromCwd(cwd),
      provenance: {
        id: harness,
        logo: { kind: "text", value: harnessLogoText(harness) },
        // Unknown harness: surface the RAW agent string, never mask it
        // behind a generic "other" label.
        title: descriptor?.name ?? member?.agent ?? "unknown",
      },
    },
    // The gateway has no per-session context stats yet — report nothing.
    // Compact is a real verb (harness.compact), so the button stays.
    context: {
      compact: async () => {
        try {
          await ui.ctx.backend.invoke("compact", { name });
        } catch (error) {
          ui.ctx.fail(`nexus.compact(${name})`, error);
          throw error;
        }
      },
    },
    drilldown: {
      // Artifact feed = the plugin backend's PACT recording of this agent's
      // observed stream, projected through the SAME kernel command the
      // egregore brief uses (listSessionArtifacts).
      ...overlayLatestArtifacts(
        buildDrilldown(artifacts),
        liveArtifacts,
        turnActive,
      ),
      harnessLink: {
        label: `${descriptor?.name ?? harness} harness · status`,
        open: () =>
          ui.ctx.nav.openSurface(
            "nexus",
            { view: "harness-status", harness },
            { title: `${descriptor?.name ?? harness} harness` },
          ),
      },
      // currentWork is the roster's real activity line; the gateway does not
      // report when the turn started, so no elapsed clock.
      live:
        live && member?.currentWork ? { label: member.currentWork } : undefined,
    },
    tasks: {
      subagents: [],
      background: [],
    },
    session: [
      {
        kind: "chips",
        id: "tools",
        label: "Capabilities",
        items: capabilities.map((capability) => ({
          name: capability,
          on: true,
        })),
      },
      {
        kind: "chips",
        id: "threads",
        label: "Threads joined",
        items: joinedThreads.map((thread) => ({
          name: `#${thread.name}`,
          on: true,
        })),
      },
    ],
    details: [
      {
        id: "profile",
        title: "Profile",
        rows: [
          { label: "Model", value: model, mono: true },
          { label: "Role", value: member?.role ?? "unassigned" },
          { label: "Project", value: projectFromCwd(cwd) },
          {
            label: "Identity",
            value: member ? memberIdentity(member) : name,
            mono: true,
          },
          {
            label: "Worktrees",
            value: cwd ? `${worktreeFromCwd(cwd)} · current` : "—",
          },
        ],
      },
      {
        id: "runtime",
        title: "Runtime",
        rows: [
          {
            label: "Session",
            value: shortSession(member?.sessionId ?? ""),
            mono: true,
          },
          { label: "Transport", value: runtime?.transport ?? "—", mono: true },
          { label: "Harness", value: descriptor?.name ?? harness },
          { label: "Heartbeat", value: relTime(lastSeen) },
          { label: "Started", value: absTime(runtime?.startedAt) },
          { label: "Runtimes", value: runtimes ? runtimes.length : "…" },
        ],
        storage: [
          {
            label: "Folder",
            value: cwd ?? "—",
            mono: true,
          },
          {
            label: "Lifecycle",
            value:
              "session is durable — kill stops the process, evict also drops the runtime seat",
            actions: [
              ...(attachAction ? [attachAction] : []),
              {
                label: "Kill",
                tone: "warn",
                run: () => runLifecycle("kill_agent"),
              },
              {
                label: "Evict",
                tone: "danger",
                run: () => runLifecycle("evict_agent"),
              },
            ],
          },
        ],
      },
    ],
  };
}

async function pollLifecycleProjection({
  ui,
  name,
  verb,
  beforeMember,
  beforeRuntimes,
  readRuntimes,
  setRuntimes,
}: {
  ui: NexusUi;
  name: string;
  verb: LifecycleVerb;
  beforeMember: NexusMember | null;
  beforeRuntimes: readonly NexusRuntime[] | null;
  readRuntimes: () => Promise<readonly NexusRuntime[]>;
  setRuntimes: (runtimes: readonly NexusRuntime[]) => void;
}): Promise<void> {
  for (let attempt = 0; attempt < LIFECYCLE_REFRESH_ATTEMPTS; attempt += 1) {
    await ui.store.refresh();
    const nextRuntimes = await readRuntimes();
    setRuntimes(nextRuntimes);
    const nextMember =
      ui.store
        .getSnapshot()
        .members.find((candidate) => candidate.name === name) ?? null;
    if (
      lifecycleProjectionChanged({
        verb,
        beforeMember,
        nextMember,
        beforeRuntimes,
        nextRuntimes,
      })
    ) {
      return;
    }
    if (attempt < LIFECYCLE_REFRESH_ATTEMPTS - 1) {
      await delay(LIFECYCLE_REFRESH_DELAY_MS);
    }
  }
}

function lifecycleProjectionChanged({
  verb,
  beforeMember,
  nextMember,
  beforeRuntimes,
  nextRuntimes,
}: {
  verb: LifecycleVerb;
  beforeMember: NexusMember | null;
  nextMember: NexusMember | null;
  beforeRuntimes: readonly NexusRuntime[] | null;
  nextRuntimes: readonly NexusRuntime[];
}): boolean {
  if (verb === "delete_agent") return nextMember == null;
  if (beforeMember == null) return true;
  if (nextMember == null) return true;
  if (
    beforeMember.presence !== nextMember.presence ||
    beforeMember.sessionId !== nextMember.sessionId ||
    beforeMember.currentWork !== nextMember.currentWork
  ) {
    return true;
  }
  return runtimesChanged(beforeRuntimes, nextRuntimes);
}

function runtimesChanged(
  before: readonly NexusRuntime[] | null,
  after: readonly NexusRuntime[],
): boolean {
  if (before == null) return true;
  if (before.length !== after.length) return true;
  return after.some((runtime, index) => {
    const previous = before[index];
    return (
      previous?.runtimeId !== runtime.runtimeId ||
      previous?.agentId !== runtime.agentId ||
      previous?.presence !== runtime.presence ||
      previous?.lastHeartbeat !== runtime.lastHeartbeat
    );
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function projectFromCwd(cwd: string | null | undefined): string {
  if (!cwd) return "—";
  const parts = cwd.split("/").filter(Boolean);
  const projects = parts.lastIndexOf("Projects");
  if (projects >= 0 && parts[projects + 1]) return parts[projects + 1]!;
  return parts.at(-1) ?? "—";
}

function worktreeFromCwd(cwd: string | null | undefined): string {
  if (!cwd) return "—";
  return cwd.split("/").filter(Boolean).at(-1) ?? "—";
}

function harnessLogoText(harness: string): string {
  switch (harness) {
    case "claude":
      return "CL";
    case "codex":
      return "CX";
    case "opencode":
      return "OC";
    case "hermes":
      return "HE";
    default:
      return "NX";
  }
}

function relTime(ms: number | null | undefined): string {
  if (!ms) return "no activity yet";
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

function absTime(ms: number | null | undefined): string {
  if (!ms) return "—";
  return new Date(ms).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
