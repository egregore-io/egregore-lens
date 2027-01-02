// Agent Brief (agent-brief design): one page per agent session. The hero and the
// Skills and tools, Access, account and avatar sections are the profile's own
// (agentShared.tsx); Overview, Artifacts, Usage and Session draw the brief's
// contract and facts from agentBrief.tsx. Real data only: what Nexus does not
// report reads "Not available yet". Connection, the live turn, supervision and
// the heartbeat are separate facts and never stand in for each other.
import { BarFill } from "@/ui/design/motion/Rolls";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ArrowLeft,
  ChevronRight,
  CircleDot,
  Clock3,
  FileCode2,
  FileText,
  Gauge,
  History,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Lock,
  MessageSquare,
  NotebookText,
  Paperclip,
  Search,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  UserRound,
} from "lucide-react";
import { Button, Select } from "@/ui/design/primitives/controls";
import { ModalDialog } from "@/ui/design/patterns/frames";
import type {
  SessionBriefArtifact,
  SessionBriefContract,
} from "@/ui/features/sessionBrief";
// Host analytics card: it reads agent usage from the Lens runtime the host
// provides (LensRuntimeProvider), as the project team usage does.
import { AgentUsageCard } from "@/ui/features/analytics/AgentUsageCard";
import type { NexusSessionLaneAuthority, NexusUi } from "../runtime";
import { avatarForMember, type NexusSnapshot } from "../store";
import {
  isLivePresence,
  isRemoteMember,
  isSignInRequiredPresence,
  remoteNodeOf,
  SIGN_IN_REQUIRED_LABEL,
  type NexusMember,
} from "../model";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import { formatRelativeSeen } from "../linksApi";
import { Identicon } from "../identicon";
import type { AgentBriefFacts } from "../agentBrief";
import type { DmPreview, DmPreviewMessage } from "../dmPreview";
import { ActionBoardCommentCard } from "../ActionBoardCommentCard";
import type { AccountView } from "../nexusManagerApi";
import { useAgentAutoApprove, type AutoApproveScope } from "./AgentAutoApprove";
import { ActivityBars, useAgentActivity } from "./AgentActivityBars";
import { memberBinding } from "./AgentActionsMenu";
import { HarnessMark } from "./HarnessMark";
import { SignInRequiredMark } from "./SignInRequiredMark";
import { NexusWave } from "./NexusWave";
import { openAgentPage, openProfile } from "./NexusDirectory";
import { DetailPage, StatusPill, type StatusPillTone } from "./kit";
import { AgentProxyField } from "./AccountSignIn";
import {
  Access,
  AccountField,
  AgentFace,
  AvatarMark,
  Kv,
  NextBootNotice,
  NotAvailable,
  SkillsAndTools,
  Title,
  useAgentAccounts,
  useAgentGrants,
  type AgentAccounts,
  type AgentGrants,
} from "./agentShared";
import "./agentProfile.css";
import "./agentBrief.css";

export type AgentBriefTab = "overview" | "artifacts" | "usage" | "session" | "skills" | "access";
type LegacyTab = "drilldown" | "tasks" | "details";

const TABS: readonly [AgentBriefTab, string, typeof LayoutGrid][] = [
  ["overview", "Overview", LayoutGrid],
  ["artifacts", "Artifacts", Paperclip],
  ["usage", "Usage", Gauge],
  ["session", "Session", Terminal],
  ["skills", "Skills and tools", Sparkles],
  ["access", "Access", Lock],
];

/** Older callers name the tabs; each maps to its home. */
export function briefTab(initial: unknown): AgentBriefTab {
  const legacy: Record<LegacyTab, AgentBriefTab> = { drilldown: "overview", tasks: "overview", details: "session" };
  if (typeof initial !== "string") return "overview";
  if (TABS.some(([id]) => id === initial)) return initial as AgentBriefTab;
  return legacy[initial as LegacyTab] ?? "overview";
}

/* ---------- Status ---------- */

export type BriefState = Readonly<{
  /** The hero pill. */
  label: string;
  tone: StatusPillTone;
  /** One of working, idle, stopped, offline, warning, disconnected. */
  state: string;
  /** A turn is running right now (live evidence only). */
  working: boolean;
  /** Readings may be out of date: not connected, stopped, or not live. */
  stale: boolean;
}>;

/** The brief's status, from connection, supervision, then the live turn. */
export function briefState(facts: AgentBriefFacts, offline: boolean): BriefState {
  const live = facts.live;
  const working = !facts.connection && !facts.runtimeStopped && (live.turnActive || live.compactionActive || facts.presence === "busy");
  if (offline || facts.connection) {
    const reason = offline ? "Disconnected" : capitalize(facts.connection ?? "Unavailable");
    return { label: reason, tone: "default", state: "disconnected", working: false, stale: true };
  }
  if (facts.runtimeStopped) return { label: "Stopped", tone: "default", state: "stopped", working: false, stale: true };
  if (isSignInRequiredPresence(facts.presence)) return { label: SIGN_IN_REQUIRED_LABEL, tone: "warning", state: "warning", working: false, stale: true };
  if (facts.presence === "not_responding") return { label: "Not responding", tone: "warning", state: "warning", working: false, stale: true };
  // Readings can age while the session itself is fine (an inactive observer).
  const readingsStale = Boolean(
    live.telemetry?.rows.some((row) => row.freshness !== "connected" && row.freshness !== "snapshot"),
  );
  if (working) return { label: "Working", tone: "good", state: "working", working: true, stale: readingsStale };
  if (isLivePresence(facts.presence)) return { label: "Quiet", tone: "default", state: "idle", working: false, stale: readingsStale };
  return { label: "Offline", tone: "default", state: "offline", working: false, stale: true };
}

