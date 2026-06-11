import "./app-pages.css";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Bot,
  Boxes,
  Check,
  CircleAlert,
  Loader2,
  Play,
  Plus,
  Save,
  Trash2,
} from "lucide-react";
import {
  Button,
  Input,
  Select,
  Textarea,
} from "@/ui/design/primitives";
import { ConfirmDialog } from "@/ui/design/patterns";
import { useSubscribe } from "@/lib/useSubscribe";
import { useAppPageNavigation } from "./appPageNavigation";
import type {
  AgentDefinition,
  AgentDirective,
  AgentMeta,
  AgentResolvedRuntime,
} from "@/ports";
import type { ProfileMeta } from "@/ports";
import { useAgentPort } from "@/stores/ai/agents";
import { useSessionChromePort } from "@/stores/session/sessionChrome";

type AgentsView =
  | { kind: "gallery" }
  | { kind: "builder"; agentId: string | null };

type DraftAgent = Omit<AgentDefinition, "created_at" | "updated_at"> & {
  created_at?: number;
  updated_at?: number;
};

const EMPTY_DIRECTIVE: AgentDirective = {
  id: "primary",
  label: "Primary directive",
  text: "",
  enabled: true,
};

export function AgentsPage() {
  const { loadSession } = useSessionChromePort();
  const agentsPort = useAgentPort();
  const [view, setView] = useState<AgentsView>({ kind: "gallery" });
  const [agents, setAgents] = useState<AgentMeta[]>([]);
  const [profiles, setProfiles] = useState<ProfileMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const hasLoadedRef = useRef(false);

  const refresh = useCallback(async () => {
    setLoading(!hasLoadedRef.current);
    setError(null);
    try {
      const [agentResult, profileResult] = await Promise.all([
        agentsPort.listAgents(),
        agentsPort.listProfiles(),
      ]);
      setAgents(agentResult.agents);
      setProfiles(profileResult.profiles);
    } catch (e) {
      setError(String(e));
    } finally {
      hasLoadedRef.current = true;
      setLoading(false);
    }
  }, [agentsPort]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useSubscribe("agents_changed", refresh);
  useSubscribe("profiles_changed", refresh);

  return (
    <div className="lens-page-root">
      {view.kind === "gallery" ? (
        <AgentsGallery
          agents={agents}
          error={error}
          loading={loading}
          profiles={profiles}
          onCreate={() => setView({ kind: "builder", agentId: null })}
          onOpen={(agentId) => setView({ kind: "builder", agentId })}
          onOpenSession={(sessionId) => {
            void loadSession(sessionId);
          }}
          onRefresh={refresh}
        />
      ) : (
        <AgentBuilder
          agentId={view.agentId}
          profiles={profiles}
          onBack={() => {
            setView({ kind: "gallery" });
            void refresh();
          }}
        />
      )}
    </div>
  );
}

function AgentsGallery({
  agents,
  error,
  loading,
  profiles,
  onCreate,
  onOpen,
  onOpenSession,
  onRefresh,
}: {
  agents: AgentMeta[];
  error: string | null;
  loading: boolean;
  profiles: ProfileMeta[];
  onCreate: () => void;
  onOpen: (agentId: string) => void;
  onOpenSession: (sessionId: string) => void;
  onRefresh: () => void;
}) {
  const profileNameById = useMemo(
    () => new Map(profiles.map((profile) => [profile.id, profile.name])),
    [profiles],
  );
  const runningAgents = useMemo(
    () => agents.filter((agent) => agent.source === "runtime"),
    [agents],
  );
  const savedAgents = useMemo(
    () => agents.filter((agent) => agent.source !== "runtime"),
    [agents],
  );

  return (
    <section className="lens-agents-gallery">
      <div className="lens-page-well lens-page-well--mid">
        <div className="lens-agents-gallery-hd">
          <div>
            <h1 className="lens-page-h1">Agents</h1>
            <p className="lens-page-subtitle">
              Saved agent identities that inherit runtime capability from profiles.
            </p>
          </div>
        </div>

        {error ? (
          <div className="lens-page-error-banner">
            <CircleAlert className="u-shrink-0" style={{ width: 16, height: 16 }} />
            <span>{error}</span>
            <Button
              type="button"
              variant="link"
              size="xs"
              className="lens-agents-retry-btn"
              style={{ marginLeft: "auto" }}
              onClick={onRefresh}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {loading ? (
          <div className="lens-page-loading">
            <Loader2 className="lens-agents-spin" style={{ width: 16, height: 16 }} />
            Loading agents
          </div>
        ) : (
          <div className="lens-agents-sections">
            {runningAgents.length > 0 ? (
              <AgentCardGrid
                agents={runningAgents}
                profileNameById={profileNameById}
                onOpen={(agent) => {
                  if (agent.session_id) onOpenSession(agent.session_id);
                }}
                title="Running agents"
              />
            ) : null}

            <div>
              <div className="lens-page-section-hd">
                <h2 className="u-shrink-0" style={{ fontSize: "var(--lens-text-sm)", fontWeight: 500 }}>Saved agents</h2>
                <span style={{ fontSize: "var(--lens-text-xs)", color: "var(--lens-text-muted)" }}>
                  {savedAgents.length}
                </span>
              </div>
              <div className="lens-agents-grid">
                <button
                  type="button"
                  onClick={onCreate}
                  className="lens-agents-create-card"
                >
                  <span className="lens-agents-create-icon">
                    <Plus style={{ width: 20, height: 20 }} />
                  </span>
                  <span style={{ fontWeight: 500 }}>New agent</span>
                </button>

                {savedAgents.map((agent) => (
                  <AgentCard
                    key={agent.id}
                    agent={agent}
                    profileName={profileNameById.get(agent.profile_id)}
                    onClick={() => onOpen(agent.id)}
                  />
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function AgentCardGrid({
  agents,
  profileNameById,
  title,
  onOpen,
}: {
  agents: AgentMeta[];
  profileNameById: Map<string, string>;
  title: string;
  onOpen: (agent: AgentMeta) => void;
}) {
  return (
    <div>
      <div className="lens-page-section-hd">
        <h2 style={{ fontSize: "var(--lens-text-sm)", fontWeight: 500 }}>{title}</h2>
        <span style={{ fontSize: "var(--lens-text-xs)", color: "var(--lens-text-muted)" }}>{agents.length}</span>
      </div>
      <div className="lens-agents-grid">
        {agents.map((agent) => (
          <AgentCard
            key={agent.id}
            agent={agent}
            profileName={profileNameById.get(agent.profile_id)}
            onClick={() => onOpen(agent)}
          />
        ))}
      </div>
    </div>
  );
}

function AgentCard({
  agent,
  profileName,
  onClick,
}: {
  agent: AgentMeta;
  profileName?: string;
  onClick: () => void;
}) {
  const runtime = agent.source === "runtime";
  const subtitle = runtime
    ? agent.session_title || agent.session_id || "Live session"
    : profileName ?? agent.profile_id;
  return (
    <button
      type="button"
      onClick={onClick}
      className="lens-agents-card"
      data-runtime={runtime ? "true" : "false"}
    >
      <div className="lens-agents-card-top">
        <AgentBadge agent={agent} />
        <div className="u-min-w-0">
          <div className="lens-agents-card-name">{agent.name}</div>
          <div className="lens-agents-card-sub">
            {subtitle}
          </div>
        </div>
      </div>
      <p className="lens-agents-card-desc">
        {runtime
          ? `${agent.provider || "provider unknown"} · ${agent.runtime_source || "runtime"}`
          : agent.description || "No description yet."}
      </p>
      <div className="lens-agents-card-footer">
        <span className="lens-agents-card-status" data-runtime={runtime ? "true" : "false"}>
          {runtime ? "running" : agent.status}
        </span>
        <span>{formatDate(agent.updated_at)}</span>
      </div>
    </button>
  );
}

function AgentBuilder({
  agentId,
  profiles,
  onBack,
}: {
  agentId: string | null;
  profiles: ProfileMeta[];
  onBack: () => void;
}) {
  const { loadSession } = useSessionChromePort();
  const agentsPort = useAgentPort();
  const { openPage } = useAppPageNavigation();
  const [draft, setDraft] = useState<DraftAgent | null>(null);
  const [resolved, setResolved] = useState<AgentResolvedRuntime | null>(null);
  const [loading, setLoading] = useState(Boolean(agentId));
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [testInput, setTestInput] = useState("Handle this like a quick agent test run.");

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError(null);
      try {
        if (agentId) {
          const agent = await agentsPort.getAgent(agentId);
          if (!cancelled) {
            setDraft(agent);
            setDirty(false);
          }
        }
      } catch (e) {
        if (!cancelled) setError(String(e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, [agentId, agentsPort]);

  useEffect(() => {
    if (agentId || draft) return;
    setDraft(newDraftAgent(""));
    setDirty(false);
    setLoading(false);
  }, [agentId, draft]);

  useEffect(() => {
    if (!draft?.profile_id) {
      setResolved(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      agentsPort
        .resolveAgent(draft.id || null, draft)
        .then((next) => {
          if (!cancelled) setResolved(next);
        })
        .catch((e) => {
          if (!cancelled) setError(String(e));
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [agentsPort, draft]);

  const patchDraft = useCallback((patch: Partial<DraftAgent>) => {
    setDraft((prev) => (prev ? { ...prev, ...patch } : prev));
    setDirty(true);
    setStatus(null);
  }, []);

  const saveCurrent = useCallback(async (): Promise<AgentMeta | null> => {
    if (!draft) return null;
    if (!draft.name.trim()) {
      setError("Agent name is required.");
      return null;
    }
    if (!draft.profile_id) {
      setError("Choose a saved profile first.");
      return null;
    }
    setSaving(true);
    setError(null);
    try {
      const saved = await agentsPort.saveAgent({
        id: draft.id || null,
        name: draft.name,
        short_code: draft.short_code,
        description: draft.description,
        profile_id: draft.profile_id,
        status: draft.status,
        instructions: draft.instructions,
        directives: draft.directives,
        tool_overrides: draft.tool_overrides,
        auxiliary_overrides: draft.auxiliary_overrides,
        io: draft.io,
      });
      const full = await agentsPort.getAgent(saved.id);
      setDraft(full);
      setDirty(false);
      setStatus("Saved");
      return saved;
    } catch (e) {
      setError(String(e));
      return null;
    } finally {
      setSaving(false);
    }
  }, [agentsPort, draft]);

  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const deleteCurrent = useCallback(async () => {
    if (!draft?.id) return;
    setDeleteConfirmOpen(false);
    setSaving(true);
    setError(null);
    try {
      await agentsPort.deleteAgent(draft.id);
      onBack();
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [agentsPort, draft, onBack]);

  const runTest = useCallback(async () => {
    const saved = dirty ? await saveCurrent() : draft;
    const id = saved?.id ?? draft?.id;
    if (!id) return;
    setRunning(true);
    setError(null);
    try {
      const started = await agentsPort.startAgentTestRun(id, testInput);
      setStatus("Test run started.");
      window.dispatchEvent(new CustomEvent("lens:sessions-refresh"));
      void loadSession(started.session_id);
    } catch (e) {
      setError(String(e));
    } finally {
      setRunning(false);
    }
  }, [agentsPort, dirty, draft, loadSession, saveCurrent, testInput]);

  if (loading || !draft) {
    return (
      <div className="lens-page-loading-fill">
        <Loader2 className="lens-agents-spin" style={{ width: 16, height: 16 }} />
        Loading agent
      </div>
    );
  }

  return (
    <section className="lens-agents-builder">
      <div className="lens-agents-builder-grid">
        <div className="u-min-w-0">
          <div className="lens-agents-builder-hd">
            <div className="u-min-w-0">
              <Button
                type="button"
                onClick={onBack}
                variant="ghost"
                size="sm"
                className="lens-agents-back-btn"
              >
                <ArrowLeft style={{ width: 16, height: 16 }} />
                Agents
              </Button>
              <h1 className="lens-page-h1">
                {draft.id ? draft.name || "Agent" : "New agent"}
              </h1>
              <p className="lens-page-subtitle">
                Reference a saved profile, then add only the identity and behavior that makes this agent distinct.
              </p>
            </div>
            <div className="lens-agents-builder-actions">
              {draft.id ? (
                <Button
                  variant="ghost"
                  size="sm"
                  style={{ gap: "var(--lens-space-2)", color: "var(--lens-text-muted)" }}
                  disabled={saving}
                  onClick={() => setDeleteConfirmOpen(true)}
                >
                  <Trash2 style={{ width: 16, height: 16 }} />
                  Delete
                </Button>
              ) : null}
              <ConfirmDialog
                open={deleteConfirmOpen}
                title={`Delete agent "${draft.name}"?`}
                description="This removes the saved agent. Profiles and sessions it referenced are left alone."
                confirmLabel="Delete agent"
                destructive
                busy={saving}
                onConfirm={() => void deleteCurrent()}
                onCancel={() => setDeleteConfirmOpen(false)}
              />
              <Button
                variant="secondary"
                size="sm"
                style={{ gap: "var(--lens-space-2)" }}
                disabled={saving}
                onClick={() => void saveCurrent()}
              >
                {saving ? <Loader2 className="lens-agents-spin" style={{ width: 16, height: 16 }} /> : <Save style={{ width: 16, height: 16 }} />}
                Save
              </Button>
            </div>
          </div>

          {error ? (
            <div className="lens-page-error-block">
              {error}
            </div>
          ) : null}
          {status ? (
            <div className="lens-page-status-banner">
              <Check className="lens-agents-check-icon" style={{ width: 16, height: 16 }} />
              {status}
            </div>
          ) : null}

          <div className="lens-agents-sections-stack">
            <Section title="Identity">
              <div className="lens-agents-identity-grid">
                <Field label="Name">
                  <Input
                    value={draft.name}
                    onChange={(event) => patchDraft({ name: event.target.value })}
                    placeholder="Builder"
                  />
                </Field>
                <Field label="Short code">
                  <Input
                    value={draft.short_code}
                    onChange={(event) =>
                      patchDraft({ short_code: event.target.value.toUpperCase().slice(0, 4) })
                    }
                    placeholder="BLD"
                  />
                </Field>
              </div>
              <Field label="Description">
                <Textarea
                  value={draft.description}
                  onChange={(event) => patchDraft({ description: event.target.value })}
                  className="lens-agents-textarea"
                  placeholder="What this agent is good at."
                />
              </Field>
            </Section>

            <Section title="Runtime profile">
              <div className="lens-agents-profile-stack">
                <div className="lens-agents-profile-hd">
                  <span style={{ fontSize: "var(--lens-text-xs)", fontWeight: 500, color: "var(--lens-text-muted)" }}>
                    Saved profile
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    style={{ height: 28, gap: "calc(var(--lens-space-1) * 1.5)", paddingInline: "var(--lens-space-2)", fontSize: "var(--lens-text-xs)" }}
                    onClick={() => openPage("profiles", { kind: "catalog" })}
                  >
                    <Plus style={{ width: 14, height: 14 }} />
                    New profile
                  </Button>
                </div>
                <Select
                  value={draft.profile_id}
                  onChange={(event) => patchDraft({ profile_id: event.target.value })}
                  className="lens-agents-profile-select"
                  disabled={profiles.length === 0}
                >
                  {profiles.length === 0 ? (
                    <option value="">No saved profiles</option>
                  ) : (
                    <>
                      <option value="">Choose a profile</option>
                      {profiles.map((profile) => (
                        <option key={profile.id} value={profile.id}>
                          {profile.name}
                        </option>
                      ))}
                    </>
                  )}
                </Select>
              </div>
              <div className="lens-agents-stats-grid">
                <RuntimeStat label="Provider" value={readString(resolved?.profile.provider)} />
                <RuntimeStat
                  label="Scaffolds"
                  value={String(resolved?.tools.length ?? 0)}
                />
                <RuntimeStat
                  label="Auxiliaries"
                  value={String(resolved?.auxiliaries.length ?? 0)}
                />
              </div>
            </Section>

            <Section title="Instructions">
              <Field label="Agent-specific instructions">
                <Textarea
                  value={draft.instructions}
                  onChange={(event) => patchDraft({ instructions: event.target.value })}
                  className="lens-agents-textarea lens-agents-textarea--instructions"
                  placeholder="Extra behavior appended after the selected profile instructions."
                />
              </Field>
              <DirectiveEditor
                directives={draft.directives}
                onChange={(directives) => patchDraft({ directives })}
              />
            </Section>

            <Section title="Test run">
              <Textarea
                value={testInput}
                onChange={(event) => setTestInput(event.target.value)}
                className="lens-agents-textarea lens-agents-textarea--test"
              />
              <div className="lens-agents-test-footer">
                <Button
                  size="sm"
                  style={{ gap: "var(--lens-space-2)" }}
                  disabled={running || saving || !testInput.trim() || !draft.profile_id}
                  onClick={() => void runTest()}
                >
                  {running ? <Loader2 className="lens-agents-spin" style={{ width: 16, height: 16 }} /> : <Play style={{ width: 16, height: 16 }} />}
                  Run test
                </Button>
              </div>
            </Section>
          </div>
        </div>

        <aside className="lens-agents-preview-aside">
          <PreviewCard title="Inherited tools" icon={<Boxes style={{ width: 16, height: 16 }} />}>
            {resolved?.tools.length ? (
              resolved.tools.map((tool) => (
                <PreviewRow
                  key={readString(tool.id)}
                  label={readString(tool.label) || readString(tool.id)}
                  detail="profile"
                />
              ))
            ) : (
              <EmptyPreview>No tools from this profile.</EmptyPreview>
            )}
          </PreviewCard>

          <PreviewCard title="Auxiliaries" icon={<Bot style={{ width: 16, height: 16 }} />}>
            {resolved?.auxiliaries.length ? (
              resolved.auxiliaries.map((aux) => (
                <PreviewRow
                  key={`${readString(aux.kind)}:${readString(aux.profile_id)}`}
                  label={readString(aux.kind)}
                  detail={readString(aux.profile_id)}
                />
              ))
            ) : (
              <EmptyPreview>No auxiliaries attached.</EmptyPreview>
            )}
          </PreviewCard>

          <PreviewCard title="Composed prompt" icon={<Bot style={{ width: 16, height: 16 }} />}>
            <pre className="lens-agents-composed-pre">
              {resolved?.composed_instructions || "Choose a profile to preview the composed prompt."}
            </pre>
          </PreviewCard>
        </aside>
      </div>
    </section>
  );
}

function newDraftAgent(profileId: string): DraftAgent {
  return {
    id: "",
    name: "",
    short_code: "",
    description: "",
    profile_id: profileId,
    status: "enabled",
    instructions: "",
    directives: [EMPTY_DIRECTIVE],
    tool_overrides: {},
    auxiliary_overrides: {},
    io: {},
  };
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="lens-agents-section">
      <h2 className="lens-agents-section-title">{title}</h2>
      <div className="lens-agents-form-stack">{children}</div>
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="lens-agents-field-label">
      <span className="lens-agents-field-labeltext">{label}</span>
      {children}
    </label>
  );
}

function RuntimeStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="lens-agents-stat">
      <div className="lens-agents-stat-label">{label}</div>
      <div className="lens-agents-stat-value">{value || "none"}</div>
    </div>
  );
}

function DirectiveEditor({
  directives,
  onChange,
}: {
  directives: AgentDirective[];
  onChange: (directives: AgentDirective[]) => void;
}) {
  const update = (index: number, patch: Partial<AgentDirective>) => {
    onChange(
      directives.map((directive, i) =>
        i === index ? { ...directive, ...patch } : directive,
      ),
    );
  };
  return (
    <div className="lens-agents-form-stack">
      <div className="lens-agents-directives-hd">
        <span style={{ fontSize: "var(--lens-text-xs)", fontWeight: 500, color: "var(--lens-text-muted)" }}>Directives</span>
        <Button
          type="button"
          variant="link"
          size="xs"
          style={{ fontSize: "var(--lens-text-xs)", color: "var(--lens-text-muted)" }}
          onClick={() =>
            onChange([
              ...directives,
              {
                id: `directive-${directives.length + 1}`,
                label: `Directive ${directives.length + 1}`,
                text: "",
                enabled: true,
              },
            ])
          }
        >
          Add directive
        </Button>
      </div>
      {directives.map((directive, index) => (
        <div key={`${directive.id}:${index}`} className="lens-agents-directive-item">
          <div className="lens-agents-directive-hd">
            <Input
              type="checkbox"
              checked={directive.enabled}
              onChange={(event) => update(index, { enabled: event.target.checked })}
              className="lens-agents-directive-check"
            />
            <Input
              value={directive.label}
              onChange={(event) => update(index, { label: event.target.value })}
            />
          </div>
          <Textarea
            value={directive.text}
            onChange={(event) => update(index, { text: event.target.value })}
            className="lens-agents-directive-body"
            placeholder="A focused behavior rule."
          />
        </div>
      ))}
    </div>
  );
}

function PreviewCard({
  title,
  icon,
  children,
}: {
  title: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="lens-agents-preview-card">
      <h2 className="lens-agents-preview-title">
        {icon}
        {title}
      </h2>
      <div className="lens-agents-preview-rows">{children}</div>
    </section>
  );
}

function PreviewRow({ label, detail }: { label: string; detail: string }) {
  return (
    <div className="lens-agents-preview-row">
      <span className="lens-agents-preview-row-label">{label}</span>
      <span className="lens-agents-preview-row-detail">{detail}</span>
    </div>
  );
}

function EmptyPreview({ children }: { children: ReactNode }) {
  return <div className="lens-agents-preview-empty">{children}</div>;
}

function AgentBadge({ agent }: { agent: AgentMeta }) {
  const code = agent.short_code || initials(agent.name);
  return (
    <span className="lens-agents-badge">
      {code.slice(0, 4).toUpperCase()}
    </span>
  );
}

function initials(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join("")
    .toUpperCase() || "AG";
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : value == null ? "" : String(value);
}

function formatDate(value: number): string {
  if (!value) return "new";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(new Date(value));
}
