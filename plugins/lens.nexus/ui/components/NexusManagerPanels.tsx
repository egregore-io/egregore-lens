// Manager · Identities, Proxy & tools, Secrets and the provider-missing state.
import { humanAgentName } from "@/lib/humanLabels";
import { AccessLead, NodeDiagram, InsetBox } from "./access/AccessKit";
import { useEffect, useState } from "react";
import {
  Blocks,
  Bot,
  Code2,
  KeyRound,
  Laptop,
  Link2,
  Lock,
  Mic,
  Plug,
  Route,
  Server,
  ShieldCheck,
  Volume2,
  Wrench,
} from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import { harnessLabel, type NexusRuntime } from "../model";
import type { AccountView, PluginBackend } from "../nexusManagerApi";
import { HarnessMark } from "./HarnessMark";
import { AgentAvatar, type NexusManagerMemberOption } from "./managerShared";
import {
  ListRow,
  Panel,
  StatePanel,
  StatusPill,
} from "./kit";

export function ProviderUnavailable({
  busy,
  onGateway,
  onRetry,
}: {
  busy: boolean;
  onGateway?: () => void;
  onRetry: () => void;
}) {
  return (
    <AccessLead
      data-testid="nexus-manager-no-provider"
      eyebrow="Nexus Manager"
      title="Connect a provider first"
      body="Check the Gateway, then try discovering your existing sign-ins again."
      action={
        <>
          {onGateway ? (
            <Button variant="outline" onClick={onGateway}>
              Gateway
            </Button>
          ) : null}
          <Button variant="primary" disabled={busy} onClick={onRetry}>
            Try again
          </Button>
        </>
      }
      diagram={<NodeDiagram nodes={[<Laptop size={22} />, <Plug size={22} />, <Server size={22} />]} />}
    />
  );
}

export function IdentityDirectory({
  accounts,
  identities,
  featured,
  loading,
  onOpenProfile,
  openAccount,
  openAttach,
}: {
  accounts: AccountView[];
  identities: NexusManagerMemberOption[];
  featured: AccountView | undefined;
  loading: boolean;
  onOpenProfile?: (agentId: string) => void;
  openAccount: (id: string) => void;
  openAttach: (id: string) => void;
}) {
  const rows = [...identities].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="nx-split" data-testid="nexus-manager-identities-section">
      <Panel title="Identity directory">
        {loading && !rows.length ? (
          <p className="nx-panel-note">Loading identities…</p>
        ) : !rows.length ? (
          <p className="nx-panel-note">No identities reported by this Gateway.</p>
        ) : (
          rows.map((agent) => {
            const attached = accounts.filter((account) =>
              account.attachedIdentities.some((a) => a.agentId === agent.agentId),
            );
            return (
              <ListRow
                key={agent.agentId}
                data-agent-id={agent.agentId}
                leading={<AgentAvatar seed={agent.avatar ?? agent.name} />}
                title={agent.name}
                subtitle={
                  attached.length
                    ? attached.map((account) => (
                        <span key={account.id} className="nx-mgr-inline">
                          <HarnessMark harness={account.harness} size={14} />
                          {account.label}
                        </span>
                      ))
                    : "No account attached"
                }
                trailing={
                  attached.length ? (
                    <StatusPill tone="good">Attached</StatusPill>
                  ) : (
                    <StatusPill>Not attached</StatusPill>
                  )
                }
                onClick={onOpenProfile ? () => onOpenProfile(agent.agentId) : undefined}
              />
            );
          })
        )}
      </Panel>
      <Panel title="Account binding">
        <NodeDiagram nodes={[<Bot size={22} />, <Link2 size={22} />, <Code2 size={22} />]} />
        <p className="nx-panel-note">
          A new session uses the account attached to its identity. Changes take effect on the next
          launch.
        </p>
        {featured ? (
          <div className="nx-page-actions">
            <Button variant="outline" onClick={() => openAccount(featured.id)}>
              Review {featured.label}
            </Button>
            <Button variant="primary" onClick={() => openAttach(featured.id)}>
              Attach
            </Button>
          </div>
        ) : null}
      </Panel>
    </div>
  );
}