/** Supervision: is Nexus keeping the session's process running. */
export function supervisionLabel(facts: AgentBriefFacts): string {
  if (facts.operatorStopped) return "Stopped by operator";
  if (facts.runtimeStopped) return "Stopped";
  if (facts.connection) return "Unknown while disconnected";
  if (isLivePresence(facts.presence)) return "Running";
  if (isSignInRequiredPresence(facts.presence)) return SIGN_IN_REQUIRED_LABEL;
  if (facts.presence === "not_responding") return "Not responding";
  return "Offline";
}

/** The live turn: working or idle, only while there is live evidence. */
export function liveTurnLabel(facts: AgentBriefFacts, state: BriefState): string {
  if (state.working) return "Working";
  if (facts.connection) return "Unknown while disconnected";
  if (facts.runtimeStopped || !isLivePresence(facts.presence)) return "Not running";
  return "Quiet";
}

function capitalize(value: string) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function toMs(stamp: number) {
  return stamp < 1e11 ? stamp * 1000 : stamp;
}

function clock(stamp: number | null | undefined) {
  if (!stamp) return null;
  return new Date(toMs(stamp)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function dayClock(stamp: number | null | undefined) {
  if (!stamp) return null;
  const date = new Date(toMs(stamp));
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} · ${clock(stamp)}`;
}

function ago(stamp: number | null | undefined) {
  if (!stamp) return null;
  return formatRelativeSeen(toMs(stamp), Date.now(), "words")?.replace(/^Now$/, "Just now") ?? null;
}

function interfaceLabel(facts: AgentBriefFacts, member: NexusMember | null, authority?: NexusSessionLaneAuthority) {
  const mode = classifyRuntimeTransport(facts.runtime?.transport);
  const node = remoteNodeOf(member) ?? authority?.node ?? null;
  return [mode === "headed" ? "Headed" : mode === "headless" ? "Headless" : null, node ?? "Local"].filter(Boolean) as string[];
}

/* ---------- Small parts ---------- */

function End({ children, onClick, label }: { children: ReactNode; onClick: () => void; label?: string }) {
  return (
    <button type="button" className="nx-ab-end" aria-label={label} onClick={onClick}>
      {children}
      <ChevronRight size={14} aria-hidden="true" />
    </button>
  );
}

function Section({ children, className, testId, pending }: {
  children: ReactNode; className?: string; testId?: string; pending?: boolean;
}) {
  return (
    <section className={["nx-ap-sec", className].filter(Boolean).join(" ")} data-testid={testId}
      data-lens-opening-pending={pending ? "" : undefined}>
      {children}
    </section>
  );
}

function Subtle({ children }: { children: ReactNode }) {
  return <p className="nx-ab-subtle">{children}</p>;
}

function Bar({ used, label }: { used: number; label: string }) {
  const value = Math.max(0, Math.min(100, used));
  return (
    <div className="nx-ab-progress" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(value)} aria-label={label}>
      <BarFill percent={value} />
    </div>
  );
}

/* ---------- Artifacts ---------- */

type Verb = "Created" | "Edited" | "Read";

function artifactVerb(artifact: SessionBriefArtifact): Verb | null {
  const sub = artifact.sub?.toLowerCase();
  if (sub === "write" || sub === "create" || sub === "created") return "Created";
  if (sub === "edit" || sub === "edited") return "Edited";
  if (sub === "read") return "Read";
  return null;
}

function ArtifactIcon({ artifact }: { artifact: SessionBriefArtifact }) {
  const kind = artifact.kind.toLowerCase();
  if (/^(png|jpe?g|gif|webp|svg|image)$/.test(kind)) return <ImageIcon size={17} aria-hidden="true" />;
  if (/^(tsx?|jsx?|py|rs|go|css|json|diff|code)$/.test(kind)) return <FileCode2 size={17} aria-hidden="true" />;
  if (kind === "html") return <LayoutGrid size={17} aria-hidden="true" />;
  return <FileText size={17} aria-hidden="true" />;
}

function openArtifact(artifact: SessionBriefArtifact) {
  const a = artifact.actions;
  const run = a.primary === "diff" ? (a.diff ?? a.open) : a.primary === "view" ? (a.view ?? a.open) : (a.open ?? a.view ?? a.diff);
  run?.();
}

function ArtifactRow({ artifact }: { artifact: SessionBriefArtifact }) {
  const verb = artifactVerb(artifact);
  const when = ago(artifact.createdAt);
  const sub = [verb, when].filter(Boolean).join(" · ");
  const canOpen = Boolean(artifact.actions.open || artifact.actions.view || artifact.actions.diff);
  return (
    <button
      type="button"
      className="nx-ab-row"
      title={artifact.actions.revealPath}
      disabled={!canOpen}
      onClick={() => openArtifact(artifact)}
      data-testid="nexus-agent-brief-artifact"
    >
      <span className="nx-ab-block">
        <ArtifactIcon artifact={artifact} />
      </span>
      <span className="nx-ab-rowtext">
        <span>{artifact.name}</span>
        {sub ? <small>{sub}</small> : null}
      </span>
      <ChevronRight size={15} aria-hidden="true" />
    </button>
  );
}

function briefArtifacts(drilldown: SessionBriefContract["drilldown"]) {
  const latest = drilldown.latest;
  const earlier = drilldown.history.initial.flatMap((group) => group.artifacts);
  const known = latest.length + earlier.length;
  const total = Math.max(known, latest.length + (drilldown.history.total ?? earlier.length));
  return { latest, earlier, total };
}

const FILTERS = ["All", "Created", "Edited", "Read"] as const;
type Filter = (typeof FILTERS)[number];

function ArtifactsTab({ contract, turnActive }: { contract: SessionBriefContract; turnActive: boolean }) {
  const drilldown = contract.drilldown;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("All");
  const [more, setMore] = useState<readonly SessionBriefArtifact[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [results, setResults] = useState<readonly SessionBriefArtifact[] | null>(null);
  const { latest, earlier } = briefArtifacts(drilldown);
  const q = query.trim().toLowerCase();
  useEffect(() => {
    setResults(null);
    if (q.length < 2) return;
    let live = true;
    const timer = window.setTimeout(() => {
      Promise.resolve(drilldown.search(q)).then(
        (rows) => live && setResults(rows),
        () => live && setResults(null),
      );
    }, 180);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [q, drilldown]);
  const keep = (a: SessionBriefArtifact) =>
    (filter === "All" || artifactVerb(a) === filter) && (!q || a.name.toLowerCase().includes(q));
  const seen = new Set<string>();
  const unique = (rows: readonly SessionBriefArtifact[]) =>
    rows.filter((a) => {
      const key = a.actions.revealPath ?? a.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return keep(a);
    });
  const groups: [string, typeof Layers, readonly SessionBriefArtifact[]][] = [
    [turnActive ? "Current turn" : "Latest turn", Layers, unique(latest)],
    ["Earlier", History, unique([...earlier, ...more])],
  ];
  if (results) groups.push(["Search results", Search, unique(results)]);
  const shown = groups.filter(([, , rows]) => rows.length);
  const loadMore = drilldown.history.load;
  const nothing = !latest.length && !earlier.length && !more.length;
  return (
    <div className="nx-ab-artifacts" data-testid="nexus-agent-brief-artifacts">
      <div className="nx-ap-bar">
        <label className="nx-ap-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Filter artifacts"
            placeholder="Filter artifacts…"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
          />
        </label>
        <span className="nx-ap-seg" role="group" aria-label="Show">
          {FILTERS.map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {f}
            </button>
          ))}
        </span>
      </div>
      <div className="nx-ab-stack">
        {shown.map(([label, Icon, rows]) => (
          <Section key={label}>
            <Title icon={<Icon size={17} aria-hidden="true" />} extra={<span className="nx-ap-count">{rows.length}</span>}>
              {label}
            </Title>
            {rows.map((a) => (
              <ArtifactRow key={a.id} artifact={a} />
            ))}
          </Section>
        ))}
        {!shown.length ? (
          <Section>
            <Subtle>
              {nothing && !q && filter === "All" ? "No artifacts in this session yet." : "No matching artifacts."}
            </Subtle>
            {q || filter !== "All" ? (
              <button
                type="button"
                className="nx-ab-link"
                onClick={() => {
                  setQuery("");
                  setFilter("All");
                }}
              >
                Clear filters
              </button>
            ) : null}
          </Section>
        ) : null}
        {loadError ? (
          <div className="nx-ap-notice" role="alert">
            Could not load earlier artifacts.
          </div>
        ) : null}
        {loadMore && !more.length ? (
          <button
            type="button"
            className="nx-ab-link"
            disabled={loading}
            onClick={() => {
              setLoading(true);
              setLoadError(false);
              void Promise.resolve(loadMore())
                .then((rows) => setMore(rows.flatMap((g) => g.artifacts)))
                .catch(() => setLoadError(true))
                .finally(() => setLoading(false));
            }}
          >
            {loading ? "Loading earlier artifacts…" : "Show earlier artifacts"}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/* ---------- Direct messages ---------- */

function DmMessage({ ui, snapshot, message }: { ui: NexusUi; snapshot: NexusSnapshot; message: DmPreviewMessage }) {
  const author = ui.memberForAgent(message.from);
  const time = <time dateTime={new Date(toMs(message.when)).toISOString()}>{clock(message.when)}</time>;
  // Lens passed this comment on. Nobody wrote it here as a message, so no face stands beside it.
  if (message.comment) {
    return (
      <div className="nx-ab-msg">
        <div>
          <ActionBoardCommentCard comment={message.comment} author={author?.name ?? message.from} time={time} compact />
        </div>
      </div>
    );
  }
  return (
    <div className="nx-ab-msg">
      <span className="nx-ab-msgav">
        {author ? <AvatarMark avatar={avatarForMember(author, snapshot.avatars)} /> : <Identicon name={message.from} />}
      </span>
      <div>
        <b>{message.from}</b>
        {time}
        <p>{message.body}</p>
      </div>
    </div>
  );
}

function DirectMessages({
  ui,
  snapshot,
  name,
  preview,
  stale,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  name: string;
  preview: DmPreview;
  stale: boolean;
}) {
  return (
    <Section className="nx-ab-dm" testId="nexus-agent-brief-dm" pending={preview.state === "loading"}>
      <Title icon={<MessageSquare size={17} aria-hidden="true" />}>Direct messages</Title>
      {preview.state === "ready" && preview.messages.length ? (
        preview.messages.map((m) => <DmMessage key={m.key} ui={ui} snapshot={snapshot} message={m} />)
      ) : (
        <Subtle>
          {preview.state === "ready"
            ? `No direct messages with ${name} yet.`
            : preview.state === "loading"
              ? "Reading recent messages…"
              : stale
                ? "No recent messages are cached for this session."
                : "Recent messages are not available here yet."}
        </Subtle>
      )}
    </Section>
  );
}

/* ---------- Usage readings ---------- */

type Telemetry = NonNullable<SessionBriefContract["telemetry"]>["rows"][number];

function telemetryRow(contract: SessionBriefContract, id: Telemetry["id"]) {
  return contract.telemetry?.rows.find((row) => row.id === id);
}

function observed(row: Telemetry | undefined) {
  return Boolean(row && row.status === "observed" && row.capability === "supported");
}

function rowTitle(row: Telemetry) {
  return `${row.label}: ${row.summary ?? "Not reported"} (${row.freshness})`;
}

function tokens(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value % 1_000_000 ? 1 : 0)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(value);
}

function ContextMetric({ contract }: { contract: SessionBriefContract }) {
  const ctx = contract.context;
  const row = telemetryRow(contract, "context");
  const used =
    ctx.kind === "traffic"
      ? null
      : typeof ctx.remainingPercent === "number"
        ? Math.max(0, Math.min(100, Math.round(100 - ctx.remainingPercent)))
        : typeof ctx.used === "number" && typeof ctx.max === "number" && ctx.max > 0
          ? Math.min(100, Math.round((ctx.used / ctx.max) * 100))
          : null;
  const of =
    ctx.kind !== "traffic" && typeof ctx.used === "number" && typeof ctx.max === "number"
      ? `${tokens(ctx.used)} of ${tokens(ctx.max)} tokens`
      : null;
  return (
    <div className="nx-ab-metric" title={row ? rowTitle(row) : undefined} data-freshness={row?.freshness} data-testid="nexus-agent-brief-context">
      <small>Context used</small>
      {used != null ? (
        <>
          <b>{used}%</b>
          <Bar used={used} label={`Context used${ctx.kind !== "traffic" && ctx.provenance ? ` · ${ctx.provenance}` : ""}`} />
          <small>{of ?? row?.summary ?? ""}</small>
        </>
      ) : (
        <>
          <b className="nx-ab-none">—</b>
          <NotAvailable />
        </>
      )}
    </div>
  );
}

function OutputMetric({ contract }: { contract: SessionBriefContract }) {
  const row = telemetryRow(contract, "usage");
  const out = observed(row)
    ? (row!.details.find((d) => d.label === "Output")?.value ?? row!.details.find((d) => d.label === "Reported total")?.value ?? null)
    : null;
  const value = out?.replace(/\s*tokens?$/i, "") ?? (observed(row) ? row!.summary?.split("·")[0]?.replace(/\s*tokens?\s*$/i, "").trim() : null);
  const scope = row?.summary && /session/i.test(row.summary) ? "tokens this session" : row?.summary && /turn/i.test(row.summary) ? "tokens this turn" : "tokens";
  return (
    <div className="nx-ab-metric" title={row ? rowTitle(row) : undefined} data-freshness={row?.freshness} data-testid="nexus-agent-brief-output">
      <small>Output</small>
      {value ? (
        <>
          <b>{value}</b>
          <small>{scope}</small>
        </>
      ) : (
        <>
          <b className="nx-ab-none">—</b>
          <NotAvailable />
        </>
      )}
    </div>
  );
}

function Metrics({ contract }: { contract: SessionBriefContract }) {
  return (
    <div className="nx-ab-metrics">
      <ContextMetric contract={contract} />
      <OutputMetric contract={contract} />
    </div>
  );
}

function compactionValue(facts: AgentBriefFacts) {
  if (facts.live.compactionLabel) return facts.live.compactionLabel;
  if (facts.noCompactionSignal) return "Not reported by harness";
  return facts.live.liveAvailable ? "Idle" : "Unavailable";
}

function CompactButton({ contract, name }: { contract: SessionBriefContract; name: string }) {
  const ctx = contract.context;
  const [state, setState] = useState<"idle" | "confirm" | "busy" | "done" | "uncertain">("idle");
  const external = ctx.kind !== "traffic" ? ctx.compactState : undefined;
  const effective = external === "uncertain" ? "uncertain" : external === "busy" ? "busy" : state;
  const ref = useRef<HTMLButtonElement>(null);
  if (ctx.kind === "traffic" || !ctx.compact) return null;
  const compact = ctx.compact;
  const run = async () => {
    setState("busy");
    try {
      await compact();
      setState("done");
    } catch (error) {
      setState(error instanceof Error && error.name === "CompactUncertainError" ? "uncertain" : "idle");
    }
  };
  const label =
    effective === "busy" ? "Compacting…" : effective === "done" ? "Compact sent" : effective === "uncertain" ? "Compact unconfirmed" : "Compact context";
  return (
    <>
      <Button
        ref={ref}
        variant="outline"
        className="nx-ab-compact"
        disabled={effective === "busy" || effective === "uncertain"}
        data-compact-state={effective}
        title={effective === "uncertain" ? ctx.compactTitle : undefined}
        onClick={() => setState("confirm")}
      >
        <Layers size={16} aria-hidden="true" />
        {label}
      </Button>
      {state === "confirm" && typeof document !== "undefined"
        ? createPortal(
            <ModalDialog
              title="Compact context?"
              onClose={() => setState("idle")}
              closeOnOverlayMouseDown
              returnFocusTo={ref.current}
              note={<>Summarize earlier messages to make room in {name}’s session.</>}
              footer={
                <>
                  <Button variant="outline" onClick={() => setState("idle")}>
                    Cancel
                  </Button>
                  <Button variant="primary" onClick={() => void run()}>
                    Compact
                  </Button>
                </>
              }
            />,
            document.body,
          )
        : null}
    </>
  );
}

function ActivityChart({ ui, agentId }: { ui: NexusUi; agentId: string | null }) {
  const points = useAgentActivity(ui, agentId);
  if (!points) return <Subtle>Activity history is not available yet.</Subtle>;
  return (
    <>
      <ActivityBars points={points} className="nx-ab-chart" testId="nexus-agent-brief-activity" />
      <div className="nx-ab-axis">
        <small>{points.length} h ago</small>
        <small>Now</small>
      </div>
    </>
  );
}

function windowLabel(label: string, weekly: boolean) {
  if (weekly) return "Weekly window";
  return /window/i.test(label) ? label : `${label} window`;
}

function resetsAt(iso: string | null | undefined) {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at) || at <= Date.now()) return null;
  const date = new Date(at);
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay
    ? `Resets at ${clock(at)}`
    : `Resets ${date.toLocaleDateString([], { weekday: "long" })}, ${clock(at)}`;
}

function Allowance({
  account,
  accounts,
  stale,
  quota,
}: {
  account: AccountView | undefined;
  accounts: AgentAccounts["accounts"];
  stale: boolean;
  quota: Telemetry | undefined;
}) {
  const windows = account?.usage.windows.filter((w) => typeof w.percentLeft === "number") ?? [];
  const old = stale || Boolean(account?.usage.stale);
  const updated = account?.usage.observedAt ? clock(Date.parse(account.usage.observedAt)) : null;
  return (
    <Section testId="nexus-agent-brief-allowance">
      <Title icon={<Clock3 size={17} aria-hidden="true" />}>Account allowance</Title>
      <Kv label="Account">
        {account ? account.label : accounts === undefined ? "Checking…" : <NotAvailable />}
      </Kv>
      {old && (windows.length || updated) ? (
        <Subtle>
          {updated ? `Last updated at ${updated}. ` : ""}Reconnect to check your remaining allowance.
        </Subtle>
      ) : windows.length ? (
        windows.map((w) => {
          const used = Math.round(100 - (w.percentLeft as number));
          const reset = resetsAt(w.resetsAt);
          return (
            <div key={w.label} className="nx-ab-window">
              <Kv label={windowLabel(w.label, w.weekly)}>{used}% used</Kv>
              <Bar used={used} label={`${windowLabel(w.label, w.weekly)} used`} />
              {reset ? <small className="nx-ab-footnote">{reset}</small> : null}
            </div>
          );
        })
      ) : observed(quota) ? (
        <Kv label="Reported by the harness">{quota!.summary}</Kv>
      ) : (
        <Kv label="Allowance">
          <NotAvailable />
        </Kv>
      )}
    </Section>
  );
}

/* ---------- Session settings ---------- */

function modelText(facts: AgentBriefFacts): string | null {
  const m = facts.live.model;
  return m.modelLabel ?? m.modelId ?? (typeof facts.runtime?.model === "string" && facts.runtime.model ? facts.runtime.model : null);
}

function PermissionValue({ ui, scope, select }: { ui: NexusUi; scope: AutoApproveScope; select?: boolean }) {
  const { setting, busy, failed, set } = useAgentAutoApprove(ui.ctx, scope);
  if (!setting) return failed ? <>Unavailable</> : <>Checking…</>;
  const value = setting.enabled ? "auto" : "ask";
  if (!select) return <>{setting.enabled ? "Auto-approve" : "Ask first"}</>;
  return (
    <Select
      aria-label="Permission requests"
      data-chevron="native"
      value={value}
      disabled={busy}
      onChange={(event) => set(event.currentTarget.value === "auto")}
    >
      <option value="ask">Ask first</option>
      <option value="auto">Auto-approve</option>
    </Select>
  );
}

function Permissions({ ui, facts, select }: { ui: NexusUi; facts: AgentBriefFacts; select?: boolean }) {
  return facts.permissionScope ? (
    <PermissionValue ui={ui} scope={facts.permissionScope} select={select} />
  ) : (
    <>Unavailable</>
  );
}

function grantedLabel(grants: AgentGrants, member: NexusMember | null) {
  if (!member?.agentId) return null;
  if (!grants.granted) return "Checking…";
  const { skills, servers } = grants.granted;
  return `${skills} ${skills === 1 ? "skill" : "skills"} · ${servers} MCP`;
}

/** Session → Runtime: who this session is; opens the agent's profile. */
function IdentityRow({ ui, snapshot, name, member }: { ui: NexusUi; snapshot: NexusSnapshot; name: string; member: NexusMember | null }) {
  const mark = (
    <span className="nx-ab-idmark">
      {member ? <AvatarMark avatar={avatarForMember(member, snapshot.avatars)} /> : <Identicon name={name} />}
    </span>
  );
  return (
    <div className="nx-ap-kv" data-testid="nexus-agent-brief-identity">
      <span>Identity</span>
      {member?.agentId ? (
        <button
          type="button"
          className="nx-ab-identity"
          aria-label={`Open ${name}’s identity`}
          onClick={() => openProfile(ui, member)}
        >
          {mark}
          {name}
          <ChevronRight size={14} aria-hidden="true" />
        </button>
      ) : (
        <strong className="nx-ab-inline">
          {mark}
          {name}
        </strong>
      )}
    </div>
  );
}

/* ---------- Page ---------- */

export function AgentBriefView({
  ui,
  snapshot,
  name,
  contract,
  facts,
  member,
  authority,
  dmPreview,
  initialTab,
  backLabel,
  onBack,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  name: string;
  contract: SessionBriefContract;
  facts: AgentBriefFacts;
  member: NexusMember | null;
  authority?: NexusSessionLaneAuthority;
  dmPreview: DmPreview;
  initialTab?: unknown;
  backLabel?: string;
  onBack?: () => void;
}) {
  const [tab, setTab] = useState<AgentBriefTab>(() => briefTab(initialTab));
  const offline = Boolean(snapshot.gatewayOffline);
  const state = briefState(facts, offline);
  const local = Boolean(member?.agentId) && !(member && isRemoteMember(member));
  const runtimeCwd = facts.runtime?.cwd ?? null;
  const grants = useAgentGrants(ui, member, runtimeCwd);
  const accounts = useAgentAccounts(ui, local ? member?.agentId : null, facts.harness, grants.markNextBoot);
  const { latest, earlier, total } = briefArtifacts(contract.drilldown);
  const recent = useMemo(() => [...latest, ...earlier].slice(0, 3), [latest, earlier]);
  const binding = member?.agentId ? memberBinding(member) : authority;
  const started = facts.runtime?.startedAt ?? null;
  const heartbeat = ago(facts.lastSeen);
  const iface = interfaceLabel(facts, member, authority);
  const activityAgent = local ? (member?.agentId ?? null) : null;
  const go = (next: AgentBriefTab) => setTab(next);

  const observedAt = contract.telemetry?.rows
    .map((row) => (row.observedAt ? Date.parse(row.observedAt) : NaN))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => b - a)[0];
  const staleNotice = state.stale
    ? observedAt
      ? `Readings are out of date. Context, output and allowance last updated at ${clock(observedAt)}.`
      : "Readings are out of date. Context, output and allowance update when the session is live again."
    : null;

  // The live label is real evidence (compaction, a request waiting on you, the
  // agent's reported work); without one an idle session has no active turn.
  const task = contract.drilldown.live?.label ?? (state.working ? "Working" : "No active turn");
  const turnLine = facts.runtimeStopped
    ? `${facts.operatorStopped ? "Supervision stopped by operator" : "Runtime stopped"}${heartbeat ? ` · Last heartbeat ${heartbeat.toLowerCase()}` : ""}`
    : facts.connection || offline
      ? `${offline ? "Gateway offline" : capitalize(facts.connection ?? "")}${heartbeat ? ` · Last heartbeat ${heartbeat.toLowerCase()}` : ""}`
      : state.working
        ? started
          ? `Session started ${clock(started)}`
          : "Session start not reported"
        : heartbeat
          ? `Waiting for a message · Last heartbeat ${heartbeat.toLowerCase()}`
          : "Waiting for a message";

  const runningSubagents = contract.tasks.subagents.filter((sub) => sub.live);
  const liveTurn = (
    <Section testId="nexus-agent-brief-live">
      <Title icon={<Activity size={17} aria-hidden="true" />} extra={<End onClick={() => go("session")}>Session</End>}>
        Live turn
      </Title>
      <div className="nx-ab-task">{task}</div>
      <Subtle>{turnLine}</Subtle>
      {runningSubagents.length ? (
        <div className="nx-ab-subagents" data-testid="nexus-agent-brief-subagents">
          <small>Running subagents · {runningSubagents.length}</small>
          {runningSubagents.map((sub) => (
            <div key={sub.id} className="nx-ab-subagent">
              <b>{sub.label}</b>
              {sub.detail ? <span title={sub.detail}>{sub.detail}</span> : null}
              {sub.model ? <span>{sub.model}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      {state.stale ? null : <ActivityChart ui={ui} agentId={activityAgent} />}
    </Section>
  );
  const usageCard = (
    <Section testId="nexus-agent-brief-usage">
      <Title icon={<Gauge size={17} aria-hidden="true" />} extra={<End onClick={() => go("usage")}>Details</End>}>
        Usage
      </Title>
      <Metrics contract={contract} />
    </Section>
  );
  const shortcut = grantedLabel(grants, member);
  const settingsCard = (
    <Section testId="nexus-agent-brief-settings">
      <Title
        icon={<SlidersHorizontal size={17} aria-hidden="true" />}
        extra={<End onClick={() => go("session")}>Manage</End>}
      >
        Session settings
      </Title>
      <Kv label="Model">{modelText(facts) ?? <NotAvailable />}</Kv>
      <Kv label="Reasoning effort">{facts.live.model.effortLabel ?? <NotAvailable />}</Kv>
      <Kv label="Permissions">
        <Permissions ui={ui} facts={facts} />
      </Kv>
      {shortcut ? (
        <button type="button" className="nx-ap-kv nx-ab-shortcut" onClick={() => go("skills")}>
          <span>Skills and tools</span>
          <strong>
            {shortcut}
            <ChevronRight size={14} aria-hidden="true" />
          </strong>
        </button>
      ) : null}
    </Section>
  );

  const overview = (
    <div className="nx-ap-pair nx-ab-pair nx-ab-summary" data-testid="nexus-agent-brief-overview">
      <div className="nx-ab-stack">
        <DirectMessages ui={ui} snapshot={snapshot} name={name} preview={dmPreview} stale={state.stale} />
        <Section testId="nexus-agent-brief-recent">
          <Title
            icon={<Paperclip size={17} aria-hidden="true" />}
            extra={total ? <End onClick={() => go("artifacts")}>View all</End> : undefined}
          >
            Recent artifacts
          </Title>
          {recent.length ? recent.map((a) => <ArtifactRow key={a.id} artifact={a} />) : <Subtle>No artifacts in this session yet.</Subtle>}
        </Section>
      </div>
      <div className="nx-ab-stack">
        {liveTurn}
        {state.stale ? null : usageCard}
        {settingsCard}
      </div>
    </div>
  );

  const usage = (
    <div className="nx-ap-pair nx-ab-pair" data-testid="nexus-agent-brief-usage-tab">
      <div className="nx-ab-stack">
        <Section>
          <Title icon={<Gauge size={17} aria-hidden="true" />}>Context and output</Title>
          {state.stale ? (
            <Subtle>
              {facts.runtimeStopped
                ? "Waiting for fresh readings. Compaction is unavailable while stopped."
                : facts.connection || offline
                  ? "Waiting for fresh readings. Compaction is unavailable while disconnected."
                  : "Waiting for fresh readings from the harness."}
            </Subtle>
          ) : (
            <Metrics contract={contract} />
          )}
          {facts.runtimeStopped || facts.connection || offline ? null : (
            <>
              <Kv label="Compaction">{compactionValue(facts)}</Kv>
              <CompactButton contract={contract} name={name} />
            </>
          )}
        </Section>
        <Section>
          <Title icon={<Activity size={17} aria-hidden="true" />}>Session activity</Title>
          <ActivityChart ui={ui} agentId={activityAgent} />
          <Kv label="Started">{dayClock(started) ?? <NotAvailable />}</Kv>
          <Kv label="Last heartbeat">{heartbeat ?? <NotAvailable />}</Kv>
        </Section>
      </div>
      <div className="nx-ab-stack">
        <Allowance account={accounts.current} accounts={accounts.accounts} stale={state.stale} quota={telemetryRow(contract, "quota")} />
        {member?.agentId ? <AgentUsageCard agentId={member.agentId} agentName={name} /> : null}
      </div>
    </div>
  );

  const session = (
    <div className="nx-ap-pair nx-ab-pair" data-testid="nexus-agent-brief-session">
      <div className="nx-ab-stack">
        <Section testId="nexus-agent-brief-runtime">
          <Title
            icon={<Terminal size={17} aria-hidden="true" />}
            extra={facts.attach ? <End onClick={facts.attach}>Open terminal</End> : undefined}
          >
            Runtime
          </Title>
          <IdentityRow ui={ui} snapshot={snapshot} name={name} member={member} />
          <Kv label="Harness">
            {contract.drilldown.harnessLink ? (
              <button
                type="button"
                className="nx-ab-inline nx-ab-harness"
                aria-label={contract.drilldown.harnessLink.label}
                onClick={contract.drilldown.harnessLink.open}
              >
                <HarnessMark harness={member?.agent ?? facts.harness} size={17} decorative />
                {facts.harnessName}
              </button>
            ) : (
              <span className="nx-ab-inline">
                <HarnessMark harness={member?.agent ?? facts.harness} size={17} decorative />
                {facts.harnessName}
              </span>
            )}
          </Kv>
          <Kv label="Transport">{facts.runtime?.transport ?? <NotAvailable />}</Kv>
          <Kv label="Interface">{iface.join(" · ")}</Kv>
          <Kv label="Started">{dayClock(started) ?? <NotAvailable />}</Kv>
          <Kv label="Working folder">{facts.runtime?.cwd?.trim() || <NotAvailable />}</Kv>
          <Kv label="Heartbeat">{heartbeat ?? <NotAvailable />}</Kv>
          <Kv label="Runtimes">{facts.runtimeCount ?? <NotAvailable />}</Kv>
          {facts.capabilities.length ? <Kv label="Capabilities">{facts.capabilities.join(", ")}</Kv> : null}
        </Section>
      </div>
      <div className="nx-ab-stack">
        <Section testId="nexus-agent-brief-configuration">
          <Title icon={<SlidersHorizontal size={17} aria-hidden="true" />}>Configuration</Title>
          {local && member?.agentId ? (
            <AccountField
              ui={ui}
              agentId={member.agentId}
              accounts={accounts}
              label={`${facts.harnessName} account`}
              className="nx-ap-kv nx-ab-acct"
            />
          ) : null}
          {local && member?.agentId ? (
            <AgentProxyField
              backend={ui.ctx.backend}
              agentId={member.agentId}
              className="nx-ab-proxy"
              onChanged={grants.markNextBoot}
            />
          ) : null}
          <Kv label="Model">{modelText(facts) ?? <NotAvailable />}</Kv>
          <Kv label="Reasoning effort">{facts.live.model.effortLabel ?? <NotAvailable />}</Kv>
          <Kv label="Permission requests">
            <Permissions ui={ui} facts={facts} select={!state.stale} />
          </Kv>
        </Section>
        <Section testId="nexus-agent-brief-status">
          <Title icon={<CircleDot size={17} aria-hidden="true" />}>Session status</Title>
          {facts.connection || offline ? (
            <Kv label="Connection">{offline ? "Gateway offline" : capitalize(facts.connection ?? "")}</Kv>
          ) : null}
          <Kv label="Live turn">{liveTurnLabel(facts, state)}</Kv>
          <Kv label="Supervision">{supervisionLabel(facts)}</Kv>
          <Kv label="Compaction">{compactionValue(facts)}</Kv>
          {facts.live.queueLabel ? <Kv label="Queue">{facts.live.queueLabel}</Kv> : null}
          {facts.live.waitingRequestsLabel ? <Kv label="Waiting on you">{facts.live.waitingRequestsLabel}</Kv> : null}
          {facts.isPinned ? (
            <p className="nx-ab-subtle nx-ab-footnote" data-testid="nexus-agent-brief-pinned">
              This view is pinned to one session. Agent-wide Stop and Evict are unavailable here.
            </p>
          ) : facts.lifecycle.length ? (
            <>
              <p className="nx-ab-subtle nx-ab-footnote">
                The session is persistent. Stop ends the process; Evict also releases the agent’s slot.
              </p>
              <div className="nx-ab-actions">
                {facts.lifecycle.map((action) => (
                  <Button
                    key={action.label}
                    variant="outline"
                    data-tone={action.tone}
                    onClick={() => void Promise.resolve(action.run()).catch(() => undefined)}
                  >
                    {action.label}
                  </Button>
                ))}
              </div>
            </>
          ) : null}
        </Section>
      </div>
    </div>
  );

  const unavailable = (what: string) => (
    <Section>
      <Subtle>{what} needs this agent on the roster. It is not available yet.</Subtle>
    </Section>
  );

  return (
    <DetailPage className="nx-ab" data-testid="nexus-agent-brief" data-state={state.state} data-tab={tab}>
      {onBack ? (
        <div>
          <Button variant="outline" onClick={onBack}>
            <ArrowLeft size={15} aria-hidden="true" />
            {backLabel ?? "Back"}
          </Button>
        </div>
      ) : null}
      <section className="nx-ap-hero" data-testid="nexus-agent-brief-hero">
        <NexusWave />
        <div className="nx-ap-identity">
          <AgentFace ui={ui} snapshot={snapshot} member={member} fallbackSeed={name} />
          <div className="nx-ap-name">
            <div className="nx-ap-line">
              <h1>{name}</h1>
              <StatusPill
                tone={state.tone}
                data-state={state.state}
                title={contract.hero.status.label}
                data-testid="nexus-agent-brief-status-pill"
              >
                {state.label === SIGN_IN_REQUIRED_LABEL ? <SignInRequiredMark /> : null}
                {state.label}
              </StatusPill>
            </div>
            <div className="nx-ap-line nx-ap-detail">
              <HarnessMark harness={member?.agent ?? facts.harness} size={18} decorative />
              <span>{facts.harnessName}</span>
              {iface.map((part) => (
                <span key={part} className="nx-ab-sep">
                  <em aria-hidden="true" />
                  {part}
                </span>
              ))}
            </div>
          </div>
        </div>
        <div className="nx-ap-buttons">
          <Button variant="primary" onClick={() => ui.openAgentSession(name, binding)}>
            <MessageSquare size={16} aria-hidden="true" />
            Message
          </Button>
          <Button variant="outline" disabled={!member?.agentId} onClick={() => member && openProfile(ui, member)}>
            <UserRound size={16} aria-hidden="true" />
            Profile
          </Button>
          <Button
            variant="outline"
            disabled={!member?.agentId || isRemoteMember(member)}
            onClick={() => member && openAgentPage(ui, "agent-memory", member)}
          >
            <NotebookText size={16} aria-hidden="true" />
            Memory
          </Button>
        </div>
      </section>
      <nav className="nx-ap-tabs nx-ab-tabs" aria-label="Agent brief" data-testid="nexus-agent-brief-tabs">
        {TABS.map(([id, label, Icon]) => (
          <button key={id} type="button" aria-current={tab === id ? "page" : undefined} onClick={() => setTab(id)}>
            <Icon size={16} aria-hidden="true" />
            {label}
            {id === "artifacts" && total ? <span className="nx-ap-count">{total}</span> : null}
          </button>
        ))}
      </nav>
      {grants.nextBoot && member ? <NextBootNotice ui={ui} member={member} offline={offline} /> : null}
      {staleNotice ? (
        <div className="nx-ap-notice" role="status" data-testid="nexus-agent-brief-stale">
          <Clock3 size={16} aria-hidden="true" />
          <span>{staleNotice}</span>
        </div>
      ) : null}
      {tab === "overview" ? (
        overview
      ) : tab === "artifacts" ? (
        <ArtifactsTab contract={contract} turnActive={facts.live.turnActive} />
      ) : tab === "usage" ? (
        usage
      ) : tab === "session" ? (
        session
      ) : tab === "skills" ? (
        member ? (
          <SkillsAndTools
            library={grants.library}
            config={grants.config}
            hubEffective={grants.hubEffective}
            toolRequirements={grants.toolRequirements}
            readOnly={grants.readOnly}
            hubReadOnly={grants.hubReadOnly}
            write={grants.write}
            onHubGrant={grants.hubGrant}
            onResetHubTools={grants.resetHubTools}
            agentId={member.agentId ?? ""}
            ui={ui}
            agentName={member.name}
            gatewayUrl={snapshot.status?.gatewayUrl ?? null}
            sourceGeneration={snapshot.status?.sourceGeneration ?? null}
            offline={offline}
          />
        ) : (
          unavailable("Skills and tools")
        )
      ) : member ? (
        <Access
          snapshot={snapshot}
          member={member}
          permissionsBadge
          leading={
            <Kv label="Permission requests">
              <Permissions ui={ui} facts={facts} />
            </Kv>
          }
        />
      ) : (
        unavailable("Access")
      )}
    </DetailPage>
  );
}
