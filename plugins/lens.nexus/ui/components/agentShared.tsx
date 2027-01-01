// Agent sections shared by the Nexus profile (profile design) and the Agent
// Brief (agent-brief design): the avatar picker, the account switch, the Skills
// and tools library, read-only Access and the next-start notice. One copy;
// both pages render these. Grants write the `agent:<id>` launch-config scope
// and load on the agent's next boot (D-115). Access is read-only (D-119a).
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  Lock,
  Minus,
  Pencil,
  Plug,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "lucide-react";
import { Button, Select } from "@/ui/design/primitives/controls";
import { ModalDialog } from "@/ui/design/patterns/frames";
import { attachPlainActionError, formatAgentActionError, type PlainAgentActionError } from "../lifecycleErrors";
import { ErrorDetails } from "./ErrorDetails";
import { useRoleAgentDriver, type RoleAgentConfigReadResult, type RoleAgentConfigSetScopeInput } from "@/stores/roles";
import { humanProviderName, humanizeEnumToken } from "@/lib/humanLabels";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { NexusUi } from "../runtime";
import { avatarForMember, type NexusAvatar, type NexusSnapshot } from "../store";
import { harnessKind, isRemoteMember, memberIdentity, type NexusMember } from "../model";
import { Identicon } from "../identicon";
import { ACCOUNTS_CHANGED, createNexusManagerClient, type AccountView } from "../nexusManagerApi";
import {
  getAgentGrantsWarmCache,
  invalidateAgentGrantsCache,
  setAgentGrantsWarmEntry,
  subscribeAgentGrantsInvalidation,
  WARM_UI_CACHE_TTL_MS,
} from "../warmUiCache";
import { sameHarness, signInHostFromUi } from "../accountSignIn";
import { AccountSignInDialog } from "./AccountSignIn";
import {
  AVATAR_VARIANTS,
  avatarUnsupported,
  avatarVariantIndex,
  avatarVariantSeed,
  avatarWrite,
  fallbackAccessSummary,
  grantsView,
  readAccessSummary,
  readAgentLibrary,
  serverPatch,
  skillPatch,
  skillUsers,
  type AccessSummary,
  type AgentLibrary,
  type LibrarySkillSource,
  type ServerView,
  type SkillView,
} from "../agentProfileModel";
import {
  createMcpGrantsClient,
  explainEffectiveAccess,
  formatBlockedByReason,
  isEffectiveGrantLocked,
  overrideEffectForTarget,
  subscribeMcpHubChanged,
  type AgentToolRequirementsResponse,
  type McpGrantControlState,
  type McpGrantEffectiveResponse,
} from "../mcpGrantsApi";
import { findExactRuntimeForMember } from "./CompactingStrip";
import { openAgentPage } from "./NexusDirectory";
import { Switch } from "./kit";
import "./agentProfile.css";

export function Title({ icon, children, extra }: { icon: ReactNode; children: ReactNode; extra?: ReactNode }) {
  return (
    <div className="nx-ap-title">
      {icon}
      <h2>{children}</h2>
      {extra}
    </div>
  );
}

export function Kv({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="nx-ap-kv">
      <span>{label}</span>
      <strong>{children}</strong>
    </div>
  );
}

export function NotAvailable() {
  return <span className="nx-ap-missing">Not available yet</span>;
}

/* ---------- Avatar ---------- */

export function AvatarMark({ avatar, seed }: { avatar?: NexusAvatar; seed?: string }) {
  return avatar?.kind === "image" ? (
    <img className="nx-ap-avimg" src={avatar.dataUrl} alt="" />
  ) : (
    <Identicon name={seed ?? avatar?.seed ?? ""} className="nx-ap-avidc" />
  );
}

function AvatarPicker({
  name,
  identity,
  current,
  unsupported,
  busy,
  onUse,
  onClose,
  returnFocusTo,
}: {
  name: string;
  identity: string;
  current: number | null;
  unsupported: boolean;
  busy: boolean;
  onUse: (index: number) => void;
  onClose: () => void;
  returnFocusTo: HTMLElement | null;
}) {
  const [draft, setDraft] = useState<number | null>(current);
  if (typeof document === "undefined") return null;
  return createPortal(
    <ModalDialog
      title={`Avatar for ${name}`}
      onClose={onClose}
      closeOnOverlayMouseDown
      returnFocusTo={returnFocusTo}
      footer={
        <>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={unsupported || busy || draft === null}
            onClick={() => draft !== null && onUse(draft)}
          >
            Use avatar
          </Button>
        </>
      }
    >
      <div className="nx-ap-options" data-testid="nexus-avatar-options">
        {Array.from({ length: AVATAR_VARIANTS }, (_, i) => (
          <button
            key={i}
            type="button"
            aria-label={`Avatar ${i + 1}`}
            aria-pressed={draft === i}
            disabled={unsupported}
            onClick={() => setDraft(i)}
          >
            <AvatarMark seed={avatarVariantSeed(identity, i)} />
          </button>
        ))}
      </div>
      {unsupported ? (
        <p className="nx-ap-caption" role="status" data-testid="nexus-avatar-unsupported">
          Needs a newer Nexus. This Gateway can&apos;t store avatars yet.
        </p>
      ) : null}
    </ModalDialog>,
    document.body,
  );
}

/* ---------- Skills and tools ---------- */

const SOURCE: Record<LibrarySkillSource, { label: string; hint: string }> = {
  nexus: { label: "Nexus", hint: "Installed by Nexus at every launch" },
  user: { label: "Yours", hint: "Your skill (~/.claude/skills)" },
  project: { label: "Project", hint: "Project skill" },
  plugin: { label: "Plugin", hint: "Comes with a harness plugin" },
  role: { label: "Role", hint: "Comes with a role or the project" },
  scope: { label: "Config", hint: "Defined in the agent config" },
};

const KIND_LABEL: Record<ServerView["kind"], string> = { nexus: "Nexus", hub: "Hub", stdio: "stdio", http: "http" };

/** Rows shown before Show all. */
const SHOWN = 5;

type Write = (patch: RoleAgentConfigSetScopeInput) => void;
type HubGrantWrite = (target: string, next: McpGrantControlState) => void;
type HubToolsReset = (provider: string, tools: readonly string[]) => void;