function clock(stamp: number) {
  return new Date(stamp < 1e11 ? stamp * 1000 : stamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

type ProxyRoute = {
  sessionId: string | null;
  /** Null when the Gateway saw the session's traffic but no agent owns it. */
  agentId: string | null;
  agentName: string | null;
  harness: string | null;
  accountRef: string | null;
  active: boolean;
  startedAt: string | null;
};
type ProxyActivity = {
  available: true;
  requestsTotal: number;
  points: { start: string; count: number; errors: number }[];
  routes: ProxyRoute[];
};
type ProxyPolicy = {
  available: true;
  workspaceTools: { summary: string | null } | null;
  accountRouting: { summary: string | null } | null;
  secretRedaction: { enabled: boolean; bodyFreeTelemetry: boolean };
  rules: { id: string; title: string; summary: string | null }[];
};

const isProxyActivity = (v: unknown): v is ProxyActivity =>
  !!v && typeof v === "object" && (v as ProxyActivity).available === true &&
  Number.isFinite((v as ProxyActivity).requestsTotal) &&
  Array.isArray((v as ProxyActivity).points) && Array.isArray((v as ProxyActivity).routes);
/** A route with no agent gets a neutral session label: never a profile. */
const unassignedLabel = (route: ProxyRoute) => {
  const id = route.sessionId?.replace(/^s_/, "").slice(0, 8);
  if (id) return `Session ${id}`;
  return route.harness ? `${harnessLabel(route.harness)} session` : "Unassigned session";
};
const isProxyPolicy = (v: unknown): v is ProxyPolicy =>
  !!v && typeof v === "object" && (v as ProxyPolicy).available === true && Array.isArray((v as ProxyPolicy).rules);

/** Proxy traffic and policy, read only; null keeps the not-available state. */
function useProxyReads(backend: PluginBackend | undefined) {
  const [activity, setActivity] = useState<ProxyActivity | null>(null);
  const [policy, setPolicy] = useState<ProxyPolicy | null>(null);
  useEffect(() => {
    if (typeof backend?.invoke !== "function") return;
    let live = true;
    const read = <T,>(cmd: string, args: Record<string, unknown> | undefined, ok: (v: unknown) => v is T, set: (v: T | null) => void) =>
      void Promise.resolve(args ? backend.invoke<unknown>(cmd, args) : backend.invoke<unknown>(cmd)).then(
        (v) => { if (live) set(ok(v) ? v : null); },
        () => { if (live) set(null); },
      );
    read("admin_proxy_activity", { windowHours: 24, bucket: "30m" }, isProxyActivity, setActivity);
    read("admin_proxy_policy", undefined, isProxyPolicy, setPolicy);
    return () => {
      live = false;
    };
  }, [backend]);
  return { activity, policy };
}

function ProxyBars({ points }: { points: ProxyActivity["points"] }) {
  const max = Math.max(0, ...points.map((p) => p.count));
  const last = Math.max(1, points.length - 1);
  return (
    <div className="nx-mem-chart">
      <div className="nx-activity-bars nx-mem-bars" role="img" data-testid="nexus-proxy-bars"
        aria-label={`Requests per half hour today, busiest ${max}`}>
        {points.map((p, i) => (
          <i key={p.start} style={{ height: max ? `${(p.count / max) * 100}%` : "0%", opacity: (0.6 + (0.4 * i) / last).toFixed(2) }} />
        ))}
      </div>
      <div className="nx-mem-axis"><span>00:00</span><span>12:00</span><span>Now</span></div>
    </div>
  );
}

export function ProxySessions({
  backend,
  runtimes,
  accounts,
  identities,
  onOpenProfile,
  openIdentities,
}: {
  backend?: PluginBackend;
  runtimes: readonly NexusRuntime[];
  accounts: AccountView[];
  identities: Map<string, NexusManagerMemberOption>;
  onOpenProfile?: (agentId: string) => void;
  openIdentities: () => void;
}) {
  const [rules, setRules] = useState(false);
  const { activity, policy } = useProxyReads(backend);
  const running = runtimes.filter(
    (r) => !r.remote && !r.node && r.active !== false && !r.stoppedAt && r.agentId,
  );
  const accountLabel = (ref: string | null) =>
    (ref && accounts.find((a) => a.id === ref)?.label) || ref || "Account unknown";
  return (
    <>
      {activity ? (
        <AccessLead
          data-testid="nexus-manager-proxy-activity"
          eyebrow="Observed activity · Today"
          title={`${activity.requestsTotal.toLocaleString("en-US")} ${activity.requestsTotal === 1 ? "request" : "requests"}`}
          body="Counts cover traffic through this proxy. Allowances are reported separately."
          diagram={<ProxyBars points={activity.points} />}
        />
      ) : (
        <AccessLead
          data-testid="nexus-manager-proxy-activity"
          eyebrow="Observed activity · Today"
          title="Request counts unavailable"
          body="This Gateway does not report proxy traffic yet. Allowances are reported separately."
        />
      )}
      <div className="nx-split" data-testid="nexus-manager-proxy-section">
        <Panel title="Session routes">
          {activity ? (
            activity.routes.length ? (
              activity.routes.map((route, index) => {
                const agentId = route.agentId;
                const agent = agentId ? identities.get(agentId) : undefined;
                const started = route.startedAt ? Date.parse(route.startedAt) : NaN;
                const name = agentId ? humanAgentName(route.agentName, agentId) : unassignedLabel(route);
                return (
                  <ListRow
                    key={`${route.sessionId ?? index}:${agentId ?? ""}`}
                    data-agent-id={agentId ?? undefined}
                    data-unassigned-session={agentId ? undefined : route.sessionId ?? ""}
                    leading={agentId ? <AgentAvatar seed={agent?.avatar ?? name} />
                      : route.harness ? <HarnessMark harness={route.harness} size={18} /> : <Route size={17} aria-hidden="true" />}
                    title={`${name} → ${accountLabel(route.accountRef)}`}
                    subtitle={
                      <>
                        {route.harness ? <HarnessMark harness={route.harness} size={14} /> : null}
                        {Number.isFinite(started) ? `Started ${clock(started)}` : route.active ? "Running" : "Ended"}
                      </>
                    }
                    trailing={
                      <StatusPill tone={route.active ? "good" : "default"}>{route.active ? "Active" : "Ended"}</StatusPill>
                    }
                    onClick={agentId && onOpenProfile ? () => onOpenProfile(agentId) : undefined}
                  />
                );
              })
            ) : (
              <p className="nx-panel-note">No agent has sent traffic through this proxy today.</p>
            )
          ) : running.length ? (
            running.map((runtime) => {
              const agentId = runtime.agentId!;
              const agent = identities.get(agentId);
              const name = humanAgentName(agent?.name || runtime.name, agentId);
              const account = accounts.find(
                (a) =>
                  a.harness === runtime.harness &&
                  a.attachedIdentities.some((i) => i.agentId === agentId),
              );
              return (
                <ListRow
                  key={runtime.runtimeId ?? agentId}
                  data-agent-id={agentId}
                  leading={<AgentAvatar seed={agent?.avatar ?? name} />}
                  title={`${name} → ${account?.label ?? "No account attached"}`}
                  subtitle={
                    <>
                      <HarnessMark harness={runtime.harness} size={14} />
                      {runtime.startedAt ? `Started ${clock(runtime.startedAt)}` : "Running"}
                    </>
                  }
                  trailing={<StatusPill tone="good">Active</StatusPill>}
                  onClick={onOpenProfile ? () => onOpenProfile(agentId) : undefined}
                />
              );
            })
          ) : (
            <p className="nx-panel-note">No agents are running on this machine.</p>
          )}
        </Panel>
        <Panel title="Tool interception">
          <ListRow
            leading={<Wrench size={17} aria-hidden="true" />}
            title="Workspace tools"
            subtitle={policy?.workspaceTools?.summary ?? "Not reported by this Gateway yet"}
          />
          <ListRow
            leading={<Route size={17} aria-hidden="true" />}
            title="Account routing"
            subtitle={policy?.accountRouting?.summary ?? "Bound at launch"}
            chevron
            onClick={openIdentities}
          />
          <ListRow
            leading={<ShieldCheck size={17} aria-hidden="true" />}
            title="Policy details"
            subtitle="Read-only session rules"
            chevron
            selected={rules}
            onClick={() => setRules(!rules)}
          />
          {rules ? (
            policy ? (
              <InsetBox layout="stacked" testId="nexus-proxy-rules">
                {policy.rules.map((rule) => (
                  <p key={rule.id}>
                    <strong>{rule.title}</strong>
                    {rule.summary ? ` · ${rule.summary}` : null}
                  </p>
                ))}
                {policy.secretRedaction.enabled ? (
                  <p>Secrets are redacted{policy.secretRedaction.bodyFreeTelemetry ? "; request bodies are never recorded." : "."}</p>
                ) : null}
              </InsetBox>
            ) : (
              <InsetBox>Routing follows the account chosen when the session started.</InsetBox>
            )
          ) : null}
        </Panel>
      </div>
    </>
  );
}

type VoiceModel = { keyRef?: string | null; name: string; type: string };
type VaultSecret = {
  ref: string;
  label: string;
  linked: boolean;
  usedBy: { kind: string; label: string }[];
  agents: { agentId: string; name: string; project?: string | null }[];
};

function referenceName(ref: string) {
  const name = ref.replace(/^secret:\/\//, "").replace(/[-_.]+/g, " ").trim();
  return name ? name[0]!.toUpperCase() + name.slice(1) : ref;
}

function isVault(value: unknown): value is { available: true; secrets: VaultSecret[] } {
  if (!value || typeof value !== "object") return false;
  const v = value as { available?: unknown; secrets?: unknown };
  return (
    v.available === true &&
    Array.isArray(v.secrets) &&
    v.secrets.every(
      (x) => x && typeof x === "object" && typeof (x as VaultSecret).ref === "string" &&
        Array.isArray((x as VaultSecret).usedBy) && Array.isArray((x as VaultSecret).agents),
    )
  );
}

const agentCount = (n: number) => `Available to ${n === 1 ? "one agent" : n === 2 ? "two agents" : `${n} agents`}`;

/** Tool & API secrets: the Gateway vault inventory, merged with the
 * plugin's own voice references. Values never reach this view. */
export function SecretReferences({
  backend,
  openModel,
  onOpenProfile,
}: {
  backend: PluginBackend;
  openModel?: (name: string) => void;
  onOpenProfile?: (agentId: string) => void;
}) {
  const [models, setModels] = useState<VoiceModel[] | null>(null);
  const [vault, setVault] = useState<VaultSecret[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [revision, reload] = useState(0);
  useEffect(() => {
    let active = true;
    setModels(null);
    setFailed(false);
    void backend
      .invoke<{ models: VoiceModel[] }>("voice_models")
      .then((result) => {
        if (active) setModels(result.models);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    void Promise.resolve(backend.invoke<unknown>("admin_secrets_list")).then(
      (result) => {
        if (active) setVault(isVault(result) ? result.secrets : null);
      },
      () => {
        if (active) setVault(null);
      },
    );
    return () => {
      active = false;
    };
  }, [backend, revision]);
  const refs = (models ?? []).filter(
    (m) => m.keyRef && /^secret:\/\/[A-Za-z0-9_.-]{1,100}$/.test(m.keyRef),
  );
  const byRef = new Map((vault ?? []).map((v) => [v.ref, v]));
  const voiceRefs = new Set(refs.map((m) => m.keyRef!));
  const tools = (vault ?? []).filter((v) => !voiceRefs.has(v.ref));
  return (
    <div className="nx-split" data-testid="nexus-manager-secrets-section">
      <Panel title="Vault references">
        {failed ? (
          <StatePanel
            tone="error"
            title="Couldn't read voice settings"
            actions={
              <Button variant="outline" onClick={() => reload((n) => n + 1)}>
                Retry
              </Button>
            }
          />
        ) : !models ? (
          <p className="nx-panel-note">Loading references…</p>
        ) : (
          <>
            {refs.map((model) => {
              const linked = byRef.get(model.keyRef!)?.linked === true;
              return (
                <ListRow
                  key={`${model.type}:${model.name}`}
                  data-secret-ref={model.keyRef!}
                  leading={
                    model.type === "text-to-speech" ? (
                      <Volume2 size={17} aria-hidden="true" />
                    ) : (
                      <Mic size={17} aria-hidden="true" />
                    )
                  }
                  title={byRef.get(model.keyRef!)?.label ?? referenceName(model.keyRef!)}
                  subtitle={`Used by Voice · ${model.name}`}
                  trailing={
                    linked ? (
                      <StatusPill tone="good">Linked</StatusPill>
                    ) : (
                      <StatusPill tone="warning">Waiting for vault</StatusPill>
                    )
                  }
                  onClick={openModel ? () => openModel(model.name) : undefined}
                />
              );
            })}
            {tools.map((secret) => {
              const expanded = open === secret.ref;
              const used = secret.usedBy.map((u) => u.label).filter(Boolean);
              return (
                <div key={secret.ref} data-secret-ref={secret.ref}>
                  <ListRow
                    leading={<KeyRound size={17} aria-hidden="true" />}
                    title={secret.label || referenceName(secret.ref)}
                    subtitle={
                      secret.agents.length
                        ? agentCount(secret.agents.length)
                        : used.length
                          ? `Used by ${used.join(", ")}`
                          : "Not used yet"
                    }
                    trailing={
                      <StatusPill tone={secret.linked ? "good" : "warning"}>
                        {secret.linked ? "Linked" : "Not linked"}
                      </StatusPill>
                    }
                    selected={expanded}
                    onClick={
                      secret.agents.length ? () => setOpen(expanded ? null : secret.ref) : undefined
                    }
                  />
                  {expanded ? (
                    <InsetBox layout="stacked" testId="nexus-secret-agents">
                      {secret.agents.map((agent) => (
                        <ListRow
                          key={agent.agentId}
                          leading={<AgentAvatar seed={agent.name} />}
                          title={agent.name}
                          subtitle={agent.project ?? undefined}
                          onClick={onOpenProfile ? () => onOpenProfile(agent.agentId) : undefined}
                        />
                      ))}
                    </InsetBox>
                  ) : null}
                </div>
              );
            })}
            {!refs.length && !tools.length ? (
              <p className="nx-panel-note">
                {vault ? "No vault references yet." : "No voice model uses a vault reference."}
              </p>
            ) : null}
            {vault ? null : (
              <ListRow
                leading={<KeyRound size={17} aria-hidden="true" />}
                title="Tool references"
                subtitle="Not reported by this Gateway yet"
              />
            )}
          </>
        )}
      </Panel>
      <Panel title="Nexus vault">
        <NodeDiagram nodes={[<KeyRound size={22} />, <Lock size={22} />, <Blocks size={22} />]} />
        <p className="nx-panel-note">
          References point to values in the vault. Secret values stay out of this view.
        </p>
      </Panel>
    </div>
  );
}
