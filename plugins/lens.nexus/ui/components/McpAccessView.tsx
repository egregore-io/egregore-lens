/**
 * Nexus MCP Hub access management:
 *  - "Can X call Y?" effective access explanation (`mcp_grants_effective`)
 *  - By-agent & By-tool views with 3-state Allow / Deny / Default controls
 *  - Reset to default (single target or all overrides for an agent)
 *  - Grants audit history (`mcp_grants_audit`)
 *
 * Grants live strictly in the Nexus daemon; Lens holds zero grant state.
 */
import { humanAgentName, humanProviderName, humanizeEnumToken } from "@/lib/humanLabels";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Globe,
  Lock,
  Plug,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import { Button, Select } from "@/ui/design/primitives/controls";
import type { NexusUi } from "../runtime";
import type { NexusSnapshot } from "../store";
import { harnessLabel, isHumanMember, isRemoteMember, visibleMembers } from "../model";
import {
  buildToolCatalog,
  controlStateForTarget,
  createMcpGrantsClient,
  explainEffectiveAccess,
  formatAuditOp,
  formatAuditTarget,
  formatAuditTimestamp,
  formatBlockedByReason,
  formatDefaultPolicy,
  formatMcpGrantsError,
  isEffectiveGrantLocked,
  subscribeMcpHubChanged,
  type McpGrantAuditEntry,
  type McpGrantControlState,
  type McpGrantEffectiveResponse,
  type McpGrantGlobalResponse,
  type McpGrantListResponse,
} from "../mcpGrantsApi";
import { BackButton } from "./access/AccessKit";
import {
  DetailPage,
  PageHeader,
  Panel,
  SearchField,
  SegmentedTabs,
  StatePanel,
  StatusPill,
} from "./kit";
import "./mcpAccess.css";

export type McpAccessTab = "global" | "by-agent" | "by-tool" | "history";

export function normalizeMcpAccessTab(raw: unknown): McpAccessTab {
  if (raw === "global" || raw === "by-tool" || raw === "history") return raw;
  return "by-agent";
}

const VIEW_TABS: readonly { id: McpAccessTab; label: string }[] = [
  { id: "global", label: "Global" },
  { id: "by-agent", label: "By agent" },
  { id: "by-tool", label: "By tool" },
  { id: "history", label: "History" },
];

type AgentOption = Readonly<{
  agentId: string;
  name: string;
  subtitle: string;
}>;

function TriStateControl({
  value,
  disabled,
  allowDisabled = false,
  allowTitle,
  label,
  onSelect,
}: {
  value: McpGrantControlState;
  disabled: boolean;
  allowDisabled?: boolean;
  allowTitle?: string;
  label: string;
  onSelect: (next: McpGrantControlState) => void;
}) {
  const choices: readonly [McpGrantControlState, string][] = [
    ["allow", "Allow"],
    ["deny", "Deny"],
    ["default", "Default"],
  ];
  return (
    <span className="nx-mcp-tri" role="group" aria-label={label}>
      {choices.map(([choice, text]) => {
        const isLockedChoice = choice === "allow" && allowDisabled;
        return (
          <button
            key={choice}
            type="button"
            data-choice={choice}
            aria-pressed={value === choice}
            disabled={disabled || isLockedChoice}
            title={isLockedChoice ? allowTitle : undefined}
            onClick={() => {
              if (choice !== value) onSelect(choice);
            }}
          >
            {text}
          </button>
        );
      })}
    </span>
  );
}