function SkillRow({
  skill,
  servers,
  readOnly,
  hubReadOnly,
  write,
  onHubGrant,
  agentId,
}: {
  skill: SkillView;
  servers: readonly ServerView[];
  readOnly: boolean;
  hubReadOnly: boolean;
  write: Write;
  onHubGrant?: HubGrantWrite;
  agentId: string;
}) {
  const on = new Set(servers.filter((s) => s.on).map((s) => s.name));
  const src = SOURCE[skill.source];
  const needs = skill.needs.filter((n) => n !== skill.name);
  return (
    <div className="nx-ap-entry" data-on={skill.on} data-testid={`nexus-skill-${skill.name}`}>
      <div className="nx-ap-mainrow">
        <div className="nx-ap-item">
          <b title={skill.description || undefined}>{skill.name}</b>
          {skill.locked ? <Lock size={12} aria-hidden="true" /> : null}
          <span className="nx-ap-source" title={src.hint}>
            {src.label}
          </span>
        </div>
        <Switch
          checked={skill.on}
          label={`${skill.on ? "Revoke" : "Grant"} ${skill.name}`}
          disabled={skill.locked || readOnly}
          title={skill.locked ? "Always on" : undefined}
          onChange={(next) => write(skillPatch(agentId, skill.name, next))}
        />
      </div>
      {skill.tools.length || needs.length ? (
        <div className="nx-ap-tags">
          {skill.tools.map((t) => (
            <span key={t} className="nx-ap-tag" title="allowed-tools">
              <Terminal size={12} aria-hidden="true" />
              {t}
            </span>
          ))}
          {needs.map((n) => (
            <span key={n} className="nx-ap-tag" data-off={!on.has(n)} title={`Uses ${n}`}>
              <Plug size={12} aria-hidden="true" />
              {n}
            </span>
          ))}
        </div>
      ) : null}
      {skill.missing.map((n) => {
        const hubBlocked = n.hubGrantTarget ? n.canGrantForAgent === false : false;
        const blockedHint = n.hubGrantTarget ? formatBlockedByReason(n.blockedBy, !hubBlocked) : null;
        return (
          <div key={n.server} className="nx-ap-warning" data-testid={`nexus-skill-warning-${skill.name}-${n.server}`}>
            <Plug size={13} aria-hidden="true" />
            <span>
              Needs {n.server}
              {n.hubGrantTarget
                ? blockedHint
                  ? ` (${blockedHint})`
                  : ""
                : n.write
                  ? ""
                  : ", not set up"}
            </span>
            {n.hubGrantTarget && onHubGrant && !hubReadOnly ? (
              <button
                type="button"
                disabled={hubBlocked}
                title={blockedHint ?? undefined}
                onClick={() => onHubGrant(n.hubGrantTarget!, "allow")}
              >
                Turn on
              </button>
            ) : n.write && !readOnly ? (
              <button type="button" onClick={() => write(n.write!)}>
                Turn on
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function ServerRow({
  server,
  skills,
  readOnly,
  hubReadOnly,
  write,
  onHubGrant,
  onResetHubTools,
  agentId,
  open,
  onToggleOpen,
}: {
  server: ServerView;
  skills: readonly SkillView[];
  readOnly: boolean;
  hubReadOnly: boolean;
  write: Write;
  onHubGrant?: HubGrantWrite;
  onResetHubTools?: HubToolsReset;
  agentId: string;
  open: boolean;
  onToggleOpen: () => void;
}) {
  const users = skillUsers(server.name, skills);
  const reqLabels = server.requiredBy
    .filter((src) => !(src.kind === "skill" && users.includes(src.label)))
    .map((src) => `${src.kind}: ${src.label}`);
  // Only Hub servers enforce per-tool grants (nexus-mcp-hub); custom stdio/http servers are server-level only.
  const hubTools = server.kind === "hub" || server.kind === "nexus";
  const count = server.tools.length
    ? server.on && hubTools
      ? `${server.tools.length - server.offTools.size} of ${server.tools.length} tools`
      : `${server.tools.length} tools`
    : server.summary;
  const hubLocked = server.kind === "hub" && isEffectiveGrantLocked(server);
  const blockedHint =
    server.kind === "hub" ? formatBlockedByReason(server.blockedBy, server.globalEnabled) : null;
  const meta = [
    count,
    blockedHint,
    users.length ? `Used by ${users.join(", ")}` : null,
    reqLabels.length ? `Required by ${reqLabels.join(", ")}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const canOpen = (server.on || server.kind === "hub") && server.tools.length > 0;
  const shown = open && canOpen;
  const perTool = server.kind === "hub" && !hubReadOnly && Boolean(onHubGrant);
  const switchDisabled =
    server.locked ||
    (server.kind === "hub" ? hubReadOnly || !onHubGrant || hubLocked : readOnly);
  const switchTitle = server.locked
    ? "Always on"
    : blockedHint ?? undefined;
  return (
    <div
      className="nx-ap-entry"
      data-on={server.on}
      data-hub-locked={hubLocked || undefined}
      data-testid={`nexus-mcp-${server.name}`}
    >
      <div className="nx-ap-mainrow">
        <div className="nx-ap-item">
          <b>{server.name}</b>
          {server.locked || hubLocked ? <Lock size={12} aria-hidden="true" /> : null}
          <span className="nx-ap-source">{KIND_LABEL[server.kind]}</span>
        </div>
        <div className="nx-ap-row-actions">
          {server.kind === "hub" && server.hasAgentOverride && !hubReadOnly && onHubGrant ? (
            <button
              type="button"
              className="nx-ap-reset"
              aria-label={`Reset ${server.name} to default`}
              title="Clear explicit agent override and fall back to default policy"
              onClick={() => onHubGrant(server.name, "default")}
            >
              Reset to default
            </button>
          ) : null}
          <Switch
            checked={server.on}
            label={`${server.on ? "Revoke" : "Grant"} ${server.name}`}
            disabled={switchDisabled}
            title={switchTitle}
            onChange={(next) => {
              if (server.kind === "hub") {
                onHubGrant?.(server.name, next ? "allow" : "deny");
              } else {
                const patch = serverPatch(agentId, server, next);
                if (patch) write(patch);
              }
            }}
          />
        </div>
      </div>
      {canOpen ? (
        <button
          type="button"
          className="nx-ap-disclosure"
          aria-expanded={shown}
          aria-label={`Tools of ${server.name}`}
          onClick={onToggleOpen}
        >
          {meta}
          {shown ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        </button>
      ) : meta ? (
        <small className="nx-ap-meta">{meta}</small>
      ) : null}
      {shown ? (
        <>
          <div className="nx-ap-tags nx-ap-tools">
            {server.tools.map((tool) => {
              const t = tool.name;
              const allowed = !server.offTools.has(t);
              const toolLocked = server.kind === "hub" && isEffectiveGrantLocked(tool);
              const toolBlockedHint =
                server.kind === "hub" ? formatBlockedByReason(tool.blockedBy, tool.globalEnabled) : null;
              const hint = hubTools
                ? [tool.description, toolBlockedHint ?? (allowed ? "Allowed" : "Denied")]
                    .filter(Boolean)
                    .join(" · ")
                : tool.description;
              const icon = toolLocked ? (
                <Lock size={12} aria-hidden="true" />
              ) : allowed ? (
                <Check size={13} aria-hidden="true" />
              ) : (
                <Minus size={13} aria-hidden="true" />
              );
              return perTool ? (
                <button
                  key={t}
                  type="button"
                  className="nx-ap-tag"
                  aria-pressed={allowed}
                  disabled={toolLocked}
                  title={hint}
                  onClick={() => onHubGrant?.(`${server.name}/${t}`, allowed ? "deny" : "allow")}
                >
                  {icon}
                  {t}
                </button>
              ) : (
                <span key={t} className="nx-ap-tag" title={hint}>
                  {t}
                </span>
              );
            })}
          </div>
          {perTool && server.overriddenTools.size > 0 && onResetHubTools ? (
            <div className="nx-ap-tool-reset-row">
              <button
                type="button"
                className="nx-ap-reset"
                aria-label={`Reset tool overrides for ${server.name}`}
                onClick={() => onResetHubTools(server.name, [...server.overriddenTools])}
              >
                Reset {server.overriddenTools.size} tool {server.overriddenTools.size === 1 ? "override" : "overrides"} to default
              </button>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

type Kind = "all" | "skills" | "mcp";

function LibrarySection({
  kind,
  count,
  total,
  expanded,
  onToggle,
  children,
}: {
  kind: "skills" | "mcp";
  count: number;
  total: number;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section className="nx-ap-sec" data-testid={`nexus-profile-${kind}-list`}>
      <Title
        icon={kind === "skills" ? <Sparkles size={17} aria-hidden="true" /> : <Plug size={17} aria-hidden="true" />}
        extra={
          <>
            <span className="nx-ap-count">{count} on</span>
            {total > SHOWN ? (
              <button type="button" className="nx-ap-more" aria-expanded={expanded} onClick={onToggle}>
                {expanded ? "Show fewer" : `Show all ${total}`}
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            ) : null}
          </>
        }
      >
        {kind === "skills" ? "Skills" : "MCP servers"}
      </Title>
      {children}
    </section>
  );
}

function InlineEffectiveCheck({
  ui,
  agentId,
  agentName,
  gatewayUrl,
  sourceGeneration,
  offline,
  readOnly,
}: {
  ui: NexusUi;
  agentId: string;
  agentName: string;
  gatewayUrl?: string | null;
  sourceGeneration?: string | null;
  offline?: boolean;
  readOnly: boolean;
}) {
  const client = useMemo(
    () =>
      createMcpGrantsClient(ui.ctx.backend, {
        expectedGatewayUrl: gatewayUrl ?? undefined,
        expectedSourceGeneration: sourceGeneration ?? undefined,
      }),
    [ui, gatewayUrl, sourceGeneration],
  );
  const [effective, setEffective] = useState<McpGrantEffectiveResponse | null>(null);
  const [selectedProvider, setSelectedProvider] = useState("");
  const [selectedTool, setSelectedTool] = useState("");
  const [busy, setBusy] = useState(false);
  const reqSeq = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      reqSeq.current += 1;
    };
  }, []);

  const loadEffective = useCallback(async () => {
    const seq = ++reqSeq.current;
    if (!agentId || offline) return;
    try {
      const res = await client.effective(agentId);
      if (!mounted.current || seq !== reqSeq.current) return;
      if (res && Array.isArray(res.providers)) {
        setEffective(res);
      } else {
        setEffective(null);
      }
    } catch {
      if (mounted.current && seq === reqSeq.current) setEffective(null);
    }
  }, [client, agentId, offline]);

  useEffect(() => {
    setEffective(null);
    setSelectedProvider("");
    setSelectedTool("");
    void loadEffective();
  }, [loadEffective]);

  useEffect(() => {
    if (!agentId || offline) return;
    return subscribeMcpHubChanged((detail) => {
      if (detail.agentId && detail.agentId !== agentId) return;
      void loadEffective();
    });
  }, [agentId, offline, loadEffective]);

  const providers = effective?.providers ?? [];
  const activeProvider =
    providers.find((p) => p.providerId === selectedProvider) ?? providers[0] ?? null;
  const activeTool =
    selectedTool && activeProvider?.tools.some((t) => t.toolId === selectedTool) ? selectedTool : "";
  const answer =
    effective && activeProvider
      ? explainEffectiveAccess(effective, agentName, activeProvider.providerId, activeTool || null)
      : null;
  const target = activeProvider
    ? activeTool
      ? `${activeProvider.providerId}/${activeTool}`
      : activeProvider.providerId
    : "";
  const liveOverride =
    effective && target ? overrideEffectForTarget(effective.overrides, target) : null;

  const openFullMcpAccess = (tab?: "by-agent" | "by-tool" | "history") => {
    ui.ctx.nav.openSurface(
      "nexus",
      {
        view: "mcp-access",
        agentId,
        ...(tab ? { tab } : {}),
        ...(gatewayUrl ? { gatewayUrl } : {}),
      },
      { title: "Nexus" },
    );
  };

  const resetLiveOverride = async () => {
    if (!effective || !target || busy) return;
    setBusy(true);
    try {
      await client.reset({ agent: agentId, target, expectedRevision: effective.revision });
      await loadEffective();
    } catch (error) {
      ui.ctx.fail("nexus.mcp_grants_reset", error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="nx-ap-sec nx-ap-hub-check" data-testid="nexus-profile-mcp-check">
      <Title
        icon={<ShieldCheck size={17} aria-hidden="true" />}
        extra={
          <div className="nx-ap-hub-links">
            <Button
              variant="outline"
              size="sm"
              onClick={() => openFullMcpAccess("by-tool")}
            >
              By tool
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => openFullMcpAccess("history")}
            >
              History
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => openFullMcpAccess("by-agent")}
            >
              <ArrowUpRight size={14} aria-hidden="true" />
              MCP access
            </Button>
          </div>
        }
      >
        Can {agentName || "this agent"} call an MCP tool?
      </Title>
      {effective && activeProvider ? (
        <>
          <div className="nx-ap-hub-controls">
            <label className="nx-ap-hub-field">
              <span>Server</span>
              <Select
                aria-label="MCP server to check"
                data-chevron="native"
                value={activeProvider.providerId}
                onChange={(e) => {
                  setSelectedProvider(e.currentTarget.value);
                  setSelectedTool("");
                }}
              >
                {providers.map((p) => (
                  <option key={p.providerId} value={p.providerId}>
                    {humanProviderName(p.displayName, p.providerId)}
                    {p.online ? "" : " (offline)"}
                  </option>
                ))}
              </Select>
            </label>
            <label className="nx-ap-hub-field">
              <span>Tool</span>
              <Select
                aria-label="MCP tool to check"
                data-chevron="native"
                value={activeTool}
                onChange={(e) => setSelectedTool(e.currentTarget.value)}
              >
                <option value="">Any tool on {humanProviderName(activeProvider.displayName, activeProvider.providerId)}</option>
                {activeProvider.tools.map((t) => (
                  <option key={t.toolId} value={t.toolId}>
                    {humanizeEnumToken(t.toolId, "Tool")}
                  </option>
                ))}
              </Select>
            </label>
          </div>
          {answer ? (
            <div
              className="nx-ap-hub-verdict"
              data-verdict={answer.verdict}
              data-testid="nexus-profile-mcp-verdict"
            >
              <div className="nx-ap-hub-verdict-copy">
                <strong>{answer.headline}</strong>
                <small>{answer.detail}</small>
              </div>
              {liveOverride && !readOnly ? (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void resetLiveOverride()}
                >
                  Reset live override
                </Button>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <p className="nx-ap-caption">
          Open MCP access to inspect live Hub grants, check effective access across tools, or review grant history.
        </p>
      )}
    </section>
  );
}

export function SkillsAndTools({
  library,
  config,
  hubEffective,
  toolRequirements,
  readOnly,
  hubReadOnly,
  write,
  onHubGrant,
  onResetHubTools,
  agentId,
  ui,
  agentName,
  gatewayUrl,
  sourceGeneration,
  offline,
}: {
  library: AgentLibrary | null;
  config: RoleAgentConfigReadResult | null;
  hubEffective?: McpGrantEffectiveResponse | null;
  toolRequirements?: AgentToolRequirementsResponse | null;
  readOnly: boolean;
  hubReadOnly?: boolean;
  write: Write;
  onHubGrant?: HubGrantWrite;
  onResetHubTools?: HubToolsReset;
  agentId: string;
  ui?: NexusUi;
  agentName?: string;
  gatewayUrl?: string | null;
  sourceGeneration?: string | null;
  offline?: boolean;
}) {
  const [filter, setFilter] = useState("");
  const [kind, setKind] = useState<Kind>("all");
  const [grantedOnly, setGrantedOnly] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [openSet, setOpenSet] = useState<ReadonlySet<string>>(new Set());
  if (!library)
    return (
      <section className="nx-ap-sec">
        <p className="nx-ap-caption">Loading the library…</p>
      </section>
    );
  const view = grantsView(library, config, agentId, hubEffective, toolRequirements);
  const effectiveHubReadOnly = Boolean(hubReadOnly ?? (readOnly || offline));
  const q = filter.trim().toLowerCase();
  const keep = (name: string, on: boolean) => (!q || name.toLowerCase().includes(q)) && (!grantedOnly || on);
  const skills = view.skills.filter((s) => keep(s.name, s.on));
  const servers = view.servers.filter((s) => keep(s.name, s.on));
  const issues = view.skills.filter((s) => s.missing.length);
  const reset = () => setExpanded(new Set());
  const toggle = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };
  const none = <div className="nx-ap-empty">No matches</div>;
  return (
    <div data-testid="nexus-profile-skills">
      <div className="nx-ap-bar">
        <label className="nx-ap-search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="Filter"
            placeholder="Filter skills and servers"
            value={filter}
            onChange={(e) => {
              setFilter(e.currentTarget.value);
              reset();
            }}
          />
        </label>
        <span className="nx-ap-seg" role="group" aria-label="Show">
          {(
            [
              ["all", "All"],
              ["skills", "Skills"],
              ["mcp", "MCP"],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              aria-pressed={kind === k}
              onClick={() => {
                setKind(k);
                reset();
              }}
            >
              {label}
            </button>
          ))}
        </span>
        <button
          type="button"
          className="nx-ap-only"
          aria-pressed={grantedOnly}
          onClick={() => {
            setGrantedOnly(!grantedOnly);
            reset();
          }}
        >
          {grantedOnly ? <Check size={13} aria-hidden="true" /> : <Minus size={13} aria-hidden="true" />}
          Granted only
        </button>
      </div>
      {issues.length ? (
        <div className="nx-ap-issues">
          {issues.map((s) => (
            <button
              key={s.name}
              type="button"
              onClick={() => {
                setKind("all");
                setFilter(s.name);
                reset();
              }}
            >
              <Plug size={14} aria-hidden="true" />
              {s.name} needs {s.missing.map((n) => n.server).join(", ")}
              <ChevronRight size={12} aria-hidden="true" />
            </button>
          ))}
        </div>
      ) : null}
      <div className="nx-ap-pair nx-ap-library" data-single={kind !== "all"}>
        {kind !== "mcp" ? (
          <LibrarySection
            kind="skills"
            count={view.skills.filter((s) => s.on).length}
            total={skills.length}
            expanded={expanded.has("skills")}
            onToggle={() => setExpanded(toggle(expanded, "skills"))}
          >
            {(expanded.has("skills") ? skills : skills.slice(0, SHOWN)).map((s) => (
              <SkillRow
                key={s.name}
                skill={s}
                servers={view.servers}
                readOnly={readOnly}
                hubReadOnly={effectiveHubReadOnly}
                write={write}
                onHubGrant={onHubGrant}
                agentId={agentId}
              />
            ))}
            {!skills.length ? none : null}
          </LibrarySection>
        ) : null}
        {kind !== "skills" ? (
          <LibrarySection
            kind="mcp"
            count={view.servers.filter((s) => s.on).length}
            total={servers.length}
            expanded={expanded.has("mcp")}
            onToggle={() => setExpanded(toggle(expanded, "mcp"))}
          >
            {(expanded.has("mcp") ? servers : servers.slice(0, SHOWN)).map((s) => (
              <ServerRow
                key={s.name}
                server={s}
                skills={view.skills}
                readOnly={readOnly}
                hubReadOnly={effectiveHubReadOnly}
                write={write}
                onHubGrant={onHubGrant}
                onResetHubTools={onResetHubTools}
                agentId={agentId}
                open={openSet.has(s.name)}
                onToggleOpen={() => setOpenSet(toggle(openSet, s.name))}
              />
            ))}
            {!servers.length ? none : null}
          </LibrarySection>
        ) : null}
      </div>
      {ui && agentId && kind !== "skills" ? (
        <InlineEffectiveCheck
          ui={ui}
          agentId={agentId}
          agentName={agentName ?? agentId}
          gatewayUrl={gatewayUrl}
          sourceGeneration={sourceGeneration}
          offline={offline}
          readOnly={readOnly}
        />
      ) : null}
    </div>
  );
}

/* ---------- Access (read-only, D-119a) ---------- */

export function Access({
  snapshot,
  member: m,
  leading,
  permissionsBadge = false,
}: {
  snapshot: NexusSnapshot;
  member: NexusMember;
  /** The brief marks Permissions read-only too (agent-brief design); the profile does not. */
  permissionsBadge?: boolean;
  /** Rows the page puts above the permission mode, such as the brief's permission requests. */
  leading?: ReactNode;
}) {
  const driver = useRoleAgentDriver();
  const runtime = findExactRuntimeForMember(snapshot.runtimes, m);
  const cwd = runtime?.cwd ?? null;
  const agentId = m.agentId ?? "";
  const harness = harnessKind(m.agent);
  const [read, setRead] = useState<Readonly<{ key: string; access: AccessSummary }> | null>(null);
  const key = `${agentId}|${harness}|${cwd ?? ""}`;
  useEffect(() => {
    let live = true;
    readAccessSummary(driver, { agentId, harness, cwd }, { cwd })
      .catch(() => fallbackAccessSummary({ cwd }))
      .then((access) => {
        if (live) setRead({ key, access });
      });
    return () => {
      live = false;
    };
  }, [driver, agentId, harness, cwd, key]);
  if (!read || read.key !== key)
    return (
      <div className="nx-ap-pair nx-ap-access" data-testid="nexus-profile-access">
        <section className="nx-ap-sec">
          <p className="nx-ap-caption">Reading access…</p>
        </section>
      </div>
    );
  const access = read.access;
  const list = (items: readonly string[] | undefined | null) => (items?.length ? items.join(", ") : null);
  return (
    <div className="nx-ap-pair nx-ap-access" data-testid="nexus-profile-access">
      <section className="nx-ap-sec">
        <Title
          icon={<Folder size={17} aria-hidden="true" />}
          extra={
            <span className="nx-ap-read" title="Set by the harness at launch">
              <Lock size={13} aria-hidden="true" />
              Read only
            </span>
          }
        >
          Folders
        </Title>
        {access.folders.map((f) => (
          <div key={f.path} className="nx-ap-path" title={f.note}>
            <b>{f.kind}</b>
            <code>{f.path}</code>
          </div>
        ))}
        {!access.folders.length ? (
          <div className="nx-ap-path">
            <NotAvailable />
          </div>
        ) : null}
        <p className="nx-ap-caption">
          {access.notice ?? (access.folders.length ? "Nexus reports the working folder for this session." : "Nexus has not reported a working folder for this session.")}
        </p>
      </section>
      <section className="nx-ap-sec">
        <Title
          icon={<ShieldCheck size={17} aria-hidden="true" />}
          extra={
            permissionsBadge ? (
              <span className="nx-ap-read" title="Set by the harness at launch">
                <Lock size={13} aria-hidden="true" />
                Read only
              </span>
            ) : undefined
          }
        >
          Permissions
        </Title>
        {leading}
        <Kv label="Permission mode">
          {access.mode ? (
            <span title={access.mode.flag ?? undefined}>{access.mode.value}</span>
          ) : (
            <NotAvailable />
          )}
        </Kv>
        <Kv label="Network and web">
          {access.network ? list(access.network.map((n) => n.name)) : <NotAvailable />}
        </Kv>
        <Kv label="Hooks">
          {access.hooks ? (
            <span title={access.hooks.nexus.join(", ")}>
              {[access.hooks.nexus.length ? `Nexus · ${access.hooks.nexus.length}` : null, ...access.hooks.own]
                .filter(Boolean)
                .join(", ")}
            </span>
          ) : (
            <NotAvailable />
          )}
        </Kv>
        <Kv label="Plugins">{access.plugins ? list(access.plugins) ?? "None" : <NotAvailable />}</Kv>
        <Kv label="Allow and deny">
          {access.rules ? (
            [...access.rules.allow.map((r) => `Allow ${r}`), ...access.rules.deny.map((r) => `Deny ${r}`)].join(", ") ||
            "None"
          ) : (
            <NotAvailable />
          )}
        </Kv>
      </section>
    </div>
  );
}

/* ---------- Account ---------- */

export type AgentAccounts = Readonly<{
  /** undefined while reading, null when accounts are unavailable. */
  accounts: readonly AccountView[] | null | undefined;
  current: AccountView | undefined;
  busy: boolean;
  attach: (accountId: string) => void;
  /** Read the accounts again: one can be added outside this page. */
  reload: () => void;
  onChanged?: () => void;
  /** The agent's harness, for signing in another account. */
  harness?: string;
  switchError?: PlainAgentActionError | null;
  retrySwitch?: () => void;
}>;

/** This harness's accounts and the one attached to the agent (identity_attach_account). */
export function useAgentAccounts(
  ui: NexusUi,
  agentId: string | null | undefined,
  harness: string,
  onChanged?: () => void,
): AgentAccounts {
  const client = useMemo(() => createNexusManagerClient(ui.ctx.backend, { waitForLocalSource: () => typeof ui.waitForLocalAgentSource === "function" ? ui.waitForLocalAgentSource(null, null) : Promise.resolve("remote" as const) }), [ui]);
  const [accounts, setAccounts] = useState<AccountView[] | null>();
  const [busy, setBusy] = useState(false);
  const read = useRef(() => {});
  const reload = useCallback(() => read.current(), []);
  useEffect(() => {
    if (!agentId) {
      setAccounts(null);
      return;
    }
    // Sign-in and assignment can each trigger a reload. Only the latest read may win.
    let revision = 0;
    const reload = () => {
      const request = ++revision;
      void client.listAccounts().then((r) => {
        if (request !== revision) return;
        setAccounts(r.providerAvailable
          ? r.accounts.filter((a) => sameHarness(a.harness, harness) && a.status !== "archived")
          : null);
      }).catch(() => {
        if (request === revision) setAccounts(null);
      });
    };
    read.current = reload;
    reload();
    window.addEventListener(ACCOUNTS_CHANGED, reload);
    return () => {
      revision++;
      window.removeEventListener(ACCOUNTS_CHANGED, reload);
    };
  }, [client, harness, agentId]);
  const [switchError, setSwitchError] = useState<PlainAgentActionError | null>(null);
  const lastTargetRef = useRef<string | null>(null);
  const current = agentId ? accounts?.find((a) => a.attachedIdentities.some((i) => i.agentId === agentId)) : undefined;
  const attach = (id: string) => {
    if (!agentId || !id || id === current?.id) return;
    lastTargetRef.current = id;
    setBusy(true);
    setSwitchError(null);
    const agentName = ui.store.getSnapshot().members.find((m) => m.agentId === agentId)?.name ?? null;
    void client
      .attachIdentityAccount(agentId, id, true)
      .then(() => {
        setSwitchError(null);
        window.dispatchEvent(new Event(ACCOUNTS_CHANGED));
        onChanged?.();
      })
      .catch((error) => {
        const formatted = formatAgentActionError({
          action: "account_switch",
          agentName,
          error,
        });
        setSwitchError(formatted);
        ui.ctx.fail("nexus.identity_attach_account", attachPlainActionError(error, formatted));
      })
      .finally(() => setBusy(false));
  };
  const retrySwitch = () => {
    if (lastTargetRef.current) attach(lastTargetRef.current);
  };
  return { accounts, current, busy, attach, reload, harness, onChanged, switchError, retrySwitch };
}

const SIGN_IN_OPTION = "__nexus_sign_in__";

/** The one account for this harness, switched with replace. "Add account" starts the harness's own login (AccountSignIn). */
export function AccountField({
  ui,
  agentId,
  accounts: { accounts, current, busy, attach, harness, onChanged, switchError, retrySwitch },
  label = "Account",
  className,
}: {
  ui: NexusUi;
  agentId: string;
  accounts: AgentAccounts;
  label?: string;
  className?: string;
}) {
  const [signingIn, setSigningIn] = useState(false);
  const host = useMemo(() => signInHostFromUi(ui), [ui]);
  const dialog = signingIn && host ? (
    <AccountSignInDialog
      host={host}
      target={{ harness, preselectedAgentId: agentId }}
      onAssigned={(ids) => { if (ids.includes(agentId)) onChanged?.(); }}
      onClose={() => setSigningIn(false)}
    />
  ) : null;
  if (!accounts || (!accounts.length && !harness))
    return (
      <>
      {dialog}
      <button
        type="button"
        className={["nx-ap-acct nx-ap-acctlink", className].filter(Boolean).join(" ")}
        onClick={() =>
          ui.ctx.nav.openSurface("nexus", { view: "manager", section: "accounts", agentId }, { title: "Nexus" })
        }
      >
        <span>{label}</span>
        <strong>
          {accounts === undefined ? "Checking…" : accounts === null ? "Accounts are unavailable" : "No account yet"}
        </strong>
        <ChevronRight size={14} aria-hidden="true" />
      </button>
      </>
    );
  return (
    <>
    {dialog}
    <label className={["nx-ap-acct", className].filter(Boolean).join(" ")}>
      <span>{label}</span>
      <Select
        aria-label="Switch account"
        data-chevron="native"
        value={current?.id ?? ""}
        disabled={busy}
        onChange={(event) => {
          const value = event.currentTarget.value;
          if (value === SIGN_IN_OPTION) setSigningIn(true);
          else attach(value);
        }}
      >
        {!current ? <option value="">{accounts.length ? "Choose an account" : "No account yet"}</option> : null}
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.label}{current?.id === a.id ? " · Current" : ""}
          </option>
        ))}
        <option value={SIGN_IN_OPTION} disabled={!host}>Add account…</option>
      </Select>
    </label>
    {switchError ? (
      <div className="nx-error" role="alert">
        <div>{switchError.message}</div>
        {switchError.retryLabel ? (
          <button type="button" className="nx-ghostbtn" disabled={busy} onClick={retrySwitch}>
            {switchError.retryLabel}
          </button>
        ) : null}
        <ErrorDetails detail={switchError.technicalDetail} />
      </div>
    ) : null}
    </>
  );
}

/* ---------- Avatar face ---------- */

/** The hero avatar: opens the variant picker when this Gateway can store avatars. */
export function AgentFace({
  ui,
  snapshot,
  member: m,
  fallbackSeed,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember | null;
  /** Identicon seed when there is no roster member. */
  fallbackSeed?: string;
}) {
  const driver = useRoleAgentDriver();
  const [picking, setPicking] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  // The Gateway has no avatar route yet: learnt from the first write.
  const [avatarOld, setAvatarOld] = useState(false);
  const faceRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const offline = Boolean(snapshot.gatewayOffline);
  const gatewayUrl = snapshot.status?.gatewayUrl ?? "";
  const agentId = m?.agentId ?? "";
  const identity = m ? memberIdentity(m) : (fallbackSeed ?? "");
  const avatar: NexusAvatar = m
    ? avatarForMember(m, snapshot.avatars)
    : { kind: "identicon", identity, seed: identity };
  const remote = m ? isRemoteMember(m) : true;
  // a driver that reports the Gateway's avatar capability is asked
  // up front; an older driver falls back to learning it from the first write.
  const avatarSupported = driver?.supportsAgentAvatar ? driver.supportsAgentAvatar(gatewayUrl) : true;
  const needsNewer =
    Boolean(m) &&
    (avatarOld || (!avatarSupported && !offline && Boolean(gatewayUrl) && !remote && snapshot.status?.connected === true));
  const canSetAvatar =
    Boolean(m) && Boolean(driver?.setAgentAvatar) && Boolean(agentId) && !remote && !offline && Boolean(gatewayUrl) && !needsNewer;
  const useAvatar = (index: number) => {
    if (!driver?.setAgentAvatar || !m) return;
    if (index === avatarVariantIndex(avatar, identity)) {
      setPicking(false);
      return;
    }
    setAvatarBusy(true);
    void driver
      .setAgentAvatar({ agentId, name: m.name, gatewayUrl }, avatarWrite(identity, index))
      .then(() => {
        if (mounted.current) setPicking(false);
      })
      .catch((error) => {
        if (avatarUnsupported(error)) {
          if (mounted.current) setAvatarOld(true);
          return;
        }
        ui.ctx.fail("nexus.set_agent_avatar", error);
      })
      .finally(() => {
        if (mounted.current) setAvatarBusy(false);
      });
  };
  return (
    <>
      <button
        ref={faceRef}
        type="button"
        className="nx-ap-face"
        aria-label="Change avatar"
        title={needsNewer ? "Needs a newer Nexus" : canSetAvatar ? "Change avatar" : undefined}
        data-needs-newer={needsNewer || undefined}
        disabled={!canSetAvatar}
        onClick={() => setPicking(true)}
      >
        <span className="nx-ap-avatar">
          <AvatarMark avatar={avatar} />
        </span>
        <i aria-hidden="true">
          <Pencil size={12} />
        </i>
      </button>
      {picking && m ? (
        <AvatarPicker
          name={m.name}
          identity={identity}
          current={avatarVariantIndex(avatar, identity)}
          unsupported={avatarOld}
          busy={avatarBusy}
          onUse={useAvatar}
          onClose={() => setPicking(false)}
          returnFocusTo={faceRef.current}
        />
      ) : null}
    </>
  );
}

/* ---------- Grants ---------- */

export type AgentGrants = Readonly<{
  library: AgentLibrary | null;
  config: RoleAgentConfigReadResult | null;
  hubEffective: McpGrantEffectiveResponse | null;
  toolRequirements: AgentToolRequirementsResponse | null;
  readOnly: boolean;
  hubReadOnly: boolean;
  write: Write;
  hubGrant: HubGrantWrite;
  resetHubTools: HubToolsReset;
  nextBoot: boolean;
  markNextBoot: () => void;
  /** Read the config scopes and the Hub again. */
  reload: () => void;
  /** Why the last Hub change did not land, until the next one. The Hub is read again after a failure. */
  hubError: string | null;
  /** Granted skills and MCP servers, or null while the library loads. */
  granted: Readonly<{ skills: number; servers: number }> | null;
}>;

/** A stale revision asks for a review of what changed; anything else says what the Hub said. */
export function hubChangeError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error ?? "");
  return /revision|conflict|\b409\b/i.test(text)
    ? "Access changed in the Hub since you opened this. Review the current state, then try again."
    : `The Hub did not make this change. ${humanErrorMessage(error, "Try again.")}`;
}

/** The agent's library, config scopes (skills/custom MCP), and live MCP Hub grants. */
export function useAgentGrants(
  ui: NexusUi,
  member: NexusMember | null,
  runtimeCwd: string | null,
): AgentGrants {
  const driver = useRoleAgentDriver();
  const harness = harnessKind(member?.agent);
  const agentId = member?.agentId ?? "";
  const subscribeStore = useCallback(
    (listener: () => void) =>
      typeof ui.store?.subscribe === "function" ? ui.store.subscribe(listener) : () => {},
    [ui],
  );
  const readSourceEpoch = useCallback(
    () => ui.store?.getSnapshot?.().sourceEpoch,
    [ui],
  );
  const readGatewayUrl = useCallback(
    () => ui.store?.getSnapshot?.().status?.gatewayUrl ?? null,
    [ui],
  );
  const readSourceGeneration = useCallback(
    () => ui.store?.getSnapshot?.().status?.sourceGeneration ?? null,
    [ui],
  );
  const readOffline = useCallback(() => {
    const snap = ui.store?.getSnapshot?.();
    return Boolean(snap?.gatewayOffline) || snap?.status?.connected === false;
  }, [ui]);
  const sourceEpoch = useSyncExternalStore(subscribeStore, readSourceEpoch, readSourceEpoch);
  const gatewayUrl = useSyncExternalStore(subscribeStore, readGatewayUrl, readGatewayUrl);
  const sourceGeneration = useSyncExternalStore(subscribeStore, readSourceGeneration, readSourceGeneration);
  const offline = useSyncExternalStore(subscribeStore, readOffline, readOffline);
  const mcpClient = useMemo(
    () =>
      createMcpGrantsClient(ui.ctx.backend, {
        expectedGatewayUrl: gatewayUrl ?? undefined,
        expectedSourceGeneration: sourceGeneration ?? undefined,
      }),
    [ui, gatewayUrl, sourceGeneration],
  );
  const [invalidationTick, setInvalidationTick] = useState(0);
  const [hubTick, setHubTick] = useState(0);
  const onInvalidatedRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const listener = () => setInvalidationTick((n) => n + 1);
    onInvalidatedRef.current = listener;
    const off = subscribeAgentGrantsInvalidation(ui, listener);
    return () => {
      if (onInvalidatedRef.current === listener) onInvalidatedRef.current = null;
      off();
    };
  }, [ui]);
  useEffect(() => {
    if (!agentId) return;
    return subscribeMcpHubChanged((detail) => {
      if (detail.agentId && detail.agentId !== agentId) return;
      setHubTick((n) => n + 1);
    });
  }, [agentId]);
  const cacheKey = member ? `${harness}\u0000${agentId}\u0000${runtimeCwd ?? ""}` : "";
  const cachedInitial =
    cacheKey
      ? (() => {
          const entry = getAgentGrantsWarmCache(ui).get(cacheKey);
          return entry && entry.sourceEpoch === sourceEpoch && entry.driver === driver
            ? entry
            : null;
        })()
      : null;
  const [config, setConfig] = useState<RoleAgentConfigReadResult | null>(
    (cachedInitial?.config as RoleAgentConfigReadResult | null) ?? null,
  );
  const [library, setLibrary] = useState<AgentLibrary | null>(
    (cachedInitial?.library as AgentLibrary | null) ?? null,
  );
  const [hubEffective, setHubEffective] = useState<McpGrantEffectiveResponse | null>(
    (cachedInitial?.hubEffective as McpGrantEffectiveResponse | null) ?? null,
  );
  const [toolRequirements, setToolRequirements] = useState<AgentToolRequirementsResponse | null>(
    (cachedInitial?.toolRequirements as AgentToolRequirementsResponse | null) ?? null,
  );
  const [nextBoot, setNextBoot] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hubBusy, setHubBusy] = useState(false);
  const [hubError, setHubError] = useState<string | null>(null);

  // Only the newest read for this mounted agent may land; a slow earlier
  // read (or one from before a remount) is dropped.
  const request = useRef(0);
  const hubRequest = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      request.current += 1;
      hubRequest.current += 1;
    };
  }, []);

  const reload = useCallback(async () => {
    const id = ++request.current;
    if (!driver?.readAgentConfig || !agentId) {
      setConfig(null);
      return null;
    }
    const next = await driver.readAgentConfig({ harness, agentId }).catch(() => null);
    if (!mounted.current || id !== request.current) return undefined;
    setConfig(next);
    return next;
  }, [driver, harness, agentId]);

  const hasBackend = Boolean(ui.ctx?.backend);
  const isRemote = member ? isRemoteMember(member) : false;
  const reloadHub = useCallback(async () => {
    const id = ++hubRequest.current;
    if (!agentId || offline || !hasBackend || isRemote) {
      if (mounted.current && id === hubRequest.current) {
        setHubEffective(null);
        setToolRequirements(null);
      }
      return { effective: null as McpGrantEffectiveResponse | null, reqs: null as AgentToolRequirementsResponse | null };
    }
    const [effRes, reqRes] = await Promise.allSettled([
      mcpClient.effective(agentId),
      mcpClient.toolRequirements({ agentId, harness, cwd: runtimeCwd }),
    ]);
    if (!mounted.current || id !== hubRequest.current) return undefined;
    const nextEff =
      effRes.status === "fulfilled" && effRes.value && Array.isArray(effRes.value.providers)
        ? effRes.value
        : null;
    const nextReqs =
      reqRes.status === "fulfilled" && reqRes.value && Array.isArray(reqRes.value.requirements)
        ? reqRes.value
        : null;
    setHubEffective(nextEff);
    setToolRequirements(nextReqs);
    return { effective: nextEff, reqs: nextReqs };
  }, [agentId, offline, hasBackend, isRemote, mcpClient, harness, runtimeCwd]);

  useEffect(() => {
    let live = true;
    if (!member) {
      setConfig(null);
      setLibrary(null);
      setHubEffective(null);
      setToolRequirements(null);
      return;
    }
    const cached = getAgentGrantsWarmCache(ui).get(cacheKey);
    const hasMatchingCache =
      cached !== undefined && cached.sourceEpoch === sourceEpoch && cached.driver === driver;
    if (hasMatchingCache) {
      setConfig(cached.config as RoleAgentConfigReadResult | null);
      setLibrary(cached.library as AgentLibrary | null);
      if (cached.hubEffective !== undefined) {
        setHubEffective(cached.hubEffective as McpGrantEffectiveResponse | null);
      }
      if (cached.toolRequirements !== undefined) {
        setToolRequirements(cached.toolRequirements as AgentToolRequirementsResponse | null);
      }
      if (Date.now() - cached.cachedAtMs < WARM_UI_CACHE_TTL_MS && hubTick === 0) {
        return;
      }
    } else {
      setLibrary(null);
    }
    void Promise.all([reload(), reloadHub()]).then(([cfg, hub]) => {
      if (!live || cfg === undefined) return;
      const args = { harness, cwd: runtimeCwd, agentId };
      // A failed library read falls back to what the driver can still list.
      return readAgentLibrary(driver, args, cfg)
        .catch(() => readAgentLibrary(driver?.listSkills ? { listSkills: () => driver.listSkills!() } : null, args, cfg))
        .then((lib) => {
          if (!live) return;
          setLibrary(lib);
          if (lib !== null) {
            setAgentGrantsWarmEntry(ui, cacheKey, {
              sourceEpoch,
              driver,
              agentId,
              config: cfg,
              library: lib,
              hubEffective: hub?.effective ?? hubEffective,
              toolRequirements: hub?.reqs ?? toolRequirements,
              cachedAtMs: Date.now(),
            });
          }
        });
    });
    return () => {
      live = false;
    };
  }, [ui, cacheKey, sourceEpoch, driver, reload, reloadHub, harness, runtimeCwd, agentId, Boolean(member), invalidationTick, hubTick]);

  const readOnly = busy || !member || isRemoteMember(member) || !driver?.setAgentConfigScope || !agentId;
  const hubReadOnly = hubBusy || !member || isRemoteMember(member) || offline || !agentId;
  const write: Write = (patch) => {
    if (!driver?.setAgentConfigScope) return;
    setBusy(true);
    void driver
      .setAgentConfigScope(patch)
      .then(() => {
        // Agent-scoped writes invalidate every cwd variant for this agentId;
        // shared scopes (global/project/role) invalidate all cached agents.
        const scopeText = typeof patch.scope === "string" ? patch.scope : "";
        const skipListener = onInvalidatedRef.current;
        if (scopeText.startsWith("agent:") && agentId) {
          invalidateAgentGrantsCache(ui, agentId, { skipListener });
        } else {
          invalidateAgentGrantsCache(ui, undefined, { skipListener });
        }
        if (!mounted.current) return;
        setNextBoot(true);
        return Promise.all([reload(), reloadHub()]).then(([nextCfg, nextHub]) => {
          if (!mounted.current || nextCfg === undefined || !cacheKey) return;
          if (library) {
            setAgentGrantsWarmEntry(ui, cacheKey, {
              sourceEpoch,
              driver,
              agentId,
              config: nextCfg,
              library,
              hubEffective: nextHub?.effective ?? hubEffective,
              toolRequirements: nextHub?.reqs ?? toolRequirements,
              cachedAtMs: Date.now(),
            });
          }
        });
      })
      .catch((error) => ui.ctx.fail("nexus.agent_config_set_scope", error))
      .finally(() => {
        if (mounted.current) setBusy(false);
      });
  };
  const hubGrant: HubGrantWrite = (target, next) => {
    if (!agentId || !target || hubReadOnly) return;
    setHubBusy(true);
    setHubError(null);
    const expectedRevision = hubEffective?.revision;
    const call =
      next === "allow"
        ? mcpClient.grant({ agent: agentId, target, expectedRevision })
        : next === "deny"
          ? mcpClient.revoke({ agent: agentId, target, expectedRevision })
          : mcpClient.reset({ agent: agentId, target, expectedRevision });
    void call
      .then(async () => {
        const nextHub = await reloadHub();
        if (!mounted.current || !cacheKey || !library) return;
        setAgentGrantsWarmEntry(ui, cacheKey, {
          sourceEpoch,
          driver,
          agentId,
          config,
          library,
          hubEffective: nextHub?.effective ?? hubEffective,
          toolRequirements: nextHub?.reqs ?? toolRequirements,
          cachedAtMs: Date.now(),
        });
      })
      .catch((error) => {
        ui.ctx.fail(
          next === "allow"
            ? "nexus.mcp_grants_grant"
            : next === "deny"
              ? "nexus.mcp_grants_revoke"
              : "nexus.mcp_grants_reset",
          error,
        );
        if (mounted.current) setHubError(hubChangeError(error));
        void reloadHub();
      })
      .finally(() => {
        if (mounted.current) setHubBusy(false);
      });
  };
  const resetHubTools: HubToolsReset = (provider, tools) => {
    if (!agentId || !provider || !tools.length || hubReadOnly) return;
    setHubBusy(true);
    void (async () => {
      let revision = hubEffective?.revision;
      for (const tool of tools) {
        const res = await mcpClient.reset({
          agent: agentId,
          target: `${provider}/${tool}`,
          expectedRevision: revision,
        });
        if (typeof res?.revision === "number") revision = res.revision;
      }
      const nextHub = await reloadHub();
      if (!mounted.current || !cacheKey || !library) return;
      setAgentGrantsWarmEntry(ui, cacheKey, {
        sourceEpoch,
        driver,
        agentId,
        config,
        library,
        hubEffective: nextHub?.effective ?? hubEffective,
        toolRequirements: nextHub?.reqs ?? toolRequirements,
        cachedAtMs: Date.now(),
      });
    })()
      .catch((error) => {
        ui.ctx.fail("nexus.mcp_grants_reset", error);
        void reloadHub();
      })
      .finally(() => {
        if (mounted.current) setHubBusy(false);
      });
  };
  const granted = useMemo(() => {
    if (!library) return null;
    const v = grantsView(library, config, agentId, hubEffective, toolRequirements);
    return { skills: v.skills.filter((s) => s.on).length, servers: v.servers.filter((s) => s.on).length };
  }, [library, config, agentId, hubEffective, toolRequirements]);
  return {
    library,
    config,
    hubEffective,
    toolRequirements,
    readOnly,
    hubReadOnly,
    write,
    hubGrant,
    resetHubTools,
    nextBoot,
    markNextBoot: () => setNextBoot(true),
    reload: () => void Promise.all([reload(), reloadHub()]),
    hubError,
    granted,
  };
}

/** "Changes apply when <name> next starts", with Restart while the Gateway is reachable. */
export function NextBootNotice({ ui, member: m, offline }: { ui: NexusUi; member: NexusMember; offline: boolean }) {
  return (
    <div className="nx-ap-notice" role="status" data-testid="nexus-profile-next-boot">
      <RotateCcw size={16} aria-hidden="true" />
      <span>Changes apply when {m.name} next starts.</span>
      {offline ? null : (
        <Button variant="outline" onClick={() => openAgentPage(ui, "agent-actions", m)}>
          Restart
        </Button>
      )}
    </div>
  );
}

/** The working folder this member's exact runtime reports, if any. */
export function memberRuntimeCwd(snapshot: NexusSnapshot, m: NexusMember | null): string | null {
  return m ? (findExactRuntimeForMember(snapshot.runtimes, m)?.cwd ?? null) : null;
}
