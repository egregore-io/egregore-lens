// One agent's profile: a compact header and six tabs. It stays on the exact
// agent it was opened for; project roles live on memberships, tool access on
// the Nexus MCP Hub, and session facts on the runtime's own report.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Activity, BookOpen, Layers, ShieldCheck, SlidersHorizontal, Wrench } from "lucide-react";
import { useQuietLayout } from "@/lib/lensTheme";
import { AgentPageDeco } from "../AgentPageDeco";
import type { NexusUi } from "../runtime";
import type { NexusSnapshot } from "../store";
import { harnessKind, isRemoteMember, type NexusMember } from "../model";
import { grantsView } from "../agentProfileModel";
import { NextBootNotice, memberRuntimeCwd, useAgentAccounts, useAgentGrants } from "./agentShared";
import { memberProject } from "./NexusDirectory";
import { AccessTab } from "./profile/AccessTab";
import { ActivityTab } from "./profile/ActivityTab";
import { GrantHistoryDialog, SkillDetail, SkillsTab, ToolDetail, ToolsTab } from "./profile/CatalogTab";
import { StandingRules } from "./profile/StandingRules";
import { OverviewTab } from "./profile/OverviewTab";
import { ProfileActions } from "./profile/ProfileActions";
import { ProfileHeader } from "./profile/ProfileHeader";
import { MembershipRows, ProjectsTab, RoleDialog } from "./profile/ProjectsTab";
import { openMcpAccessSettings } from "../nexusSettingsCommands";
import { useAgentProjects } from "./profile/profileData";
import {
  NO_FILTER,
  catalogId,
  catalogTab,
  profileTab,
  serverCard,
  skillCards,
  toolCards,
  type CatalogFilter,
  type CatalogId,
  type Membership,
  type ProfileTab,
  type ToolCard,
} from "./profile/profileModel";
import { agentWideConfig } from "./profile/skillScopes";
import { loginView, useProfileSession } from "./profile/profileSession";
import { Note } from "./profile/ProfileParts";
import "./agentProfile.css";
import "./profile/profile.css";

const TABS: readonly [ProfileTab, string, typeof Layers][] = [
  ["overview", "Overview", SlidersHorizontal],
  ["projects", "Projects", Layers],
  ["skills", "Skills", BookOpen],
  ["tools", "Tools", Wrench],
  ["access", "Access", ShieldCheck],
  ["activity", "Activity", Activity],
];

/** Where a detail page was opened from, so Back can return to it. */
type Visit = Readonly<{ id: CatalogId; from: ProfileTab; scroll: number }>;

function scrollerOf(node: HTMLElement | null): HTMLElement | null {
  for (let el = node?.parentElement ?? null; el; el = el.parentElement)
    if (el.scrollHeight > el.clientHeight && /(auto|scroll)/.test(getComputedStyle(el).overflowY)) return el;
  return null;
}

export function AgentProfile({
  ui,
  snapshot,
  member: m,
  initialTab,
  initialItem,
  initialGroup,
  initialFrom,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  initialTab?: unknown;
  /** A skill or tool to open: `skill:<name>`, `tool:<provider>/<tool>`, `server:<name>`. */
  initialItem?: unknown;
  initialGroup?: unknown;
  initialFrom?: unknown;
}) {
  const deco = useQuietLayout();
  if (deco) {
    return (
      <AgentPageDeco
        ui={ui}
        member={m}
        initialTab={initialTab}
        initialItem={initialItem}
        initialGroup={initialGroup}
        initialFrom={initialFrom}
      />
    );
  }
  return (
    <ClassicAgentProfile
      ui={ui}
      snapshot={snapshot}
      member={m}
      initialTab={initialTab}
      initialItem={initialItem}
    />
  );
}