export function McpAccessView({
  ui,
  snapshot,
  initialAgentId,
  initialTab,
  initialProvider,
  requestKey,
  onBack,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  initialAgentId?: string;
  initialTab?: McpAccessTab;
  initialProvider?: string;
  requestKey?: number;
  onBack: () => void;
}) {
  const gatewayUrl = snapshot.status?.gatewayUrl ?? null;
  const sourceGeneration = snapshot.status?.sourceGeneration ?? null;
  const offline = Boolean(snapshot.gatewayOffline) || snapshot.status?.connected === false;

  const client = useMemo(
    () =>
      createMcpGrantsClient(ui.ctx.backend, {
        expectedGatewayUrl: gatewayUrl ?? undefined,
        expectedSourceGeneration: sourceGeneration ?? undefined,
      }),
    [ui, gatewayUrl, sourceGeneration],
  );

  const [tab, setTab] = useState<McpAccessTab>(initialTab ?? "by-agent");
  const [grantsList, setGrantsList] = useState<McpGrantListResponse | null>(null);
  const [globalState, setGlobalState] = useState<McpGrantGlobalResponse | null>(null);
  const [globalLoading, setGlobalLoading] = useState(false);
  const [effectiveByAgent, setEffectiveByAgent] = useState<
    Readonly<Record<string, McpGrantEffectiveResponse>>
  >({});
  const [auditEntries, setAuditEntries] = useState<readonly McpGrantAuditEntry[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [selectedAgentId, setSelectedAgentId] = useState(initialAgentId?.trim() || "");
  const [checkAgentId, setCheckAgentId] = useState(initialAgentId?.trim() || "");
  const [checkProviderId, setCheckProviderId] = useState(initialProvider?.trim() || "");
  const [checkToolId, setCheckToolId] = useState("");
  const [toolProviderId, setToolProviderId] = useState(initialProvider?.trim() || "");
  const [toolId, setToolId] = useState("");
  const [search, setSearch] = useState("");
  const [expandedProviders, setExpandedProviders] = useState<ReadonlySet<string>>(new Set());

  const mounted = useRef(true);
  const listSeq = useRef(0);
  const globalSeq = useRef(0);
  const effSeq = useRef(0);
  const auditSeq = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (initialTab) setTab(initialTab);
  }, [initialTab, requestKey]);

  useEffect(() => {
    const nextAgent = initialAgentId?.trim() || "";
    if (!nextAgent) return;
    setSelectedAgentId(nextAgent);
    setCheckAgentId(nextAgent);
  }, [initialAgentId, requestKey]);

  useEffect(() => {
    const nextProvider = initialProvider?.trim() || "";
    if (!nextProvider) return;
    setCheckProviderId(nextProvider);
    setToolProviderId(nextProvider);
  }, [initialProvider, requestKey]);

  const agents = useMemo<readonly AgentOption[]>(() => {
    const map = new Map<string, AgentOption>();
    for (const member of visibleMembers(snapshot.members)) {
      if (!member.agentId || isHumanMember(member) || isRemoteMember(member)) continue;
      if (!map.has(member.agentId)) {
        map.set(member.agentId, {
          agentId: member.agentId,
          name: member.name,
          subtitle: harnessLabel(member.agent),
        });
      }
    }
    for (const grant of grantsList?.grants ?? []) {
      if (!map.has(grant.agentId)) {
        map.set(grant.agentId, {
          agentId: grant.agentId,
          name: humanAgentName(grant.agentName, grant.agentId),
          subtitle: "Saved override",
        });
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [snapshot.members, grantsList]);

  const activeAgentId = useMemo(() => {
    if (selectedAgentId && agents.some((a) => a.agentId === selectedAgentId)) {
      return selectedAgentId;
    }
    return agents[0]?.agentId ?? "";
  }, [selectedAgentId, agents]);

  const activeCheckAgentId = useMemo(() => {
    if (checkAgentId && agents.some((a) => a.agentId === checkAgentId)) {
      return checkAgentId;
    }
    return activeAgentId;
  }, [checkAgentId, agents, activeAgentId]);

  const agentLabelById = useMemo(() => {
    const out = new Map<string, string>();
    for (const a of agents) out.set(a.agentId, a.name);
    return out;
  }, [agents]);

  const loadGrantsList = useCallback(async (opts?: { preserveError?: boolean }) => {
    if (offline) {
      setLoading(false);
      return null;
    }
    const seq = ++listSeq.current;
    setLoading(true);
    try {
      const list = await client.list();
      if (!mounted.current || seq !== listSeq.current) return null;
      setGrantsList(list);
      if (!opts?.preserveError) setError(null);
      return list;
    } catch (err) {
      if (!mounted.current || seq !== listSeq.current) return null;
      if (!opts?.preserveError) setError(formatMcpGrantsError(err));
      return null;
    } finally {
      if (mounted.current && seq === listSeq.current) setLoading(false);
    }
  }, [client, offline]);

  const loadEffectiveForAgents = useCallback(
    async (agentIds: readonly string[]) => {
      if (offline) return;
      const unique = [...new Set(agentIds.filter(Boolean))];
      if (!unique.length) return;
      const seq = ++effSeq.current;
      const results = await Promise.allSettled(
        unique.map(async (id) => ({ id, report: await client.effective(id) })),
      );
      if (!mounted.current || seq !== effSeq.current) return;
      const updates: Record<string, McpGrantEffectiveResponse> = {};
      let firstError: unknown = null;
      for (const r of results) {
        if (r.status === "fulfilled" && r.value.report && Array.isArray(r.value.report.providers)) {
          updates[r.value.id] = r.value.report;
        } else if (r.status === "rejected" && firstError === null) {
          firstError = r.reason;
        }
      }
      if (Object.keys(updates).length > 0) {
        setEffectiveByAgent((prev) => ({ ...prev, ...updates }));
      } else if (firstError !== null) {
        setError(formatMcpGrantsError(firstError));
      }
    },
    [client, offline],
  );

  const loadGlobal = useCallback(async (opts?: { preserveError?: boolean }) => {
    if (offline) return null;
    const seq = ++globalSeq.current;
    setGlobalLoading(true);
    try {
      const res = await client.global();
      if (!mounted.current || seq !== globalSeq.current) return null;
      if (res && Array.isArray(res.providers)) {
        setGlobalState(res);
      }
      if (!opts?.preserveError) setError(null);
      return res;
    } catch (err) {
      if (!mounted.current || seq !== globalSeq.current) return null;
      if (!opts?.preserveError) setError(formatMcpGrantsError(err));
      return null;
    } finally {
      if (mounted.current && seq === globalSeq.current) setGlobalLoading(false);
    }
  }, [client, offline]);

  const loadAudit = useCallback(async (opts?: { preserveError?: boolean }) => {
    if (offline) return;
    const seq = ++auditSeq.current;
    setHistoryLoading(true);
    try {
      const res = await client.audit(50);
      if (!mounted.current || seq !== auditSeq.current) return;
      setAuditEntries(Array.isArray(res?.entries) ? res.entries : []);
      if (!opts?.preserveError) setError(null);
    } catch (err) {
      if (!mounted.current || seq !== auditSeq.current) return;
      if (!opts?.preserveError) setError(formatMcpGrantsError(err));
    } finally {
      if (mounted.current && seq === auditSeq.current) setHistoryLoading(false);
    }
  }, [client, offline]);

  // Initial load on mount / gateway change.
  useEffect(() => {
    setGrantsList(null);
    setGlobalState(null);
    setEffectiveByAgent({});
    setAuditEntries(null);
    void loadGrantsList();
  }, [loadGrantsList]);

  // Load global switches when entering Global tab.
  useEffect(() => {
    if (tab === "global") {
      void loadGlobal();
    }
  }, [tab, loadGlobal]);

  // Ensure the selected & check agents' effective reports are loaded.
  useEffect(() => {
    const targets =
      tab === "by-tool"
        ? agents.slice(0, 24).map((a) => a.agentId)
        : [activeAgentId, activeCheckAgentId];
    void loadEffectiveForAgents(targets);
  }, [tab, agents, activeAgentId, activeCheckAgentId, loadEffectiveForAgents]);

  // Load audit history when entering History tab.
  useEffect(() => {
    if (tab === "history") {
      void loadAudit();
    }
  }, [tab, loadAudit]);

  const toolCatalog = useMemo(
    () => buildToolCatalog(Object.values(effectiveByAgent), grantsList?.grants ?? []),
    [effectiveByAgent, grantsList],
  );

  const activeCheckProvider = useMemo(
    () =>
      toolCatalog.find((p) => p.providerId === checkProviderId) ?? toolCatalog[0] ?? null,
    [toolCatalog, checkProviderId],
  );
  const activeCheckTool = useMemo(
    () =>
      checkToolId && activeCheckProvider?.tools.includes(checkToolId) ? checkToolId : "",
    [checkToolId, activeCheckProvider],
  );

  const activeToolProvider = useMemo(
    () =>
      toolCatalog.find((p) => p.providerId === toolProviderId) ?? toolCatalog[0] ?? null,
    [toolCatalog, toolProviderId],
  );
  const activeToolId = useMemo(
    () => (toolId && activeToolProvider?.tools.includes(toolId) ? toolId : ""),
    [toolId, activeToolProvider],
  );

  const currentRevision = useMemo(() => {
    const revisions: number[] = [];
    if (typeof grantsList?.revision === "number") revisions.push(grantsList.revision);
    if (typeof globalState?.revision === "number") revisions.push(globalState.revision);
    for (const report of Object.values(effectiveByAgent)) {
      if (typeof report.revision === "number") revisions.push(report.revision);
    }
    return revisions.length ? Math.max(...revisions) : undefined;
  }, [grantsList, globalState, effectiveByAgent]);

  const refreshAll = useCallback(async (opts?: { preserveError?: boolean }) => {
    await loadGrantsList(opts);
    const targets =
      tab === "by-tool"
        ? agents.slice(0, 24).map((a) => a.agentId)
        : [activeAgentId, activeCheckAgentId];
    await loadEffectiveForAgents(targets);
    if (tab === "global") await loadGlobal(opts);
    if (tab === "history") await loadAudit(opts);
  }, [loadGrantsList, loadEffectiveForAgents, loadGlobal, loadAudit, tab, agents, activeAgentId, activeCheckAgentId]);

  // Live event-driven refresh on `mcp_hub.changed` (zero polling).
  useEffect(() => {
    if (offline) return;
    return subscribeMcpHubChanged(() => {
      void refreshAll({ preserveError: true });
    });
  }, [offline, refreshAll]);

  const toggleGlobal = async (target: string, enabled: boolean) => {
    if (!target || target === "*" || offline) return;
    const key = `global:${target}`;
    setBusyKey(key);
    setError(null);
    try {
      await client.setGlobal({
        target,
        enabled,
        expectedRevision: globalState?.revision ?? currentRevision,
      });
      await loadGlobal();
      await loadEffectiveForAgents([activeAgentId, activeCheckAgentId]);
    } catch (err) {
      setError(formatMcpGrantsError(err));
      await refreshAll({ preserveError: true });
    } finally {
      if (mounted.current) setBusyKey(null);
    }
  };

  const applyChoice = async (
    agentId: string,
    target: string,
    next: McpGrantControlState,
  ) => {
    if (!agentId || !target || offline) return;
    const key = `${agentId}:${target}`;
    setBusyKey(key);
    setError(null);
    try {
      const expectedRevision = currentRevision;
      if (next === "allow") {
        await client.grant({ agent: agentId, target, expectedRevision });
      } else if (next === "deny") {
        await client.revoke({ agent: agentId, target, expectedRevision });
      } else {
        await client.reset({ agent: agentId, target, expectedRevision });
      }
      await loadGrantsList();
      await loadEffectiveForAgents(
        tab === "by-tool" ? agents.slice(0, 24).map((a) => a.agentId) : [agentId, activeCheckAgentId],
      );
      if (tab === "history") await loadAudit();
    } catch (err) {
      setError(formatMcpGrantsError(err));
      // Re-sync after conflict or failure while preserving the error banner for the user.
      await refreshAll({ preserveError: true });
    } finally {
      if (mounted.current) setBusyKey(null);
    }
  };

  const resetAllForAgent = async (agentId: string) => {
    if (!agentId || offline) return;
    const key = `${agentId}:*reset-all*`;
    setBusyKey(key);
    setError(null);
    try {
      const expectedRevision = currentRevision;
      await client.reset({ agent: agentId, expectedRevision });
      await loadGrantsList();
      await loadEffectiveForAgents([agentId, activeCheckAgentId]);
      if (tab === "history") await loadAudit();
    } catch (err) {
      setError(formatMcpGrantsError(err));
      await refreshAll({ preserveError: true });
    } finally {
      if (mounted.current) setBusyKey(null);
    }
  };

  const toggleProviderOpen = (providerId: string) => {
    setExpandedProviders((prev) => {
      const next = new Set(prev);
      if (!next.delete(providerId)) next.add(providerId);
      return next;
    });
  };

  // Computed data for "Can X call Y?"
  const checkEffective = activeCheckAgentId ? effectiveByAgent[activeCheckAgentId] ?? null : null;
  const checkAnswer =
    checkEffective && activeCheckProvider
      ? explainEffectiveAccess(
          checkEffective,
          agentLabelById.get(activeCheckAgentId) ?? activeCheckAgentId,
          activeCheckProvider.providerId,
          activeCheckTool || null,
        )
      : null;
  const checkControlState: McpGrantControlState =
    checkEffective && checkAnswer
      ? controlStateForTarget(checkEffective.overrides, checkAnswer.target)
      : "default";

  // Computed data for By agent
  const agentEffective = activeAgentId ? effectiveByAgent[activeAgentId] ?? null : null;
  const q = search.trim().toLowerCase();
  const byAgentProviders = useMemo(() => {
    const providers = agentEffective?.providers ?? [];
    if (!q) return providers;
    return providers.filter(
      (p) =>
        p.providerId.toLowerCase().includes(q) ||
        p.displayName.toLowerCase().includes(q) ||
        p.tools.some((t) => t.toolId.toLowerCase().includes(q)),
    );
  }, [agentEffective, q]);

  const offlineOverrides = useMemo(() => {
    if (!agentEffective) return [];
    const liveIds = new Set(agentEffective.providers.map((p) => p.providerId));
    return agentEffective.overrides.filter((ov) => {
      const pid = ov.target.split("/")[0];
      const matchesSearch = !q || ov.target.toLowerCase().includes(q);
      return matchesSearch && (ov.target === "*" || !liveIds.has(pid));
    });
  }, [agentEffective, q]);

  // Computed data for By tool
  const selectedToolTarget = activeToolProvider
    ? activeToolId
      ? `${activeToolProvider.providerId}/${activeToolId}`
      : activeToolProvider.providerId
    : "";
  const filteredAgentsForTool = useMemo(() => {
    if (!q) return agents;
    return agents.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        a.agentId.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q),
    );
  }, [agents, q]);

  // Computed data for History
  const filteredAudit = useMemo(() => {
    const entries = auditEntries ?? [];
    if (!q) return entries;
    return entries.filter((entry) =>
      [
        entry.agentName,
        entry.agentId,
        entry.target,
        entry.actor,
        entry.op,
        entry.note,
      ].some((v) => v?.toLowerCase().includes(q)),
    );
  }, [auditEntries, q]);

  const filteredGlobalProviders = useMemo(() => {
    const providers = globalState?.providers ?? [];
    if (!q) return providers;
    return providers.filter(
      (p) =>
        p.providerId.toLowerCase().includes(q) ||
        p.displayName.toLowerCase().includes(q) ||
        p.tools.some((t) => t.toolId.toLowerCase().includes(q)),
    );
  }, [globalState, q]);

  const isBusy = busyKey !== null;

  return (
    <DetailPage className="nx-mcp-page" data-testid="nexus-mcp-access-view">
      <PageHeader
        before={<BackButton label="Nexus" onClick={onBack} />}
        title="MCP access"
        subtitle="Manage Nexus MCP Hub grants per agent or per tool, inspect effective access, and review grant history."
        actions={
          <Button
            variant="outline"
            disabled={offline || loading || historyLoading || isBusy}
            onClick={() => void refreshAll()}
          >
            <RefreshCw size={15} aria-hidden="true" />
            Refresh
          </Button>
        }
      />

      {offline ? (
        <StatePanel
          tone="unavailable"
          title="Nexus Gateway is offline"
          body="Reconnect to the local Gateway to inspect or update MCP Hub access grants."
        />
      ) : null}

      {error ? (
        <div className="nx-mcp-banner" data-tone="error" role="alert" data-testid="nexus-mcp-error">
          <span>{error}</span>
          <Button variant="outline" size="sm" onClick={() => void refreshAll()}>
            Retry
          </Button>
        </div>
      ) : null}

      {!offline ? (
        <>
          <Panel title="Can an agent call a tool?" data-testid="nexus-mcp-can-call">
            <div className="nx-mcp-check-grid">
              <label className="nx-mcp-field">
                <span>Agent</span>
                <Select
                  aria-label="Agent to check"
                  data-chevron="native"
                  value={activeCheckAgentId}
                  disabled={!agents.length}
                  onChange={(e) => setCheckAgentId(e.currentTarget.value)}
                >
                  {!agents.length ? <option value="">No local agents</option> : null}
                  {agents.map((a) => (
                    <option key={a.agentId} value={a.agentId}>
                      {a.name}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="nx-mcp-field">
                <span>MCP server</span>
                <Select
                  aria-label="MCP server to check"
                  data-chevron="native"
                  value={activeCheckProvider?.providerId ?? ""}
                  disabled={!toolCatalog.length}
                  onChange={(e) => {
                    setCheckProviderId(e.currentTarget.value);
                    setCheckToolId("");
                  }}
                >
                  {!toolCatalog.length ? <option value="">No Hub servers</option> : null}
                  {toolCatalog.map((p) => (
                    <option key={p.providerId} value={p.providerId}>
                      {p.displayName}
                      {p.online ? "" : " (offline)"}
                    </option>
                  ))}
                </Select>
              </label>
              <label className="nx-mcp-field">
                <span>Tool</span>
                <Select
                  aria-label="MCP tool to check"
                  data-chevron="native"
                  value={activeCheckTool}
                  disabled={!activeCheckProvider}
                  onChange={(e) => setCheckToolId(e.currentTarget.value)}
                >
                  <option value="">All tools (server-level)</option>
                  {(activeCheckProvider?.tools ?? []).map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </Select>
              </label>
            </div>
            {checkAnswer ? (
              <div
                className="nx-mcp-verdict"
                data-verdict={checkAnswer.verdict}
                data-testid="nexus-mcp-can-call-result"
              >
                <div className="nx-mcp-verdict-copy">
                  <div className="nx-mcp-verdict-line">
                    <StatusPill
                      tone={
                        checkAnswer.verdict === "allow"
                          ? "good"
                          : checkAnswer.verdict === "deny"
                            ? "warning"
                            : "default"
                      }
                    >
                      {checkAnswer.verdict === "allow"
                        ? "Allowed"
                        : checkAnswer.verdict === "deny"
                          ? "Denied"
                          : "Unreported"}
                    </StatusPill>
                    <strong>{checkAnswer.headline}</strong>
                  </div>
                  <small>
                    {checkAnswer.detail}
                    {formatBlockedByReason(checkAnswer.blockedBy, checkAnswer.globalEnabled)
                      ? ` · ${formatBlockedByReason(checkAnswer.blockedBy, checkAnswer.globalEnabled)}`
                      : ""}
                  </small>
                </div>
                <TriStateControl
                  value={checkControlState}
                  disabled={isBusy}
                  allowDisabled={isEffectiveGrantLocked(checkAnswer)}
                  allowTitle={formatBlockedByReason(checkAnswer.blockedBy, checkAnswer.globalEnabled) ?? undefined}
                  label={`Access for ${agentLabelById.get(activeCheckAgentId) ?? activeCheckAgentId} on ${checkAnswer.target}`}
                  onSelect={(next) => void applyChoice(activeCheckAgentId, checkAnswer.target, next)}
                />
              </div>
            ) : (
              <p className="nx-mcp-row-sub">
                {loading
                  ? "Reading effective access from Nexus…"
                  : "Select a local agent and Hub server to check effective access."}
              </p>
            )}
          </Panel>

          <SegmentedTabs
            ariaLabel="MCP access views"
            items={VIEW_TABS}
            value={tab}
            onChange={(next) => {
              setTab(next);
              setSearch("");
            }}
          />

          {tab === "global" ? (
            <Panel title="Global MCP Hub switches" data-testid="nexus-mcp-global">
              <div className="nx-mcp-toolbar">
                <div className="nx-mcp-toolbar-controls">
                  <SearchField
                    value={search}
                    onChange={setSearch}
                    label="Filter global servers or tools"
                    placeholder="Filter global servers or tools"
                  />
                </div>
                <div className="nx-mcp-toolbar-meta">
                  {globalState ? (
                    <>
                      <StatusPill tone="default">
                        {formatDefaultPolicy(globalState.defaultPolicy)}
                      </StatusPill>
                      {globalState.enforceDenyAll ? (
                        <StatusPill tone="warning">Deny-all enforced</StatusPill>
                      ) : null}
                      <StatusPill tone="default">r{globalState.revision}</StatusPill>
                    </>
                  ) : null}
                </div>
              </div>

              {globalLoading && !globalState ? (
                <StatePanel tone="loading" title="Loading global MCP Hub switches…" />
              ) : !globalState ? (
                <StatePanel
                  title="Global switches unavailable"
                  body="Could not read global MCP Hub enablement from Nexus."
                />
              ) : filteredGlobalProviders.length === 0 ? (
                <StatePanel
                  title={q ? "No matching servers or tools" : "No Hub servers reported"}
                  body={
                    q
                      ? "Try a different server or tool name."
                      : "Start or connect an MCP provider in Nexus MCP Hub to manage global switches."
                  }
                />
              ) : (
                <div className="nx-mcp-list">
                  {filteredGlobalProviders.map((provider) => {
                    const open = expandedProviders.has(`global:${provider.providerId}`) || Boolean(q);
                    return (
                      <article
                        key={provider.providerId}
                        className="nx-mcp-card"
                        data-testid={`nexus-mcp-global-provider-${provider.providerId}`}
                      >
                        <div className="nx-mcp-row">
                          <div className="nx-mcp-row-main">
                            <div className="nx-mcp-row-title">
                              <Globe size={15} aria-hidden="true" />
                              <strong>{humanProviderName(provider.displayName, provider.providerId)}</strong>
                              <StatusPill tone={provider.enabled ? "good" : "warning"}>
                                {provider.enabled ? "Enabled" : "Disabled globally"}
                              </StatusPill>
                              {!provider.online ? (
                                <StatusPill tone="default">Offline</StatusPill>
                              ) : null}
                            </div>
                            <span className="nx-mcp-row-sub">
                              {provider.pluginDisplayName || provider.pluginId || provider.source || "MCP Hub provider"}
                              {!provider.enabled ? " · Blocks all agents while disabled" : ""}
                            </span>
                          </div>
                          <span className="nx-mcp-tri" role="group" aria-label={`Global ${provider.providerId} switch`}>
                            <button
                              type="button"
                              data-choice="allow"
                              aria-pressed={provider.enabled}
                              disabled={isBusy}
                              onClick={() => {
                                if (!provider.enabled) void toggleGlobal(provider.providerId, true);
                              }}
                            >
                              Enabled
                            </button>
                            <button
                              type="button"
                              data-choice="deny"
                              aria-pressed={!provider.enabled}
                              disabled={isBusy}
                              onClick={() => {
                                if (provider.enabled) void toggleGlobal(provider.providerId, false);
                              }}
                            >
                              Disabled
                            </button>
                          </span>
                        </div>
                        {provider.tools.length > 0 ? (
                          <>
                            <button
                              type="button"
                              className="nx-mcp-disclosure"
                              aria-expanded={open}
                              onClick={() => toggleProviderOpen(`global:${provider.providerId}`)}
                            >
                              {open ? (
                                <ChevronDown size={14} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={14} aria-hidden="true" />
                              )}
                              {provider.tools.length}{" "}
                              {provider.tools.length === 1 ? "tool" : "tools"}
                            </button>
                            {open ? (
                              <div className="nx-mcp-tools">
                                {provider.tools.map((tool) => {
                                  const target = `${provider.providerId}/${tool.toolId}`;
                                  const toolEffectivelyOn = provider.enabled && tool.enabled;
                                  return (
                                    <div
                                      key={target}
                                      className="nx-mcp-tool-row"
                                      data-testid={`nexus-mcp-global-tool-${provider.providerId}-${tool.toolId}`}
                                    >
                                      <div className="nx-mcp-row-main">
                                        <div className="nx-mcp-row-title">
                                          <span>{humanizeEnumToken(tool.toolId, "Tool")}</span>
                                          <StatusPill tone={toolEffectivelyOn ? "good" : "warning"}>
                                            {toolEffectivelyOn
                                              ? "Enabled"
                                              : !provider.enabled
                                                ? "Provider disabled"
                                                : "Disabled globally"}
                                          </StatusPill>
                                        </div>
                                        <span className="nx-mcp-row-sub">{tool.wireName}</span>
                                      </div>
                                      <span className="nx-mcp-tri" role="group" aria-label={`Global ${target} switch`}>
                                        <button
                                          type="button"
                                          data-choice="allow"
                                          aria-pressed={tool.enabled}
                                          disabled={isBusy || !provider.enabled}
                                          title={!provider.enabled ? "Enable provider globally first" : undefined}
                                          onClick={() => {
                                            if (!tool.enabled) void toggleGlobal(target, true);
                                          }}
                                        >
                                          Enabled
                                        </button>
                                        <button
                                          type="button"
                                          data-choice="deny"
                                          aria-pressed={!tool.enabled}
                                          disabled={isBusy || !provider.enabled}
                                          title={!provider.enabled ? "Provider is disabled globally" : undefined}
                                          onClick={() => {
                                            if (tool.enabled) void toggleGlobal(target, false);
                                          }}
                                        >
                                          Disabled
                                        </button>
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            ) : null}
                          </>
                        ) : null}
                      </article>
                    );
                  })}
                </div>
              )}
            </Panel>
          ) : tab === "by-agent" ? (
            <Panel title="Access by agent" data-testid="nexus-mcp-by-agent">
              <div className="nx-mcp-toolbar">
                <div className="nx-mcp-toolbar-controls">
                  <label className="nx-mcp-field">
                    <span>Agent</span>
                    <Select
                      aria-label="Select agent"
                      data-chevron="native"
                      value={activeAgentId}
                      disabled={!agents.length}
                      onChange={(e) => setSelectedAgentId(e.currentTarget.value)}
                    >
                      {!agents.length ? <option value="">No local agents</option> : null}
                      {agents.map((a) => (
                        <option key={a.agentId} value={a.agentId}>
                          {a.name}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <SearchField
                    value={search}
                    onChange={setSearch}
                    label="Filter servers or tools"
                    placeholder="Filter servers or tools"
                  />
                </div>
                <div className="nx-mcp-toolbar-meta">
                  {agentEffective ? (
                    <StatusPill tone="default">
                      {formatDefaultPolicy(agentEffective.defaultPolicy)}
                    </StatusPill>
                  ) : null}
                  {agentEffective && agentEffective.overrides.length > 0 ? (
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={isBusy}
                      data-testid="nexus-mcp-reset-all"
                      onClick={() => void resetAllForAgent(activeAgentId)}
                    >
                      <RotateCcw size={14} aria-hidden="true" />
                      Reset all ({agentEffective.overrides.length}) to default
                    </Button>
                  ) : null}
                </div>
              </div>

              {loading && !agentEffective ? (
                <StatePanel tone="loading" title="Loading MCP grants…" />
              ) : !activeAgentId ? (
                <StatePanel
                  title="No local agents found"
                  body="Launch or connect a local agent to manage its MCP Hub access."
                />
              ) : !agentEffective ? (
                <StatePanel
                  title="Effective grants unavailable"
                  body="Could not read effective MCP Hub grants for this agent from Nexus."
                />
              ) : byAgentProviders.length === 0 && offlineOverrides.length === 0 ? (
                <StatePanel
                  title={q ? "No matching servers or tools" : "No Hub servers reported"}
                  body={
                    q
                      ? "Try a different server or tool name."
                      : "Start or connect an MCP provider in Nexus MCP Hub to manage per-server and per-tool access."
                  }
                />
              ) : (
                <div className="nx-mcp-list">
                  {byAgentProviders.map((provider) => {
                    const state = controlStateForTarget(
                      agentEffective.overrides,
                      provider.providerId,
                    );
                    const open = expandedProviders.has(provider.providerId) || Boolean(q);
                    const providerLocked = isEffectiveGrantLocked(provider);
                    const providerBlockReason = formatBlockedByReason(
                      provider.blockedBy,
                      provider.globalEnabled,
                    );
                    return (
                      <article
                        key={provider.providerId}
                        className="nx-mcp-card"
                        data-testid={`nexus-mcp-provider-${provider.providerId}`}
                      >
                        <div className="nx-mcp-row">
                          <div className="nx-mcp-row-main">
                            <div className="nx-mcp-row-title">
                              <Plug size={15} aria-hidden="true" />
                              <strong>{humanProviderName(provider.displayName, provider.providerId)}</strong>
                              <StatusPill tone={provider.allowed ? "good" : "warning"}>
                                {provider.allowed ? "Allowed" : "Denied"}
                              </StatusPill>
                              {providerLocked ? (
                                <StatusPill tone="default">
                                  <Lock size={11} aria-hidden="true" /> {providerBlockReason ?? "Locked"}
                                </StatusPill>
                              ) : null}
                              {!provider.online ? (
                                <StatusPill tone="default">Offline</StatusPill>
                              ) : null}
                            </div>
                            <span className="nx-mcp-row-sub">
                              {provider.reason}
                              {provider.matchedTarget ? ` · ${provider.matchedTarget}` : ""}
                            </span>
                          </div>
                          <TriStateControl
                            value={state}
                            disabled={isBusy}
                            allowDisabled={providerLocked}
                            allowTitle={providerBlockReason ?? undefined}
                            label={`${provider.providerId} access`}
                            onSelect={(next) =>
                              void applyChoice(activeAgentId, provider.providerId, next)
                            }
                          />
                        </div>
                        {provider.tools.length > 0 ? (
                          <>
                            <button
                              type="button"
                              className="nx-mcp-disclosure"
                              aria-expanded={open}
                              onClick={() => toggleProviderOpen(provider.providerId)}
                            >
                              {open ? (
                                <ChevronDown size={14} aria-hidden="true" />
                              ) : (
                                <ChevronRight size={14} aria-hidden="true" />
                              )}
                              {provider.tools.length}{" "}
                              {provider.tools.length === 1 ? "tool" : "tools"}
                            </button>
                            {open ? (
                              <div className="nx-mcp-tools">
                                {provider.tools.map((tool) => {
                                  const target = `${provider.providerId}/${tool.toolId}`;
                                  const toolState = controlStateForTarget(
                                    agentEffective.overrides,
                                    target,
                                  );
                                  const toolLocked = isEffectiveGrantLocked(tool);
                                  const toolBlockReason = formatBlockedByReason(
                                    tool.blockedBy,
                                    tool.globalEnabled,
                                  );
                                  return (
                                    <div
                                      key={target}
                                      className="nx-mcp-tool-row"
                                      data-testid={`nexus-mcp-tool-${provider.providerId}-${tool.toolId}`}
                                    >
                                      <div className="nx-mcp-row-main">
                                        <div className="nx-mcp-row-title">
                                          <span>{humanizeEnumToken(tool.toolId, "Tool")}</span>
                                          <StatusPill tone={tool.allowed ? "good" : "warning"}>
                                            {tool.allowed ? "Allowed" : "Denied"}
                                          </StatusPill>
                                          {toolLocked ? (
                                            <StatusPill tone="default">
                                              <Lock size={11} aria-hidden="true" /> {toolBlockReason ?? "Locked"}
                                            </StatusPill>
                                          ) : null}
                                        </div>
                                        <span className="nx-mcp-row-sub">
                                          {tool.reason}
                                          {tool.matchedTarget ? ` · ${tool.matchedTarget}` : ""}
                                        </span>
                                      </div>
                                      <TriStateControl
                                        value={toolState}
                                        disabled={isBusy}
                                        allowDisabled={toolLocked}
                                        allowTitle={toolBlockReason ?? undefined}
                                        label={`${target} access`}
                                        onSelect={(next) =>
                                          void applyChoice(activeAgentId, target, next)
                                        }
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            ) : null}
                          </>
                        ) : null}
                      </article>
                    );
                  })}

                  {offlineOverrides.map((ov) => (
                    <article
                      key={ov.target}
                      className="nx-mcp-card"
                      data-testid={`nexus-mcp-override-${ov.target}`}
                    >
                      <div className="nx-mcp-row">
                        <div className="nx-mcp-row-main">
                          <div className="nx-mcp-row-title">
                            <code>{ov.target}</code>
                            <StatusPill tone={ov.effect === "allow" ? "good" : "warning"}>
                              {ov.effect === "allow" ? "Allowed" : "Denied"}
                            </StatusPill>
                            <StatusPill tone="default">Not connected</StatusPill>
                          </div>
                          <span className="nx-mcp-row-sub">
                            Explicit override saved by {ov.updatedBy}
                            {ov.note ? ` · ${ov.note}` : ""}
                          </span>
                        </div>
                        <TriStateControl
                          value={ov.effect}
                          disabled={isBusy}
                          label={`${ov.target} access`}
                          onSelect={(next) => void applyChoice(activeAgentId, ov.target, next)}
                        />
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </Panel>
          ) : tab === "by-tool" ? (
            <Panel title="Access by tool" data-testid="nexus-mcp-by-tool">
              <div className="nx-mcp-toolbar">
                <div className="nx-mcp-toolbar-controls">
                  <label className="nx-mcp-field">
                    <span>MCP server</span>
                    <Select
                      aria-label="MCP server for By tool view"
                      data-chevron="native"
                      value={activeToolProvider?.providerId ?? ""}
                      disabled={!toolCatalog.length}
                      onChange={(e) => {
                        setToolProviderId(e.currentTarget.value);
                        setToolId("");
                      }}
                    >
                      {!toolCatalog.length ? <option value="">No Hub servers</option> : null}
                      {toolCatalog.map((p) => (
                        <option key={p.providerId} value={p.providerId}>
                          {p.displayName}
                          {p.online ? "" : " (offline)"}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <label className="nx-mcp-field">
                    <span>Tool</span>
                    <Select
                      aria-label="MCP tool for By tool view"
                      data-chevron="native"
                      value={activeToolId}
                      disabled={!activeToolProvider}
                      onChange={(e) => setToolId(e.currentTarget.value)}
                    >
                      <option value="">All tools (server-level)</option>
                      {(activeToolProvider?.tools ?? []).map((t) => (
                        <option key={t} value={t}>
                          {t}
                        </option>
                      ))}
                    </Select>
                  </label>
                  <SearchField
                    value={search}
                    onChange={setSearch}
                    label="Filter agents"
                    placeholder="Filter agents"
                  />
                </div>
                {activeToolProvider ? (
                  <div className="nx-mcp-toolbar-meta">
                    <StatusPill tone={activeToolProvider.online ? "good" : "default"}>
                      {activeToolProvider.online ? "Connected" : "Offline"}
                    </StatusPill>
                    <code>{selectedToolTarget}</code>
                  </div>
                ) : null}
              </div>

              {!activeToolProvider ? (
                <StatePanel
                  title="No MCP servers reported"
                  body="Connect a provider in Nexus MCP Hub to compare access across agents."
                />
              ) : filteredAgentsForTool.length === 0 ? (
                <StatePanel
                  title={q ? "No matching agents" : "No local agents"}
                  body={q ? "Try another agent name." : "Launch an agent to configure its MCP access."}
                />
              ) : (
                <div className="nx-mcp-list">
                  {filteredAgentsForTool.map((agent) => {
                    const eff = effectiveByAgent[agent.agentId] ?? null;
                    const overrides =
                      eff?.overrides ??
                      (grantsList?.grants ?? []).filter((g) => g.agentId === agent.agentId);
                    const state = controlStateForTarget(overrides, selectedToolTarget);
                    const explanation = eff
                      ? explainEffectiveAccess(
                          eff,
                          agent.name,
                          activeToolProvider.providerId,
                          activeToolId || null,
                        )
                      : null;
                    return (
                      <article
                        key={agent.agentId}
                        className="nx-mcp-card"
                        data-testid={`nexus-mcp-bytool-agent-${agent.agentId}`}
                      >
                        <div className="nx-mcp-row">
                          <div className="nx-mcp-row-main">
                            <div className="nx-mcp-row-title">
                              <strong>{agent.name}</strong>
                              <span className="nx-mcp-row-sub">{agent.subtitle}</span>
                              {explanation ? (
                                <StatusPill
                                  tone={
                                    explanation.verdict === "allow"
                                      ? "good"
                                      : explanation.verdict === "deny"
                                        ? "warning"
                                        : "default"
                                  }
                                >
                                  {explanation.verdict === "allow"
                                    ? "Allowed"
                                    : explanation.verdict === "deny"
                                      ? "Denied"
                                      : "Unreported"}
                                </StatusPill>
                              ) : null}
                            </div>
                            <span className="nx-mcp-row-sub">
                              {explanation
                                ? explanation.detail
                                : state === "default"
                                  ? formatDefaultPolicy(grantsList?.defaultPolicy)
                                  : `Explicit ${state} override on ${selectedToolTarget}`}
                            </span>
                          </div>
                          <TriStateControl
                            value={state}
                            disabled={isBusy}
                            allowDisabled={explanation ? isEffectiveGrantLocked(explanation) : false}
                            allowTitle={
                              explanation
                                ? formatBlockedByReason(explanation.blockedBy, explanation.globalEnabled) ?? undefined
                                : undefined
                            }
                            label={`${agent.name} access to ${selectedToolTarget}`}
                            onSelect={(next) =>
                              void applyChoice(agent.agentId, selectedToolTarget, next)
                            }
                          />
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </Panel>
          ) : (
            <Panel
              title="Access history"
              action={
                <Button
                  variant="outline"
                  size="sm"
                  disabled={historyLoading}
                  onClick={() => void loadAudit()}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                  Refresh history
                </Button>
              }
              data-testid="nexus-mcp-history"
            >
              <div className="nx-mcp-toolbar">
                <SearchField
                  value={search}
                  onChange={setSearch}
                  label="Filter access history"
                  placeholder="Filter by agent, server, tool or actor"
                />
                {typeof grantsList?.revision === "number" ? (
                  <StatusPill tone="default">Revision {grantsList.revision}</StatusPill>
                ) : null}
              </div>

              {historyLoading && auditEntries === null ? (
                <StatePanel tone="loading" title="Loading access history…" />
              ) : filteredAudit.length === 0 ? (
                <StatePanel
                  title={q ? "No matching history entries" : "No access changes recorded yet"}
                  body={
                    q
                      ? "Try clearing the filter."
                      : "Grant, revoke, or reset changes recorded by Nexus MCP Hub will appear here."
                  }
                />
              ) : (
                <div className="nx-mcp-list">
                  {filteredAudit.map((entry, idx) => {
                    const op = formatAuditOp(entry);
                    return (
                      <article
                        key={`${entry.revision}:${entry.at}:${idx}`}
                        className="nx-mcp-card"
                        data-testid={`nexus-mcp-audit-${entry.revision}`}
                      >
                        <div className="nx-mcp-row-title">
                          <ShieldCheck size={14} aria-hidden="true" />
                          <StatusPill tone={op.tone}>{op.label}</StatusPill>
                          <strong>{entry.agentName || entry.agentId}</strong>
                          <code>{formatAuditTarget(entry)}</code>
                        </div>
                        <div className="nx-mcp-audit-meta">
                          <span>By {entry.actor}</span>
                          <span>·</span>
                          <span>{formatAuditTimestamp(entry.at)}</span>
                          <span>·</span>
                          <span>r{entry.revision}</span>
                        </div>
                        {entry.note ? <p className="nx-mcp-audit-note">{entry.note}</p> : null}
                      </article>
                    );
                  })}
                </div>
              )}
            </Panel>
          )}
        </>
      ) : null}
    </DetailPage>
  );
}
