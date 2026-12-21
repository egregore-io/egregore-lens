// Agent profile (profile design): hero with the avatar picker, then Overview,
// Skills and tools, and Access. Nexus stays unopinionated: no roles here.
// The avatar, account, library, Access and next-start notice are the shared
// sections in agentShared.tsx, which the Agent Brief renders too.
import { useState } from "react";
import {
  ChevronRight,
  Layers,
  MessageCircle,
  MoreHorizontal,
  PanelRight,
  Shield,
  Sparkles,
  Terminal,
  UserRound,
} from "lucide-react";
import { Button } from "@/ui/design/primitives/controls";
import type { NexusUi } from "../runtime";
import type { NexusSnapshot } from "../store";
import { harnessKind, harnessLabel, isRemoteMember, remoteNodeOf, type NexusMember } from "../model";
import { formatRelativeSeen } from "../linksApi";
import { classifyRuntimeTransport } from "../sessionRuntimeMode";
import { findExactRuntimeForMember } from "./CompactingStrip";
import { HarnessMark } from "./HarnessMark";
import { memberBinding as binding } from "./AgentActionsMenu";
import { NexusWave } from "./NexusWave";
import { openAgentPage } from "./NexusDirectory";
import { StatusPill, agentStatus } from "./kit";
import { AgentProxyField } from "./AccountSignIn";
import {
  Access,
  AccountField,
  AgentFace,
  Kv,
  NextBootNotice,
  SkillsAndTools,
  Title,
  memberRuntimeCwd,
  useAgentAccounts,
  useAgentGrants,
} from "./agentShared";
import "./agentProfile.css";

type Tab = "overview" | "skills" | "access";

export function originLabel(m: NexusMember) {
  const node = remoteNodeOf(m);
  return node ? `${node} · linked` : isRemoteMember(m) ? "Linked machine" : "This machine · local";
}

