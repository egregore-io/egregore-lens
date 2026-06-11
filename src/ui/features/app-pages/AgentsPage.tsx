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
    <div className="flex h-full min-h-0 flex-1 bg-background text-foreground">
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
    <section className="min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-[1120px] flex-col px-6 pb-24 pt-10">
        <div className="mb-8">
          <div>
            <h1 className="text-xl font-medium">Agents</h1>
            <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
              Saved agent identities that inherit runtime capability from profiles.
            </p>
          </div>
        </div>

        {error ? (
          <div className="mb-4 flex items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
            <CircleAlert className="size-4" />
            <span>{error}</span>
            <Button
              type="button"
              variant="link"
              size="xs"
              className="ml-auto text-xs"
              onClick={onRefresh}
            >
              Retry
            </Button>
          </div>
        ) : null}

        {loading ? (
          <div className="flex h-40 items-center justify-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading agents
          </div>
        ) : (
          <div className="space-y-8">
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
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-medium">Saved agents</h2>
                <span className="text-xs text-muted-foreground">
                  {savedAgents.length}
                </span>
              </div>
              <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
                <Button
                  type="button"
                  onClick={onCreate}
                  variant="ghost"
                  className="min-h-40 flex-col gap-3 rounded-lg border-dashed border-border/80 bg-card/40 text-muted-foreground hover:border-border hover:bg-accent/40 hover:text-foreground"
                >
                  <span className="flex size-10 items-center justify-center rounded-md border border-border bg-background">
                    <Plus className="size-5" />
                  </span>
                  <span className="text-sm font-medium">New agent</span>
                </Button>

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
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-sm font-medium">{title}</h2>
        <span className="text-xs text-muted-foreground">{agents.length}</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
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
    <Button
      type="button"
      onClick={onClick}
      variant="ghost"
      className={`flex min-h-40 flex-col rounded-lg border bg-card p-4 text-left hover:border-foreground/25 hover:bg-accent/30 ${
        runtime ? "border-emerald-400/35" : "border-border"
      }`}
    >
      <div className="flex items-start gap-3">
        <AgentBadge agent={agent} />
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{agent.name}</div>
          <div className="mt-0.5 truncate text-xs text-muted-foreground">
            {subtitle}
          </div>
        </div>
      </div>
      <p className="mt-4 line-clamp-3 text-sm text-muted-foreground">
        {runtime
          ? `${agent.provider || "provider unknown"} · ${agent.runtime_source || "runtime"}`
          : agent.description || "No description yet."}
      </p>
      <div className="mt-auto flex items-center justify-between pt-4 text-xs text-muted-foreground">
        <span className={runtime ? "text-emerald-400" : undefined}>
          {runtime ? "running" : agent.status}
        </span>
        <span>{formatDate(agent.updated_at)}</span>
      </div>
    </Button>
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
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        Loading agent
      </div>
    );
  }

  return (
    <section className="min-w-0 flex-1 overflow-y-auto">
      <div className="mx-auto grid w-full max-w-[1180px] grid-cols-[minmax(0,1fr)_320px] gap-6 px-6 pb-24 pt-10 max-lg:grid-cols-1">
        <div className="min-w-0">
          <div className="mb-6 flex items-start justify-between gap-4">
            <div className="min-w-0">
              <Button
                type="button"
                onClick={onBack}
                variant="ghost"
                size="sm"
                className="mb-4 justify-start px-0 text-muted-foreground hover:text-foreground"
              >
                <ArrowLeft className="size-4" />
                Agents
              </Button>
              <h1 className="text-xl font-medium">
                {draft.id ? draft.name || "Agent" : "New agent"}
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                Reference a saved profile, then add only the identity and behavior that makes this agent distinct.
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              {draft.id ? (
                <Button
                  variant="ghost"
                  size="sm"
                  className="gap-2 text-muted-foreground"
                  disabled={saving}
                  onClick={() => setDeleteConfirmOpen(true)}
                >
                  <Trash2 className="size-4" />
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
                className="gap-2"
                disabled={saving}
                onClick={() => void saveCurrent()}
              >
                {saving ? <Loader2 className="size-4 animate-spin" /> : <Save className="size-4" />}
                Save
              </Button>
            </div>
          </div>

          {error ? (
            <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {error}
            </div>
          ) : null}
          {status ? (
            <div className="mb-4 flex items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm text-muted-foreground">
              <Check className="size-4 text-emerald-400" />
              {status}
            </div>
          ) : null}

          <div className="space-y-4">
            <Section title="Identity">
              <div className="grid grid-cols-[1fr_110px] gap-3 max-sm:grid-cols-1">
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
                  className="min-h-20 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus:border-ring"
                  placeholder="What this agent is good at."
                />
              </Field>
            </Section>

            <Section title="Runtime profile">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-medium text-muted-foreground">
                    Saved profile
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 gap-1.5 px-2 text-xs"
                    onClick={() => openPage("profiles", { kind: "catalog" })}
                  >
                    <Plus className="size-3.5" />
                    New profile
                  </Button>
                </div>
                <Select
                  value={draft.profile_id}
                  onChange={(event) => patchDraft({ profile_id: event.target.value })}
                  className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-ring"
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
              <div className="grid grid-cols-3 gap-2 max-sm:grid-cols-1">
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
                  className="min-h-36 w-full resize-y rounded-md border border-input bg-background px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-ring"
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
                className="min-h-24 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm outline-none focus:border-ring"
              />
              <div className="mt-3 flex justify-end">
                <Button
                  size="sm"
                  className="gap-2"
                  disabled={running || saving || !testInput.trim() || !draft.profile_id}
                  onClick={() => void runTest()}
                >
                  {running ? <Loader2 className="size-4 animate-spin" /> : <Play className="size-4" />}
                  Run test
                </Button>
              </div>
            </Section>
          </div>
        </div>

        <aside className="min-w-0 space-y-4">
          <PreviewCard title="Inherited tools" icon={<Boxes className="size-4" />}>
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

          <PreviewCard title="Auxiliaries" icon={<Bot className="size-4" />}>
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

          <PreviewCard title="Composed prompt" icon={<Bot className="size-4" />}>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-background p-3 text-xs leading-5 text-muted-foreground">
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
    <section className="rounded-lg border border-border bg-card p-4">
      <h2 className="mb-4 text-sm font-medium">{title}</h2>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function RuntimeStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-background px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-1 truncate text-sm">{value || "none"}</div>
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
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-muted-foreground">Directives</span>
        <Button
          type="button"
          variant="link"
          size="xs"
          className="text-xs text-muted-foreground hover:text-foreground"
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
        <div key={`${directive.id}:${index}`} className="rounded-md border border-border bg-background p-3">
          <div className="flex items-center gap-2">
            <Input
              type="checkbox"
              checked={directive.enabled}
              onChange={(event) => update(index, { enabled: event.target.checked })}
              className="size-4 min-h-0 shrink-0 p-0"
            />
            <Input
              value={directive.label}
              onChange={(event) => update(index, { label: event.target.value })}
            />
          </div>
          <Textarea
            value={directive.text}
            onChange={(event) => update(index, { text: event.target.value })}
            className="mt-2 min-h-16 w-full resize-y rounded-md border border-input bg-card px-3 py-2 text-sm outline-none focus:border-ring"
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
    <section className="rounded-lg border border-border bg-card p-4">
      <h2 className="mb-3 flex items-center gap-2 text-sm font-medium">
        {icon}
        {title}
      </h2>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function PreviewRow({ label, detail }: { label: string; detail: string }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-background px-3 py-2">
      <span className="truncate text-sm">{label}</span>
      <span className="truncate text-xs text-muted-foreground">{detail}</span>
    </div>
  );
}

function EmptyPreview({ children }: { children: ReactNode }) {
  return <div className="text-sm text-muted-foreground">{children}</div>;
}

function AgentBadge({ agent }: { agent: AgentMeta }) {
  const code = agent.short_code || initials(agent.name);
  return (
    <span className="flex size-10 shrink-0 items-center justify-center rounded-md border border-border bg-background text-xs font-semibold">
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