function ClassicAgentProfile({
  ui,
  snapshot,
  member: m,
  initialTab,
  initialItem,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  initialTab?: unknown;
  /** A skill or tool to open: `skill:<name>`, `tool:<provider>/<tool>`, `server:<name>`. */
  initialItem?: unknown;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [tab, setTab] = useState<ProfileTab>("overview");
  const [visits, setVisits] = useState<readonly Visit[]>([]);
  const [filters, setFilters] = useState<Readonly<Record<"skills" | "tools", CatalogFilter>>>({ skills: NO_FILTER, tools: NO_FILTER });
  const [actions, setActions] = useState(false);
  const [history, setHistory] = useState(false);
  const [editing, setEditing] = useState<{ membership: Membership | null } | null>(null);
  const returning = useRef<Visit | null>(null);
  const entering = useRef(false);

  useLayoutEffect(() => {
    const item = catalogId(initialItem);
    setTab(item ? catalogTab(item) : profileTab(initialTab));
    setVisits(item ? [{ id: item, from: catalogTab(item), scroll: 0 }] : []);
  }, [initialTab, initialItem]);

  const agentId = m.agentId ?? "";
  const offline = Boolean(snapshot.gatewayOffline);
  const grants = useAgentGrants(ui, m, memberRuntimeCwd(snapshot, m));
  const accounts = useAgentAccounts(ui, isRemoteMember(m) ? null : agentId, harnessKind(m.agent), grants.markNextBoot);
  const session = useProfileSession(ui, snapshot, m);
  const login = loginView(session.loginHandle, accounts.accounts, accounts.current);
  const projects = useAgentProjects(snapshot, m, grants, memberRuntimeCwd(snapshot, m), grants.markNextBoot);

  const hubKnown = Boolean(grants.hubEffective);
  const view = useMemo(
    () => (grants.library
      ? grantsView(grants.library, agentWideConfig(grants.config, agentId), agentId, grants.hubEffective, grants.toolRequirements)
      : null),
    [grants.library, grants.config, agentId, grants.hubEffective, grants.toolRequirements],
  );
  const skills = useMemo(
    () => (view ? skillCards(view, projects.skills, projects.roleLabel, hubKnown) : null),
    [view, projects.skills, projects.roleLabel, hubKnown],
  );
  const tools = useMemo(() => (view ? toolCards(view, hubKnown) : null), [view, hubKnown]);
  const wholeServer = useCallback(
    (name: string): ToolCard | null => {
      const server = view?.servers.find((s) => s.name === name);
      return server ? serverCard(server, hubKnown) : null;
    },
    [view, hubKnown],
  );

  const go = (next: ProfileTab) => {
    setVisits([]);
    setTab(next);
  };
  const open = (id: CatalogId) => {
    entering.current = true;
    // Going back to an item already in the trail unwinds to it instead of growing a loop.
    const at = visits.findIndex((v) => v.id === id);
    setVisits(at >= 0 ? visits.slice(0, at + 1) : [...visits, { id, from: tab, scroll: scrollerOf(root.current)?.scrollTop ?? 0 }]);
    setTab(catalogTab(id));
  };
  const back = () => {
    const last = visits[visits.length - 1];
    if (!last) return;
    returning.current = last;
    setVisits(visits.slice(0, -1));
    setTab(last.from);
  };
  useLayoutEffect(() => {
    const box = scrollerOf(root.current);
    if (entering.current) {
      entering.current = false;
      root.current?.querySelector<HTMLElement>("[data-detail-title]")?.focus({ preventScroll: true });
      const panel = root.current?.querySelector<HTMLElement>(".nx-pf-tabs");
      if (box && panel) box.scrollTop += Math.min(0, panel.getBoundingClientRect().top - box.getBoundingClientRect().top);
    } else if (returning.current) {
      const { id, scroll } = returning.current;
      returning.current = null;
      if (box) box.scrollTop = scroll;
      [...(root.current?.querySelectorAll<HTMLElement>("[data-card]") ?? [])]
        .find((el) => el.dataset.card === id)
        ?.focus({ preventScroll: true });
    }
  }, [visits, tab]);
  useEffect(() => {
    // A rename or a new session keeps this page; a different agent never reuses an open dialog.
    setActions(false);
    setHistory(false);
    setEditing(null);
  }, [agentId]);

  const openHub = (hubTab: "global" | "by-agent" | "history") => {
    const gatewayUrl = snapshot.status?.gatewayUrl;
    openMcpAccessSettings(ui, {
      agentId,
      tab: hubTab,
      ...(gatewayUrl ? { gatewayUrl } : {}),
    });
  };
  const hubScope = useMemo(
    () => ({ expectedGatewayUrl: snapshot.status?.gatewayUrl, expectedSourceGeneration: snapshot.status?.sourceGeneration }),
    [snapshot.status?.gatewayUrl, snapshot.status?.sourceGeneration],
  );
  const visit = visits[visits.length - 1] ?? null;
  const backLabel = visits.length > 1 || (visit && visit.from !== catalogTab(visit.id)) ? "Back" : tab === "skills" ? "Back to skills" : "Back to tools";
  const currentProject = projects.rows?.find((r) => r.current)?.name ?? memberProject(m);

  let body;
  if (visit) {
    const skill = visit.id.startsWith("skill:") ? skills?.find((c) => c.id === visit.id) : null;
    const tool = visit.id.startsWith("server:")
      ? wholeServer(visit.id.slice("server:".length))
      : tools?.find((c) => c.id === visit.id) ?? null;
    body = skill ? (
      <SkillDetail
        card={skill}
        member={m}
        grants={grants}
        projects={projects}
        backLabel={backLabel}
        onBack={back}
        onOpen={open}
      />
    ) : tool ? (
      <ToolDetail
        card={tool}
        member={m}
        grants={grants}
        hubKnown={hubKnown}
        skills={skills ?? []}
        projects={projects}
        backLabel={backLabel}
        onBack={back}
        onOpen={open}
        onHistory={() => setHistory(true)}
        onHub={openHub}
      />
    ) : (
      <Note>
        {view ? "This item is no longer available. " : "Reading… "}
        <button type="button" className="nx-pf-link" onClick={back}>{backLabel}</button>
      </Note>
    );
  } else if (tab === "overview")
    body = (
      <OverviewTab
        ui={ui}
        snapshot={snapshot}
        member={m}
        session={session}
        accounts={accounts}
        login={login}
        onChanged={grants.markNextBoot}
        onManageProjects={() => go("projects")}
        rules={m.agentId && !isRemoteMember(m) ? <StandingRules agentId={m.agentId} name={m.name} grants={grants} /> : null}
        projects={<MembershipRows projects={projects} onEdit={(membership) => setEditing({ membership })} />}
      />
    );
  else if (tab === "projects")
    body = (
      <ProjectsTab
        member={m}
        projects={projects}
        cards={skills}
        onEdit={(membership) => setEditing({ membership })}
        onAdd={() => setEditing({ membership: null })}
        onOpen={open}
      />
    );
  else if (tab === "skills")
    body = (
      <SkillsTab
        cards={skills}
        filter={filters.skills}
        onFilter={(next) => setFilters({ ...filters, skills: next })}
        onOpen={open}
        onProjects={() => go("projects")}
      />
    );
  else if (tab === "tools")
    body = (
      <ToolsTab
        cards={tools}
        hubKnown={hubKnown}
        readOnly={grants.hubReadOnly}
        filter={filters.tools}
        onFilter={(next) => setFilters({ ...filters, tools: next })}
        onOpen={open}
        onHistory={() => setHistory(true)}
        onRetry={grants.reload}
      />
    );
  else if (tab === "access")
    body = <AccessTab ui={ui} snapshot={snapshot} member={m} session={session} onTools={() => go("tools")} />;
  else body = <ActivityTab ui={ui} snapshot={snapshot} member={m} />;

  return (
    <>
      <nav className="nx-pf-crumbs" aria-label="Breadcrumb">
        <button type="button" onClick={() => ui.ctx.nav.openSurface("nexus", { view: "agents" }, { title: "Nexus" })}>Agents</button>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{m.name}</span>
      </nav>
      <div className="nx-pf" ref={root}>
        <ProfileHeader ui={ui} snapshot={snapshot} member={m} project={currentProject} login={login} onActions={() => setActions(true)} />
        <nav className="nx-pf-tabs" aria-label="Agent profile">
          {TABS.map(([id, label, Icon]) => (
            <button key={id} type="button" aria-current={tab === id ? "page" : undefined} onClick={() => go(id)}>
              <Icon size={15} aria-hidden="true" />
              {label}
            </button>
          ))}
        </nav>
        {grants.nextBoot ? <NextBootNotice ui={ui} member={m} offline={offline} /> : null}
        <div className="nx-pf-panel">{body}</div>
      </div>
      {actions ? <ProfileActions ui={ui} snapshot={snapshot} member={m} onClose={() => setActions(false)} /> : null}
      {editing ? (
        <RoleDialog
          key={editing.membership?.projectId ?? "add"}
          member={m}
          projects={projects}
          membership={editing.membership}
          onClose={() => setEditing(null)}
        />
      ) : null}
      {history ? (
        <GrantHistoryDialog
          ui={ui}
          scope={hubScope}
          agentId={agentId}
          name={m.name}
          onAll={() => openHub("history")}
          onClose={() => setHistory(false)}
        />
      ) : null}
    </>
  );
}