function clock(stamp: number) {
  return new Date(stamp < 1e11 ? stamp * 1000 : stamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/* ---------- Overview ---------- */

function ProfileAccount({ ui, agentId, harness, onChanged }: { ui: NexusUi; agentId: string; harness: string; onChanged: () => void }) {
  const accounts = useAgentAccounts(ui, agentId, harness, onChanged);
  return <AccountField ui={ui} agentId={agentId} accounts={accounts} />;
}

function Overview({
  ui,
  snapshot,
  member: m,
  onChanged,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  onChanged: () => void;
}) {
  const runtime = findExactRuntimeForMember(snapshot.runtimes, m);
  const offline = Boolean(snapshot.gatewayOffline);
  const status = agentStatus(m.presence, offline);
  const mode = classifyRuntimeTransport(runtime?.transport);
  const harness = harnessKind(m.agent);
  const updated = runtime?.lastHeartbeat ?? runtime?.startedAt ?? null;
  const sessionLine = [
    mode === "headed" ? "Headed" : mode === "headless" ? "Headless" : null,
    runtime?.startedAt != null && !offline ? `Since ${clock(runtime.startedAt)}` : null,
    updated ? formatRelativeSeen(updated, Date.now(), "words")?.toLowerCase() : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="nx-ap-pair" data-testid="nexus-profile-overview">
      <section className="nx-ap-sec">
        <Title icon={<Layers size={17} aria-hidden="true" />}>Runs on</Title>
        <div className="nx-ap-runtime">
          <HarnessMark harness={m.agent} size={25} decorative />
          <div className="nx-ap-runtext">
            <b>{harnessLabel(m.agent)}</b>
            <small>{runtime?.model || "Model not reported"}</small>
          </div>
          {!isRemoteMember(m) && m.agentId ? (
            <ProfileAccount ui={ui} agentId={m.agentId} harness={harness} onChanged={onChanged} />
          ) : null}
        </div>
        {!isRemoteMember(m) && m.agentId ? (
          <AgentProxyField backend={ui.ctx.backend} agentId={m.agentId} className="nx-ap-proxy" onChanged={onChanged} />
        ) : null}
        <div className="nx-ap-session">
          <Title icon={<Terminal size={17} aria-hidden="true" />}>{offline ? "Saved session" : "Current session"}</Title>
          <button type="button" className="nx-ap-open" onClick={() => ui.openAgentSession(m.name, binding(m))}>
            <span>
              {m.currentWork?.trim() || (offline ? "Saved session" : status.label)}
              <small>{sessionLine || "Open session"}</small>
            </span>
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      </section>
      <section className="nx-ap-sec">
        <Title icon={<UserRound size={17} aria-hidden="true" />}>Identity</Title>
        {m.agentId ? (
          <Kv label="Agent ID">
            <code>{m.agentId}</code>
          </Kv>
        ) : null}
        <Kv label="Origin">{originLabel(m)}</Kv>
        {m.tier ? <Kv label="Tier">{m.tier}</Kv> : null}
      </section>
    </div>
  );
}

/* ---------- Page ---------- */

export function AgentProfile({
  ui,
  snapshot,
  member: m,
  initialTab,
}: {
  ui: NexusUi;
  snapshot: NexusSnapshot;
  member: NexusMember;
  initialTab?: unknown;
}) {
  const [tab, setTab] = useState<Tab>(
    initialTab === "skills" || initialTab === "access" ? initialTab : "overview",
  );
  const offline = Boolean(snapshot.gatewayOffline);
  const status = agentStatus(m.presence, offline);
  const agentId = m.agentId ?? "";
  const grants = useAgentGrants(ui, m, memberRuntimeCwd(snapshot, m));
  const granted = grants.granted ? grants.granted.skills + grants.granted.servers : 0;

  const tabs: readonly [Tab, React.ReactNode, string][] = [
    ["overview", <UserRound key="i" size={16} aria-hidden="true" />, "Overview"],
    ["skills", <Sparkles key="i" size={16} aria-hidden="true" />, "Skills and tools"],
    ["access", <Shield key="i" size={16} aria-hidden="true" />, "Access"],
  ];

  return (
    <>
      <section className="nx-ap-hero" data-testid="nexus-profile">
        <NexusWave />
        <div className="nx-ap-identity">
          <AgentFace ui={ui} snapshot={snapshot} member={m} />
          <div className="nx-ap-name">
            <div className="nx-ap-line">
              <h1>{m.name}</h1>
              <StatusPill tone={status.tone}>{status.label}</StatusPill>
            </div>
            <div className="nx-ap-line nx-ap-detail">
              <HarnessMark harness={m.agent} size={18} decorative />
              <span>{harnessLabel(m.agent)}</span>
              <em aria-hidden="true" />
              <span>{originLabel(m)}</span>
            </div>
          </div>
        </div>
        <div className="nx-ap-buttons">
          <Button variant="primary" onClick={() => ui.openConversation("dm", m.name, binding(m))}>
            <MessageCircle size={16} aria-hidden="true" />
            Message
          </Button>
          <Button variant="outline" onClick={() => ui.openAgentBrief(m.name, binding(m))}>
            <PanelRight size={16} aria-hidden="true" />
            Brief
          </Button>
          <Button variant="outline" disabled={offline} onClick={() => openAgentPage(ui, "agent-actions", m)}>
            <MoreHorizontal size={16} aria-hidden="true" />
            Actions
          </Button>
        </div>
      </section>
      <nav className="nx-ap-tabs" aria-label="Agent profile">
        {tabs.map(([id, icon, label]) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? "page" : undefined}
            onClick={() => setTab(id)}
          >
            {icon}
            {label}
            {id === "skills" && granted ? <span className="nx-ap-count">{granted}</span> : null}
          </button>
        ))}
      </nav>
      {grants.nextBoot ? <NextBootNotice ui={ui} member={m} offline={offline} /> : null}
      {tab === "overview" ? (
        <Overview ui={ui} snapshot={snapshot} member={m} onChanged={grants.markNextBoot} />
      ) : tab === "skills" ? (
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
          agentId={agentId}
          ui={ui}
          agentName={m.name}
          gatewayUrl={snapshot.status?.gatewayUrl ?? null}
          sourceGeneration={snapshot.status?.sourceGeneration ?? null}
          offline={offline}
        />
      ) : (
        <Access snapshot={snapshot} member={m} />
      )}
    </>
  );
}
