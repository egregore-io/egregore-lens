/**
 * Obsidian Deco Agent Brief (right rail): a column with every part of the brief at
 * the right edge, and beside it the open part, one shape with its button. It opens
 * on what goes on now. The column never scrolls.
 *
 * Strictly presentational: takes ONLY the chat identity (`target`) and
 * existing store handle (`ui`), reads all facts UP from shared per-kind
 * stores via `useAgentBrief`, `useAgentGrantsEntry`, and `useAgentAccountDetail`,
 * and invokes separated commands from `agentBriefCommands`.
 */

import { type ComponentPropsWithoutRef, type CSSProperties, forwardRef, Fragment, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowUpRight,
  Blocks,
  BookOpen,
  ChevronRight,
  Cpu,
  Gauge,
  GitMerge,
  KeyRound,
  LayoutGrid,
  MessageSquare,
  Presentation,
  RefreshCw,
  Search,
  Settings,
  ShieldCheck,
  Square,
  SquareTerminal,
  UserRound,
  Users,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useRoleAgentDriver } from "@/stores/roles";
import {
  Identicon,
  identiconMark,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/ui/design/primitives";
import type { AnalyticsWindow } from "@/runtime";
import { openAnalytics } from "@/ui/features/analytics/analyticsLink";
import {
  useAgentAccountDetail,
} from "./agentAccountStore";
import {
  compactBriefSession,
  openBriefConversation,
  openBriefFile,
  openBriefHarness,
  openBriefMcpAccess,
  openBriefMemory,
  openBriefOwnWindow,
  openBriefProfile,
  openBriefTerminal,
  runBriefLifecycle,
  stopBriefStep,
} from "./agentBriefCommands";
import {
  filterBriefTimeline,
  mapLegacyBriefTabToSubview,
  type AgentBriefSubview,
  type AgentBriefTimelineFilter,
} from "./agentBriefModel";
import { AgentBriefDirect } from "./AgentBriefDirect";
import {
  ago,
  BriefAccess,
  BriefEvents,
  BriefFact,
  BriefFiles,
  BriefHelpers,
  BriefMessages,
  BriefProviderWay,
  abilitiesInWords,
  ProviderIcon,
  dayAndClock,
  folderName,
} from "./AgentBriefParts";
import { AgentBriefUse, USE_RANGES } from "./AgentBriefUse";
import { BriefModelMenu } from "./BriefModelMenu";
import { AgentAccountSwitch } from "./AgentAccountSwitch";
import { FullnessWave } from "./FullnessWave";
import { grantsView, NEXUS_BUS } from "./agentProfileModel";
import {
  getAgentGrantsStore,
  makeAgentSessionStamp,
  useAgentGrantsEntry,
} from "./agentGrantsStore";
import type { AgentChatTarget, AgentHelperFact } from "./agentSessionFacts";
import {
  useAgentMemberAndRuntime,
} from "./agentSessionSelectors";
import {
  filterCardFiles,
  type CardFileFilter,
} from "./chatHeaderCardModel";
import { AgentProxyField } from "./components/AccountSignIn";
import { useAgentAutoApprove, type AutoApproveScope } from "./components/AgentAutoApprove";
import { toolTitle } from "./components/profile/profileModel";
import { AgentFace } from "./components/agentShared";
import { shortSession, type NexusMember } from "./model";
import { avatarForMember } from "./store";
import type { NexusUi } from "./runtime";
import { useAgentBrief } from "./useAgentBrief";
import "./agentBriefRail.css";

export type AgentBriefRailProps = {
  ui: NexusUi;
  target: AgentChatTarget;
  isPinned?: boolean;
  initialTab?: unknown;
  backLabel?: string;
  onBack?: () => void;
};

const FILE_FILTER_OPTIONS: readonly Readonly<{ id: CardFileFilter; label: string }>[] = [
  { id: "all", label: "All" },
  { id: "created", label: "Made" },
  { id: "edited", label: "Changed" },
  { id: "read", label: "Read" },
];

const NO_HELPERS: readonly AgentHelperFact[] = [];

const TIMELINE_FILTERS: readonly Readonly<{ id: AgentBriefTimelineFilter; label: string }>[] = [
  { id: "all", label: "All" },
  { id: "you", label: "You" },
  { id: "files", label: "Files" },
  { id: "others", label: "Others" },
];

const SUBVIEW_TITLES: Readonly<Record<Exclude<AgentBriefSubview, null>, string>> = {
  files: "Files",
  msgs: "From others",
  help: "Helping it",
  skills: "Skills",
  tools: "Tools",
  mcps: "MCPs",
  line: "What happened",
  access: "What it may touch",
  use: "Use",
  ses: "This session",
  ctl: "Controls",
};

type BriefPart = Readonly<{
  id: AgentBriefSubview;
  label: string;
  icon: LucideIcon;
  count?: number;
  attention?: boolean;
  startsGroup?: boolean;
}>;

const BriefControl = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<"button"> & {
  icon: LucideIcon;
  name: string;
  says: string;
  danger?: boolean;
}>(function BriefControl({ icon: Icon, name, says, danger, ...button }, ref) {
  return (
    <button {...button} ref={ref} type="button" className="nx-brief-control" data-danger={danger ? "true" : undefined}>
      <Icon aria-hidden="true" />
      <span>
        <b>{name}</b>
        <small>{says}</small>
      </span>
    </button>
  );
});

/** Asks once more, right at the button that was pressed. */
function BriefConfirm({ sure, danger, onSure, children }: {
  sure: string;
  danger?: boolean;
  onSure: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent className="nx-brief-menu" side="bottom" align="end" sideOffset={6}>
        <button
          type="button"
          className="nx-brief-menu-item"
          data-tone={danger ? "danger" : undefined}
          onClick={() => {
            setOpen(false);
            onSure();
          }}
        >
          {sure}
        </button>
      </PopoverContent>
    </Popover>
  );
}

/** A small value that opens its choices. */
function BriefChoiceTile({ ui, member, choose, label, value }: {
  ui: NexusUi;
  member: NexusMember | null;
  choose: "model" | "effort";
  label: string;
  value: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="nx-brief-tile" disabled={!member?.sessionId}>
          <span className="nx-brief-tile-label">{label}</span>
          <b className="nx-brief-tile-value"><span>{value}</span></b>
        </button>
      </PopoverTrigger>
      <PopoverContent className="nx-brief-menu" side="bottom" align="start" sideOffset={6}>
        {open && member ? <BriefModelMenu ui={ui} member={member} choose={choose} onClose={() => setOpen(false)} /> : null}
      </PopoverContent>
    </Popover>
  );
}

export function AgentBriefRail({
  ui,
  target,
  isPinned = false,
  initialTab,
  backLabel,
  onBack,
}: AgentBriefRailProps) {
  const brief = useAgentBrief(ui, target, { isPinned });
  const {
    agent,
    context,
    files,
    helpers,
    inbox,
    timeline,
    sessionMeta,
    summary,
  } = brief;

  const { snapshot, member, offline } = useAgentMemberAndRuntime(ui, target);
  const driver = useRoleAgentDriver();

  const [subview, setSubview] = useState<AgentBriefSubview>(() =>
    mapLegacyBriefTabToSubview(initialTab),
  );
  const [query, setQuery] = useState("");
  const [fileFilter, setFileFilter] = useState<CardFileFilter>("all");
  const [useRange, setUseRange] = useState<AnalyticsWindow>("24h");
  const [timelineFilter, setTimelineFilter] = useState<AgentBriefTimelineFilter>("all");
  const [compactOpen, setCompactOpen] = useState(false);
  const [asksOpen, setAsksOpen] = useState(false);
  const [switchingAccount, setSwitchingAccount] = useState(false);
  /** Another account was chosen here, for the session that was running then. */
  const [accountChangedFor, setAccountChangedFor] = useState<string | null>(null);
  const [stopOpen, setStopOpen] = useState(false);
  const [copiedSession, setCopiedSession] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    setSubview(mapLegacyBriefTabToSubview(initialTab));
    setQuery("");
    setFileFilter("all");
    setTimelineFilter("all");
  }, [target.laneKey, initialTab]);

  useEffect(() => {
    if (!subview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        setSubview(null);
        setQuery("");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [subview]);

  const resolvedTarget = useMemo<AgentChatTarget>(
    () => ({
      laneKey: target.laneKey,
      agentId: agent.agentId,
      sessionId: agent.sessionId,
      node: agent.node,
      name: agent.name,
      gatewayUrl: snapshot?.status?.gatewayUrl ?? target.gatewayUrl ?? null,
    }),
    [
      target.laneKey,
      agent.agentId,
      agent.sessionId,
      agent.node,
      agent.name,
      snapshot?.status?.gatewayUrl,
      target.gatewayUrl,
    ],
  );

  const permissionScope = useMemo<AutoApproveScope | null>(() => {
    if (!resolvedTarget.gatewayUrl || !resolvedTarget.agentId || !resolvedTarget.sessionId) {
      return null;
    }
    return {
      gatewayUrl: resolvedTarget.gatewayUrl,
      agentId: resolvedTarget.agentId,
      sessionId: resolvedTarget.sessionId,
      ...(resolvedTarget.node ? { node: resolvedTarget.node } : {}),
    };
  }, [
    resolvedTarget.gatewayUrl,
    resolvedTarget.agentId,
    resolvedTarget.sessionId,
    resolvedTarget.node,
  ]);

  const autoApprove = useAgentAutoApprove(ui.ctx, permissionScope);

  const grantsEntry = useAgentGrantsEntry(ui, {
    agentId: agent.agentId,
    harness: sessionMeta.harness,
    cwd: sessionMeta.cwd,
    remote: agent.remote,
    sessionId: agent.sessionId,
    startedAt: sessionMeta.startedAt,
  });

  const accountDetail = useAgentAccountDetail(ui, agent.agentId, sessionMeta.harness, {
    remote: agent.remote,
    stale: summary.staleReadings,
  });

  const openSubview = (next: AgentBriefSubview) => {
    setSubview(next);
    setQuery("");
  };

  const partsRef = useRef<HTMLDivElement>(null);
  // The open part and its button are one shape: the tab stands where the button stands.
  useLayoutEffect(() => {
    const box = partsRef.current;
    const column = box?.querySelector<HTMLElement>(".nx-brief-column");
    if (!box || !column) return;
    const place = () => {
      const button = column.querySelector<HTMLElement>('[aria-pressed="true"]');
      if (!button) return;
      box.style.setProperty("--nx-brief-tab-top", `${button.offsetTop}px`);
      box.style.setProperty("--nx-brief-tab-height", `${button.offsetHeight}px`);
    };
    place();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(place);
    sizes.observe(column);
    return () => sizes.disconnect();
  }, [subview]);

  const agentColor = useMemo(
    () => identiconMark(agent.avatarSeed).color,
    [agent.avatarSeed],
  );
  const railStyle = useMemo(
    () => ({ "--nx-brief-agent-color": agentColor }) as CSSProperties,
    [agentColor],
  );

  const sessionStamp = makeAgentSessionStamp(agent.sessionId, sessionMeta.startedAt);
  const normalizedQuery = query.trim().toLowerCase();

  const filteredFiles = useMemo(
    () => (subview === "files" ? filterCardFiles(files, query, fileFilter) : []),
    [subview, files, query, fileFilter],
  );

  const filteredTimeline = useMemo(
    () =>
      subview === "line" ? [...filterBriefTimeline(timeline, timelineFilter)].reverse() : [],
    [subview, timeline, timelineFilter],
  );

  const inboxItems = useMemo(() => {
    if (subview !== "msgs") return [];
    return timeline
      .filter((event) => event.kind === "message")
      .slice()
      .reverse();
  }, [subview, timeline]);

  const faceOf = useCallback((name: string) => {
    const known = snapshot?.members?.find((candidate) => candidate.name === name);
    return known && snapshot?.avatars ? avatarForMember(known, snapshot.avatars).seed : name;
  }, [snapshot?.members, snapshot?.avatars]);
  const lastSender = useMemo(() => {
    const actor = timeline.filter((event) => event.kind === "message").pop()?.actor;
    return actor ? faceOf(actor) : null;
  }, [timeline, faceOf]);
  /** The person's last words began the present step. */
  const stepBegan = useMemo(() => timeline.filter((event) => event.kind === "you").pop()?.when ?? 0, [timeline]);

  const skillRows = useMemo(() => {
    if (subview !== "skills" || !grantsEntry.library || !agent.agentId) {
      return { own: [], always: [], available: [] };
    }
    const view = grantsView(
      grantsEntry.library,
      grantsEntry.config,
      agent.agentId,
      grantsEntry.hubEffective,
      grantsEntry.toolRequirements,
    );
    const own: Array<{ name: string; description: string; locked: boolean; enabled: boolean }> = [];
    const always: Array<{ name: string; description: string; locked: boolean; enabled: boolean }> = [];
    const available: Array<{ name: string; description: string; locked: boolean; enabled: boolean }> = [];
    for (const skill of view.skills) {
      if (
        normalizedQuery &&
        !`${skill.name} ${skill.description}`.toLowerCase().includes(normalizedQuery)
      ) {
        continue;
      }
      const item = {
        name: skill.name,
        description: skill.description,
        locked: skill.locked,
        enabled: skill.on,
      };
      if (skill.locked) always.push(item);
      else if (skill.on) own.push(item);
      else if (normalizedQuery) available.push(item);
    }
    return { own, always, available: available.slice(0, 30) };
  }, [
    subview,
    grantsEntry.library,
    grantsEntry.config,
    grantsEntry.hubEffective,
    grantsEntry.toolRequirements,
    agent.agentId,
    normalizedQuery,
  ]);

  const handleToggleSkill = async (skillName: string, nextEnabled: boolean) => {
    if (!agent.agentId || grantsEntry.summary.readOnly) return;
    setBusyKey(`skill:${skillName}`);
    try {
      const store = getAgentGrantsStore(ui, driver);
      await store.writeSkillScope(
        agent.agentId,
        {
          scope: `agent:${agent.agentId}`,
          skills: { [skillName]: { enabled: nextEnabled } },
        },
        sessionStamp,
      );
    } catch (error) {
      ui.ctx?.fail?.("nexus.set_agent_skill", error);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleMcp = async (targetName: string, nextAllow: boolean) => {
    if (!agent.agentId || grantsEntry.summary.hubReadOnly) return;
    setBusyKey(`mcp:${targetName}`);
    try {
      const store = getAgentGrantsStore(ui, driver);
      await store.writeMcpGrant(agent.agentId, targetName, nextAllow ? "allow" : "deny");
    } catch (error) {
      ui.ctx?.fail?.("nexus.set_mcp_grant", error);
    } finally {
      setBusyKey(null);
    }
  };

  const handleCompact = async () => {
    setCompactOpen(false);
    try {
      await compactBriefSession(ui, resolvedTarget);
    } catch (error) {
      ui.ctx?.fail?.("nexus.compact_session", error);
    }
  };

  const handleStopStep = async () => {
    try {
      await stopBriefStep(ui, resolvedTarget);
    } catch (error) {
      ui.ctx?.fail?.("nexus.interrupt_session", error);
    }
  };

  const lifecycle = async (action: "restart" | "stop" | "resume") => {
    try {
      await runBriefLifecycle(ui, resolvedTarget, action);
    } catch (error) {
      ui.ctx?.fail?.(`nexus.agent_${action}`, error);
    }
  };
  const restartButton = (
    <BriefConfirm sure="Restart now" onSure={() => void lifecycle("restart")}>
      <button type="button" className="nx-brief-notice-btn">Restart</button>
    </BriefConfirm>
  );

  const handleCopySessionId = () => {
    if (!agent.sessionId) return;
    void navigator.clipboard?.writeText(agent.sessionId).then(
      () => {
        setCopiedSession(true);
        window.setTimeout(() => setCopiedSession(false), 1200);
      },
      () => undefined,
    );
  };

  const renderContextMeter = () => {
    const observed = context.kind === "observed";
    const meterLabel = observed
      ? `${context.usedPercent}% full`
      : context.kind === "offline"
        ? "Offline"
        : "Not reported";
    return (
      <div
        className="nx-brief-meter"
        data-warning={observed && context.warning ? "true" : undefined}
      >
        <p className="nx-brief-meter-head">
          {observed ? (
            <>
              <b className="nx-brief-meter-value">{context.usedPercent}%</b>
              <span>full</span>
            </>
          ) : (
            <>
              <b className="nx-brief-meter-value">{meterLabel}</b>
              <span>How full</span>
            </>
          )}
          <Popover open={compactOpen} onOpenChange={setCompactOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="nx-brief-compact-btn"
                disabled={!summary.compact.available || summary.compact.busy}
              >
                {summary.compact.label}
              </button>
            </PopoverTrigger>
            <PopoverContent className="nx-brief-menu" side="bottom" align="end" sideOffset={6}>
              <button
                type="button"
                className="nx-brief-menu-item"
                onClick={() => void handleCompact()}
              >
                Yes, sum up and go on
              </button>
            </PopoverContent>
          </Popover>
        </p>
        <FullnessWave usedPercent={observed ? context.usedPercent : null} label={meterLabel} />
      </div>
    );
  };

  const abilities = abilitiesInWords(sessionMeta.capabilities);
  const nowRows = summary.liveRows.filter((row) => row.id !== "files");
  const grantsReady = grantsEntry.status === "ready";
  const parts: readonly BriefPart[] = [
    { id: null, label: "Now", icon: Gauge },
    { id: "line", label: "Events", icon: GitMerge },
    { id: "help", label: "Helpers", icon: Users, count: agent.offline ? 0 : helpers.length },
    { id: "files", label: "Files", icon: LayoutGrid, count: files.length },
    { id: "msgs", label: "Others", icon: UserRound, count: inbox.count },
    { id: "skills", label: "Skills", icon: BookOpen, count: grantsReady ? grantsEntry.summary.skillsCount : 0, startsGroup: true },
    { id: "tools", label: "Tools", icon: Wrench, count: grantsReady ? grantsEntry.summary.toolsCount : 0 },
    {
      id: "mcps",
      label: "MCPs",
      icon: Blocks,
      count: grantsReady ? grantsEntry.summary.mcpsCount : 0,
      attention: grantsReady && grantsEntry.summary.attentionMcpsCount > 0,
    },
    { id: "access", label: "Access", icon: ShieldCheck },
    { id: "use", label: "Use", icon: Cpu, startsGroup: true },
    { id: "ses", label: "Session", icon: Presentation },
    { id: "ctl", label: "Controls", icon: Settings },
  ];

  const showStopButton =
    sessionMeta.canEnd || (sessionMeta.canStop && agent.status.tone === "working");

  const partLead =
    subview === "files" ? (
      <>
        <label className="nx-brief-find">
          <Search aria-hidden="true" />
          <input
            type="text"
            placeholder="Find a file"
            aria-label="Find a file"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div className="nx-brief-segmented" role="group" aria-label="Filter files">
          {FILE_FILTER_OPTIONS.map((option) => (
            <button
              key={option.id}
              type="button"
              aria-pressed={fileFilter === option.id}
              onClick={() => setFileFilter(option.id)}
            >
              {option.label}
            </button>
          ))}
        </div>
      </>
    ) : subview === "line" ? (
      <div className="nx-brief-segmented" role="group" aria-label="Filter timeline">
        {TIMELINE_FILTERS.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={timelineFilter === option.id}
            onClick={() => setTimelineFilter(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>
    ) : subview === "skills" ? (
      <label className="nx-brief-find">
        <Search aria-hidden="true" />
        <input
          type="text"
          placeholder={
            grantsEntry.summary.totalSkillsCount > 0
              ? `Find among all ${grantsEntry.summary.totalSkillsCount}`
              : "Find a skill"
          }
          aria-label="Find a skill"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
    ) : subview === "tools" ? (
      <label className="nx-brief-find">
        <Search aria-hidden="true" />
        <input
          type="text"
          placeholder={
            grantsEntry.summary.totalToolsCount > 0
              ? `Find among all ${grantsEntry.summary.totalToolsCount}`
              : "Find a tool"
          }
          aria-label="Find a tool"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
    ) : subview === "use" ? (
      <div className="nx-brief-segmented" role="group" aria-label="Days">
        {USE_RANGES.map((option) => (
          <button
            key={option.id}
            type="button"
            aria-pressed={useRange === option.id}
            onClick={() => setUseRange(option.id)}
          >
            {option.label}
          </button>
        ))}
      </div>
    ) : null;
  const partFoot =
    subview === "use" && agent.agentId ? (
      <button type="button" className="nx-brief-full-btn"
        onClick={() => openAnalytics({ tab: "overview", agentId: agent.agentId!, agentName: member?.name ?? agent.name })}>
        Everything it used
      </button>
    ) : subview === "skills" && agent.canOpenProfile ? (
      <button
        type="button"
        className="nx-brief-full-btn"
        onClick={() => openBriefProfile(ui, resolvedTarget, { tab: "skills", from: "brief" })}
      >
        All skills, by pack
      </button>
    ) : subview === "tools" && grantsEntry.hubEffective ? (
      <button
        type="button"
        className="nx-brief-full-btn"
        onClick={() =>
          agent.canOpenProfile
            ? openBriefProfile(ui, resolvedTarget, { tab: "tools", from: "brief" })
            : openBriefMcpAccess(ui, resolvedTarget, "by-tool")
        }
      >
        All tools, by MCP
      </button>
    ) : subview === "mcps" && grantsEntry.hubEffective ? (
      <button
        type="button"
        className="nx-brief-full-btn"
        onClick={() =>
          agent.canOpenProfile
            ? openBriefProfile(ui, resolvedTarget, { tab: "tools", from: "brief" })
            : openBriefMcpAccess(ui, resolvedTarget, "by-agent")
        }
      >
        All MCPs
      </button>
    ) : null;

  return (
    <aside
      className="nx-brief-rail"
      style={railStyle}
      aria-label="Agent brief"
      data-testid="nexus-agent-brief"
      data-state={agent.status.tone}
    >
      <div>
        {onBack ? (
          <div className="nx-brief-back-bar">
            <button type="button" className="nx-brief-back" onClick={onBack}>
              <ArrowLeft aria-hidden="true" />
              {backLabel ?? "Back"}
            </button>
          </div>
        ) : null}
        <header className="nx-brief-head">
          <div className="nx-brief-avatar-slot">
            {snapshot ? (
              <AgentFace
                ui={ui}
                snapshot={snapshot}
                member={member}
                fallbackSeed={agent.avatarSeed}
              />
            ) : (
              <Identicon seed={agent.avatarSeed} className="nx-brief-avatar" />
            )}
          </div>
          <div className="nx-brief-identity">
            <button
              type="button"
              className="nx-brief-name"
              disabled={!agent.canOpenProfile}
              title="Open the agent page"
              onClick={() => openBriefProfile(ui, resolvedTarget)}
            >
              <span>{agent.name}</span>
              <ChevronRight aria-hidden="true" />
            </button>
            <span className="nx-brief-status" data-tone={agent.status.tone}>
              <i className="nx-brief-status-dot" aria-hidden="true" />
              {summary.statusLine}
            </span>
            <small className="nx-brief-subtitle">{summary.subtitleLine}</small>
          </div>
        </header>
      </div>

      <div className="nx-brief-actions">
        <button
          type="button"
          className="nx-brief-action-btn"
          onClick={() => openBriefConversation(ui, resolvedTarget)}
        >
          Message
        </button>
        <button
          type="button"
          className="nx-brief-action-btn"
          disabled={!agent.canOpenProfile}
          onClick={() => openBriefProfile(ui, resolvedTarget)}
        >
          Agent page
        </button>
        <button
          type="button"
          className="nx-brief-action-btn"
          disabled={!agent.canOpenProfile || agent.remote}
          onClick={() => openBriefMemory(ui, resolvedTarget)}
        >
          Memory
        </button>
        {showStopButton ? (
          <Popover open={stopOpen} onOpenChange={setStopOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className="nx-brief-action-btn is-icon"
                aria-label="Stop"
                title="Stop"
              >
                <Square aria-hidden="true" />
              </button>
            </PopoverTrigger>
            <PopoverContent className="nx-brief-menu" side="bottom" align="end" sideOffset={6}>
              <button
                type="button"
                className="nx-brief-menu-item"
                onClick={() => {
                  setStopOpen(false);
                  void handleStopStep();
                }}
              >
                Stop this step
              </button>
              {sessionMeta.canEnd ? (
                <button
                  type="button"
                  className="nx-brief-menu-item"
                  data-tone="danger"
                  onClick={() => {
                    setStopOpen(false);
                    void lifecycle("stop");
                  }}
                >
                  End its process
                </button>
              ) : null}
            </PopoverContent>
          </Popover>
        ) : null}
      </div>

      <div className="nx-brief-parts" ref={partsRef} data-first={subview === null ? "true" : undefined}>
      <i className="nx-brief-tab" aria-hidden="true" />

      {!subview ? (
      <div
        className="nx-brief-body"
        data-stale={summary.staleReadings ? "true" : undefined}
      >
        <div className="nx-brief-main">
          {!summary.showPermissionBanner && summary.headline ? (
            <p className="nx-brief-headline">{summary.headline}</p>
          ) : null}

          {summary.showPermissionBanner && summary.activePermission ? (
            <div className="nx-brief-notice" role="status">
              <p>{summary.activePermission.summary}</p>
              <button
                type="button"
                className="nx-brief-notice-btn"
                onClick={() => openBriefConversation(ui, resolvedTarget)}
              >
                Open chat
              </button>
            </div>
          ) : summary.showSignInNotice ? (
            <div className="nx-brief-notice" role="status">
              <p>Its sign-in has run out.</p>
              {sessionMeta.canOpenTerminal ? (
                <button
                  type="button"
                  className="nx-brief-notice-btn"
                  onClick={() => openBriefTerminal(ui, resolvedTarget)}
                >
                  Sign in
                </button>
              ) : null}
            </div>
          ) : null}

          {renderContextMeter()}

          <div className="nx-brief-tiles">
            <BriefChoiceTile ui={ui} member={offline ? null : member} choose="model" label="Model" value={summary.tiles.modelValue} />
            <BriefChoiceTile ui={ui} member={offline ? null : member} choose="effort" label="Thinks" value={summary.tiles.thinksValue} />
            <Popover open={asksOpen} onOpenChange={setAsksOpen}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  className="nx-brief-tile"
                  disabled={
                    !permissionScope ||
                    autoApprove.setting == null ||
                    summary.staleReadings
                  }
                >
                  <span className="nx-brief-tile-label">Asks</span>
                  <b className="nx-brief-tile-value">
                    <span>{summary.tiles.asksValue}</span>
                  </b>
                </button>
              </PopoverTrigger>
              <PopoverContent className="nx-brief-menu" side="bottom" align="end" sideOffset={6}>
                <button
                  type="button"
                  className="nx-brief-menu-item"
                  data-active={autoApprove.setting?.enabled === false ? "true" : undefined}
                  onClick={() => {
                    setAsksOpen(false);
                    autoApprove.set(false);
                  }}
                >
                  Ask me first
                  {autoApprove.setting?.enabled === false ? <small>now</small> : null}
                </button>
                <button
                  type="button"
                  className="nx-brief-menu-item"
                  data-active={autoApprove.setting?.enabled === true ? "true" : undefined}
                  onClick={() => {
                    setAsksOpen(false);
                    autoApprove.set(true);
                  }}
                >
                  Never ask
                  {autoApprove.setting?.enabled === true ? <small>now</small> : null}
                </button>
              </PopoverContent>
            </Popover>
          </div>

          {summary.showNextBootNotice ? (
            <div className="nx-brief-notice" role="status">
              <p>Skills count from its next start.</p>
              {!offline && !agent.remote ? restartButton : null}
            </div>
          ) : null}

          <div className="nx-brief-rows">
              <button
                type="button"
                className="nx-brief-row"
                data-note={summary.account.nextStart ? "true" : undefined}
                onClick={() => (member?.agentId && !agent.remote ? setSwitchingAccount(true) : openSubview("use"))}
              >
                <KeyRound aria-hidden="true" />
                <span className="nx-brief-row-label">Account</span>
                <small className="nx-brief-row-meta" title={summary.account.text}>
                  {summary.account.text}
                  {summary.account.nextStart ? <em>{summary.account.nextStart}</em> : null}
                </small>
                <ChevronRight aria-hidden="true" />
              </button>
              {summary.happenedDetail ? (
                <button type="button" className="nx-brief-row" onClick={() => openSubview("line")}>
                  <GitMerge aria-hidden="true" />
                  <span className="nx-brief-row-label">What happened</span>
                  <small className="nx-brief-row-meta">{summary.happenedDetail}</small>
                  <ChevronRight aria-hidden="true" />
                </button>
              ) : null}
              {nowRows.map((row) => (
                <button
                  key={row.id}
                  type="button"
                  className="nx-brief-row"
                  onClick={() => openSubview(row.id)}
                >
                  {row.id === "help" ? (
                    <i className="nx-brief-pulse-dot" aria-hidden="true" />
                  ) : lastSender ? (
                    <Identicon seed={lastSender} className="nx-brief-row-face" />
                  ) : (
                    <MessageSquare aria-hidden="true" />
                  )}
                  <span className="nx-brief-row-label">{row.label}</span>
                  <small className="nx-brief-row-meta">{row.detail}</small>
                  <ChevronRight aria-hidden="true" />
                </button>
              ))}
          </div>
        </div>
      </div>
      ) : (
        <div className="nx-brief-subview" data-subview={subview}>
          <h2 className="nx-brief-part-title">{SUBVIEW_TITLES[subview]}</h2>
          {partLead}
          <div className="nx-brief-list" key={subview}>
          {subview === "files" ? (
            <>
              <BriefFiles
                files={filteredFiles}
                stepBegan={stepBegan}
                none={files.length === 0 ? "No files yet." : "No file fits."}
                onOpen={openBriefFile}
              />
            </>
          ) : subview === "msgs" ? (
            <>
              <BriefMessages
                messages={inboxItems}
                faceOf={faceOf}
                none={inbox.count > 0 && inbox.preview ? inbox.preview : "Nothing reached this session yet."}
              />
              <AgentBriefDirect ui={ui} name={member?.name ?? agent.name} faceOf={faceOf}
                live={Boolean(member) && !offline && !agent.remote && snapshot?.status?.connected === true} gatewayUrl={snapshot?.status?.gatewayUrl ?? null} />
            </>
          ) : subview === "help" ? (
            <>
              {helpers.length > 0 ? (
                <BriefHelpers helpers={helpers} />
              ) : (
                <p className="nx-brief-note">Nobody is helping it right now.</p>
              )}
              <p className="nx-brief-note">They end by themselves when they are done.</p>
            </>
          ) : subview === "skills" ? (
            <>
              {summary.showNextBootNotice ? (
                <div className="nx-brief-notice" role="status">
                  <p>Skills count from its next start.</p>
                  {!offline && !agent.remote ? restartButton : null}
                </div>
              ) : null}
              {grantsEntry.status === "loading" ? (
                <p className="nx-brief-note">Loading skills…</p>
              ) : grantsEntry.status !== "ready" || !grantsEntry.library ? (
                <p className="nx-brief-note">Skills are not available right now.</p>
              ) : (
                <>
                  {skillRows.own.length > 0 ? (
                    <>
                      <h3 className="nx-brief-group-title">
                        Its own <span>{skillRows.own.length}</span>
                      </h3>
                      {skillRows.own.map((skill) => (
                        <div key={skill.name} className="nx-brief-item" data-on="true">
                          <button
                            type="button"
                            className="nx-brief-item-main"
                            disabled={!agent.canOpenProfile}
                            onClick={() => openBriefProfile(ui, resolvedTarget, { tab: "skills", item: `skill:${skill.name}`, from: "brief" })}
                          >
                            <b>{skill.name}</b>
                            {skill.description ? <small>{skill.description}</small> : null}
                          </button>
                          <label className="nx-brief-switch">
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={skill.name}
                              checked={skill.enabled}
                              disabled={grantsEntry.summary.readOnly || busyKey === `skill:${skill.name}`}
                              onChange={(event) =>
                                void handleToggleSkill(skill.name, event.target.checked)
                              }
                            />
                            <i className="nx-brief-switch-track" aria-hidden="true" />
                          </label>
                        </div>
                      ))}
                    </>
                  ) : null}
                  {skillRows.always.length > 0 ? (
                    <>
                      <h3 className="nx-brief-group-title">
                        Every agent has <span>{skillRows.always.length}</span>
                      </h3>
                      {skillRows.always.map((skill) => (
                        <div key={skill.name} className="nx-brief-item" data-on="true">
                          <button type="button" className="nx-brief-item-main" disabled>
                            <b>{skill.name}</b>
                            {skill.description ? <small>{skill.description}</small> : null}
                          </button>
                          <small className="nx-brief-always">always</small>
                        </div>
                      ))}
                    </>
                  ) : null}
                  {skillRows.available.length > 0 ? (
                    <>
                      <h3 className="nx-brief-group-title">
                        Could be added <span>{skillRows.available.length}</span>
                      </h3>
                      {skillRows.available.map((skill) => (
                        <div key={skill.name} className="nx-brief-item" data-on="false">
                          <button
                            type="button"
                            className="nx-brief-item-main"
                            disabled={!agent.canOpenProfile}
                            onClick={() => openBriefProfile(ui, resolvedTarget, { tab: "skills", item: `skill:${skill.name}`, from: "brief" })}
                          >
                            <b>{skill.name}</b>
                            {skill.description ? <small>{skill.description}</small> : null}
                          </button>
                          <label className="nx-brief-switch">
                            <input
                              type="checkbox"
                              role="switch"
                              aria-label={skill.name}
                              checked={false}
                              disabled={grantsEntry.summary.readOnly || busyKey === `skill:${skill.name}`}
                              onChange={(event) =>
                                void handleToggleSkill(skill.name, event.target.checked)
                              }
                            />
                            <i className="nx-brief-switch-track" aria-hidden="true" />
                          </label>
                        </div>
                      ))}
                    </>
                  ) : null}
                  {skillRows.own.length + skillRows.always.length + skillRows.available.length ===
                  0 ? (
                    <p className="nx-brief-note">Nothing found.</p>
                  ) : null}
                </>
              )}
            </>
          ) : subview === "tools" ? (
            <>
              {grantsEntry.status === "loading" ? (
                <p className="nx-brief-note">Loading tools…</p>
              ) : !grantsEntry.hubEffective ? (
                <p className="nx-brief-note">Tools are not available right now.</p>
              ) : (
                <>
                  {grantsEntry.hubEffective.providers.map((provider) => {
                    const matchedTools = provider.tools.filter((tool) => {
                      const matchesQuery =
                        !normalizedQuery ||
                        `${tool.toolId} ${toolTitle(tool.toolId)} ${tool.wireName} ${provider.displayName}`
                          .toLowerCase()
                          .includes(normalizedQuery);
                      return matchesQuery && (Boolean(normalizedQuery) || tool.allowed);
                    });
                    if (matchedTools.length === 0) return null;
                    const allowedInProvider = provider.tools.filter((t) => t.allowed).length;
                    return (
                      <div key={provider.providerId}>
                        <h3 className="nx-brief-group-title">
                          {provider.displayName}{" "}
                          <span>
                            {allowedInProvider} of {provider.tools.length}
                          </span>
                        </h3>
                        {matchedTools.slice(0, 40).map((tool) => (
                          <div
                            key={tool.wireName}
                            className="nx-brief-item"
                            data-on={tool.allowed ? "true" : "false"}
                          >
                            <button
                              type="button"
                              className="nx-brief-item-main"
                              onClick={() =>
                                agent.canOpenProfile
                                  ? openBriefProfile(ui, resolvedTarget, {
                                      tab: "tools",
                                      group: provider.providerId,
                                      item: `tool:${provider.providerId}/${tool.toolId}`,
                                      from: "brief",
                                    })
                                  : openBriefMcpAccess(ui, resolvedTarget, "by-tool")
                              }
                            >
                              <b>{toolTitle(tool.toolId)}</b>
                            </button>
                            {provider.providerId === NEXUS_BUS ? <small className="nx-brief-always">always</small> : (
                            <label className="nx-brief-switch">
                              <input
                                type="checkbox"
                                role="switch"
                                aria-label={toolTitle(tool.toolId)}
                                checked={tool.allowed}
                                disabled={
                                  grantsEntry.summary.hubReadOnly ||
                                  tool.canGrantForAgent === false ||
                                  busyKey === `mcp:${tool.wireName}`
                                }
                                onChange={(event) =>
                                  void handleToggleMcp(tool.wireName, event.target.checked)
                                }
                              />
                              <i className="nx-brief-switch-track" aria-hidden="true" />
                            </label>
                            )}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                  <p className="nx-brief-note">Counts at once.</p>
                </>
              )}
            </>
          ) : subview === "mcps" ? (
            grantsEntry.status === "loading" ? (
              <p className="nx-brief-note">Loading MCPs…</p>
            ) : !grantsEntry.hubEffective ? (
              <p className="nx-brief-note">MCPs are not available right now.</p>
            ) : (
              <>
                {grantsEntry.hubEffective.providers.map((provider) => {
                  const allowedCount = provider.tools.filter((t) => t.allowed).length;
                  const active = provider.allowed && allowedCount > 0;
                  return (
                    <div
                      key={provider.providerId}
                      className="nx-brief-item"
                      data-on={active ? "true" : "false"}
                    >
                      <button
                        type="button"
                        className="nx-brief-item-main"
                        onClick={() =>
                          agent.canOpenProfile
                            ? openBriefProfile(ui, resolvedTarget, {
                                tab: "tools",
                                group: provider.providerId,
                                from: "brief",
                              })
                            : openBriefMcpAccess(ui, resolvedTarget, "by-agent")
                        }
                      >
                        <ProviderIcon id={provider.providerId} />
                        <span>
                        <b>{provider.displayName}</b>
                        <small>
                          {!provider.online
                            ? <><i className="nx-brief-warn-dot" aria-hidden="true" />Offline</>
                            : allowedCount === provider.tools.length && allowedCount > 0
                              ? "All of it"
                              : allowedCount > 0
                              ? `${allowedCount} of ${provider.tools.length} tools`
                              : "Not used"}
                        </small>
                        </span>
                      </button>
                      {provider.providerId === NEXUS_BUS ? <small className="nx-brief-always">always</small> : (
                      <label className="nx-brief-switch">
                        <input
                          type="checkbox"
                          role="switch"
                          aria-label={provider.displayName}
                          checked={active}
                          disabled={
                            grantsEntry.summary.hubReadOnly ||
                            provider.canGrantForAgent === false ||
                            busyKey === `mcp:${provider.providerId}`
                          }
                          onChange={(event) =>
                            void handleToggleMcp(provider.providerId, event.target.checked)
                          }
                        />
                        <i className="nx-brief-switch-track" aria-hidden="true" />
                      </label>
                      )}
                    </div>
                  );
                })}
                <p className="nx-brief-note">Counts at once.</p>
              </>
            )
          ) : subview === "line" ? (
            <>
              <BriefEvents
                now={timelineFilter === "all" ? summary.headline : ""}
                helpers={timelineFilter === "all" ? helpers : NO_HELPERS}
                events={filteredTimeline}
                faceOf={faceOf}
                onFile={openBriefFile}
              />
            </>
          ) : subview === "access" ? (
            <BriefAccess
              ui={ui}
              agentId={agent.agentId}
              harness={sessionMeta.harness}
              harnessName={sessionMeta.harnessName}
              cwd={sessionMeta.cwd}
              remote={agent.remote}
            />
          ) : subview === "use" ? (
            <AgentBriefUse
              ui={ui}
              agentId={agent.agentId}
              remote={agent.remote}
              range={useRange}
              accountName={summary.account.text}
              windows={accountDetail.summary.status === "ready" ? accountDetail.summary.windows : []}
            />
          ) : subview === "ctl" ? (
            <>
              {sessionMeta.canOpenTerminal ? (
                <BriefControl
                  icon={SquareTerminal}
                  name="Terminal"
                  says="The program as it runs"
                  onClick={() => openBriefTerminal(ui, resolvedTarget)}
                />
              ) : null}
              {agent.agentId && agent.sessionId && !offline ? (
                <BriefControl
                  icon={ArrowUpRight}
                  name="Own window"
                  says="This chat, apart from Lens"
                  onClick={() => openBriefOwnWindow(ui, resolvedTarget)}
                />
              ) : null}
              {agent.canOpenProfile ? (
                <BriefControl
                  icon={UserRound}
                  name="Agent page"
                  says={`Everything about ${agent.name}`}
                  onClick={() => openBriefProfile(ui, resolvedTarget)}
                />
              ) : null}
              {!offline && sessionMeta.canRestart ? (
                <>
                  <hr />
                  {sessionMeta.runtimeStopped ? (
                    <BriefControl
                      icon={RefreshCw}
                      name="Start again"
                      says="It goes on with the same chat"
                      onClick={() => void lifecycle("resume")}
                    />
                  ) : (
                    <>
                      <BriefConfirm sure="Restart now" onSure={() => void lifecycle("restart")}>
                        <BriefControl icon={RefreshCw} name="Restart" says="It goes on with the same chat" />
                      </BriefConfirm>
                      <BriefConfirm sure="End it now" danger onSure={() => void lifecycle("stop")}>
                        <BriefControl icon={Square} name="End its process" says="What was said is kept" danger />
                      </BriefConfirm>
                    </>
                  )}
                </>
              ) : null}
            </>
          ) : (
            <>
              <BriefFact
                name="Runs on"
                action={agent.remote ? null : (
                  <button type="button" className="nx-brief-notice-btn" onClick={() => openBriefHarness(ui, sessionMeta.harness)}>
                    Set up
                  </button>
                )}
              >
                {sessionMeta.harnessName || agent.harness || "Not reported"}
                {sessionMeta.transport ? (/pty|headed/i.test(sessionMeta.transport) ? ", with a terminal" : ", without a terminal") : ""}
              </BriefFact>
              <BriefFact name="Where it works" title={sessionMeta.cwd ?? undefined}>
                {sessionMeta.cwd ? folderName(sessionMeta.cwd) : "Not reported"}
              </BriefFact>
              <BriefFact name="Began">
                {sessionMeta.startedAt ? dayAndClock(sessionMeta.startedAt) : "Not reported"}
              </BriefFact>
              <BriefFact name="Last sign of life">
                {sessionMeta.lastHeartbeatAt ? ago(sessionMeta.lastHeartbeatAt) : "Not reported"}
              </BriefFact>
              <BriefFact
                name="Account"
                action={member?.agentId && !agent.remote ? (
                  <button type="button" className="nx-brief-notice-btn" onClick={() => setSwitchingAccount(true)}>
                    Change
                  </button>
                ) : null}
              >
                {summary.account.text}
                {summary.account.nextStart ? <><br />{summary.account.nextStart}</> : null}
              </BriefFact>
              {accountChangedFor !== null && accountChangedFor === sessionStamp ? (
                <div className="nx-brief-notice" role="status">
                  <p>The other account counts from its next start.</p>
                  {!offline && sessionMeta.canRestart ? restartButton : null}
                </div>
              ) : null}
              {!agent.remote && agent.agentId && ui.ctx?.backend ? (
                <AgentProxyField
                  backend={ui.ctx.backend}
                  agentId={agent.agentId}
                  folded={(own, field) => <BriefProviderWay own={own}>{field}</BriefProviderWay>}
                />
              ) : null}
              <BriefFact name="Lives on">{agent.node ?? "This computer"}</BriefFact>
              {abilities ? <BriefFact name="What Lens can do with it">{abilities}</BriefFact> : null}
              <BriefFact
                name="Number of the session"
                action={agent.sessionId ? (
                  <button type="button" className="nx-brief-notice-btn" onClick={handleCopySessionId}>
                    {copiedSession ? "Copied" : "Copy"}
                  </button>
                ) : null}
              >
                {agent.sessionId ? shortSession(agent.sessionId) : "Not reported"}
              </BriefFact>
            </>
          )}
          </div>
          {partFoot ? <div className="nx-brief-foot">{partFoot}</div> : null}
        </div>
      )}
      <nav className="nx-brief-column" aria-label="Parts of the brief">
        {parts.map((part) => (
          <Fragment key={part.label}>
            {part.startsGroup ? <hr /> : null}
            <button
              type="button"
              aria-pressed={subview === part.id}
              onClick={() => openSubview(part.id)}
            >
              <span>
                <part.icon aria-hidden="true" />
                {part.count ? <b>{part.count}</b> : null}
                {part.attention ? <i className="nx-brief-warn-dot" aria-hidden="true" /> : null}
              </span>
              <small>{part.label}</small>
            </button>
          </Fragment>
        ))}
      </nav>
      </div>
      {switchingAccount && member ? (
        <AgentAccountSwitch
          ui={ui}
          member={member}
          onChanged={() => setAccountChangedFor(sessionStamp)}
          onClose={() => setSwitchingAccount(false)}
        />
      ) : null}
    </aside>
  );
}
