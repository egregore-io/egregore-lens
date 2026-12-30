// Skills and Tools: compact cards, one search and filter per tab, and a
// detail page per item. Tool access is read from the MCP Hub and changed only
// there; assigning a skill never grants the tools it asks for.
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, BookOpen, ChevronRight, Folder, Orbit, Plug, Search, Wrench } from "lucide-react";
import { Button, Select } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { NexusUi } from "../../runtime";
import { createMcpGrantsClient, formatBlockedByReason, type McpGrantAuditEntry, type McpGrantsScope } from "../../mcpGrantsApi";
import type { NexusMember } from "../../model";
import type { AgentGrants } from "../agentShared";
import { Switch } from "../kit";
import type { AgentProjects } from "./profileData";
import { stamp } from "./profileSession";
import {
  NO_FILTER,
  filterSkills,
  filterTools,
  rolesNeeding,
  serverState,
  skillsUsing,
  toolTitle,
  type CatalogFilter,
  type CatalogId,
  type SkillCard,
  type ToolCard,
} from "./profileModel";
import { agentWideWrite } from "./skillScopes";
import { Heading, LinkButton, Note, ProfileDialog, Row, Socket, Verdict, type VerdictTone } from "./ProfileParts";
import { TOOL_STATE } from "./toolStates";

const SKILL_STATE: Readonly<Record<SkillCard["state"], { label: string; tone: VerdictTone }>> = {
  required: { label: "Required", tone: "good" },
  assigned: { label: "Assigned", tone: "good" },
  "needs-access": { label: "Needs access", tone: "warn" },
  "access-unknown": { label: "Access unknown", tone: "muted" },
  unassigned: { label: "Unassigned", tone: "muted" },
};

function Tile({
  id,
  icon,
  name,
  title,
  verdict,
  origin,
  onOpen,
}: {
  id: CatalogId;
  icon: ReactNode;
  name: string;
  title?: string;
  verdict: { label: string; tone: VerdictTone };
  origin: string;
  onOpen: (id: CatalogId) => void;
}) {
  return (
    <button type="button" className="nx-pf-tile" data-card={id} title={title || undefined} onClick={() => onOpen(id)}>
      <span className="nx-pf-tilehead">
        <Socket>{icon}</Socket>
        <strong>{name}</strong>
        <ChevronRight size={14} aria-hidden="true" />
      </span>
      <span className="nx-pf-tilefoot">
        <Verdict tone={verdict.tone}>{verdict.label}</Verdict>
        <span>{origin}</span>
      </span>
    </button>
  );
}

function SkillTile({ card, onOpen }: { card: SkillCard; onOpen: (id: CatalogId) => void }) {
  const on = card.assignments.filter((a) => a.on).map((a) => a.label);
  return (
    <Tile
      id={card.id}
      icon={<BookOpen size={15} />}
      name={toolTitle(card.skill.name)}
      title={card.skill.description}
      verdict={SKILL_STATE[card.state]}
      origin={on.join(" · ") || "No assignment"}
      onOpen={onOpen}
    />
  );
}

function policy(card: ToolCard): string {
  if (card.server.kind === "nexus") return "Always on";
  if (card.server.kind !== "hub") return "Agent settings";
  const own = card.tool ? card.tool.isOverride : card.server.hasAgentOverride;
  return own ? "Agent override" : "Hub policy";
}

function ToolTile({ card, onOpen }: { card: ToolCard; onOpen: (id: CatalogId) => void }) {
  return (
    <Tile
      id={card.id}
      icon={card.tool ? <Wrench size={15} /> : <Plug size={15} />}
      name={card.name}
      title={[card.wire, card.description].filter(Boolean).join(" · ")}
      verdict={TOOL_STATE[card.state]}
      origin={`${card.source} · ${policy(card)}`}
      onOpen={onOpen}
    />
  );
}

/* ---------- Lists ---------- */

function Filters({
  noun,
  onlyLabel,
  allLabel,
  scopes,
  filter,
  onFilter,
}: {
  noun: string;
  onlyLabel: string;
  allLabel: string;
  scopes: readonly { value: string; label: string }[];
  filter: CatalogFilter;
  onFilter: (next: CatalogFilter) => void;
}) {
  return (
    <div className="nx-pf-filters">
      <label className="nx-pf-search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          aria-label={`Search ${noun}`}
          placeholder={`Search ${noun}`}
          value={filter.query}
          onChange={(e) => onFilter({ ...filter, query: e.currentTarget.value })}
        />
      </label>
      <Select aria-label={allLabel} value={filter.scope} onChange={(e) => onFilter({ ...filter, scope: e.currentTarget.value })}>
        <option value="">{allLabel}</option>
        {scopes.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
      </Select>
      <label className="nx-pf-check">
        <input
          type="checkbox"
          checked={filter.onlyOn}
          onChange={(e) => onFilter({ ...filter, onlyOn: e.currentTarget.checked })}
        />
        {onlyLabel}
      </label>
    </div>
  );
}

function NoMatches({ noun, onClear }: { noun: string; onClear: () => void }) {
  return (
    <p className="nx-pf-note">
      No matching {noun}. <button type="button" className="nx-pf-link" onClick={onClear}>Clear filters</button>
    </p>
  );
}

export function SkillsTab({
  cards,
  filter,
  onFilter,
  onOpen,
  onProjects,
}: {
  cards: readonly SkillCard[] | null;
  filter: CatalogFilter;
  onFilter: (next: CatalogFilter) => void;
  onOpen: (id: CatalogId) => void;
  onProjects: () => void;
}) {
  if (!cards) return <Note>Reading skills…</Note>;
  const scopes = new Map<string, string>();
  for (const card of cards) for (const a of card.assignments) scopes.set(a.scope, a.label);
  const shown = filterSkills(cards, filter);
  return (
    <div data-testid="nexus-profile-skills">
      <Heading extra={<LinkButton onClick={onProjects}>Project roles</LinkButton>}>Skills · {cards.length}</Heading>
      <Filters
        noun="skills"
        onlyLabel="Assigned only"
        allLabel="All scopes"
        scopes={[...scopes].map(([value, label]) => ({ value, label }))}
        filter={filter}
        onFilter={onFilter}
      />
      {shown.length ? (
        <div className="nx-pf-tiles">{shown.map((c) => <SkillTile key={c.id} card={c} onOpen={onOpen} />)}</div>
      ) : (
        <NoMatches noun="skills" onClear={() => onFilter(NO_FILTER)} />
      )}
      <Note>Skill changes apply at the next start.</Note>
    </div>
  );
}

export function ToolsTab({
  cards,
  hubKnown,
  readOnly,
  filter,
  onFilter,
  onOpen,
  onHistory,
  onRetry,
}: {
  cards: readonly ToolCard[] | null;
  hubKnown: boolean;
  readOnly: boolean;
  filter: CatalogFilter;
  onFilter: (next: CatalogFilter) => void;
  onOpen: (id: CatalogId) => void;
  onHistory: () => void;
  onRetry: () => void;
}) {
  if (!cards) return <Note>Reading tools…</Note>;
  const sources = [...new Set(cards.map((c) => c.source))].sort((a, b) => a.localeCompare(b));
  const shown = filterTools(cards, filter);
  return (
    <div data-testid="nexus-profile-tools">
      <Heading extra={<LinkButton onClick={onHistory}>Grant history</LinkButton>}>Hub tools · {cards.length}</Heading>
      {hubKnown ? null : (
        <p className="nx-pf-note" role="status">
          The MCP Hub is not reporting this agent’s access, so changes are off.{" "}
          <button type="button" className="nx-pf-link" onClick={onRetry}>Try again</button>
        </p>
      )}
      <Filters
        noun="tools"
        onlyLabel="Granted only"
        allLabel="All sources"
        scopes={sources.map((s) => ({ value: s, label: s }))}
        filter={filter}
        onFilter={onFilter}
      />
      {shown.length ? (
        <div className="nx-pf-tiles">{shown.map((c) => <ToolTile key={c.id} card={c} onOpen={onOpen} />)}</div>
      ) : (
        <NoMatches noun="tools" onClear={() => onFilter(NO_FILTER)} />
      )}
      <Note>{readOnly && hubKnown ? "You can read this agent’s access here but not change it." : "Nexus MCP Hub controls all grants. Changes there take effect at once."}</Note>
    </div>
  );
}

/* ---------- Details ---------- */

function DetailHead({ icon, kind, title, body, backLabel, onBack }: {
  icon: ReactNode; kind: string; title: string; body: string; backLabel: string; onBack: () => void;
}) {
  return (
    <>
      <button type="button" className="nx-pf-link" onClick={onBack}>
        <ArrowLeft size={14} aria-hidden="true" />
        {backLabel}
      </button>
      <div className="nx-pf-detailhead">
        <Socket>{icon}</Socket>
        <div>
          <small>{kind}</small>
          <h2 tabIndex={-1} data-detail-title="">{title}</h2>
        </div>
      </div>
      {body ? <p className="nx-pf-body">{body}</p> : null}
    </>
  );
}

export function SkillDetail({
  card,
  member,
  grants,
  projects,
  backLabel,
  onBack,
  onOpen,
}: {
  card: SkillCard;
  member: NexusMember;
  grants: AgentGrants;
  projects: AgentProjects;
  backLabel: string;
  onBack: () => void;
  onOpen: (id: CatalogId) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const { skill } = card;
  const offered = card.needs.flatMap((n) => (n.card && n.state !== "missing" ? [n.card] : []));
  const missing = card.needs.filter((n) => n.state === "missing").map((n) => n.target);
  const unseen = card.needs.filter((n) => n.state === "unknown" && !n.card).map((n) => n.target);
  const harnessTools = skill.tools.filter((t) => !t.startsWith("mcp__"));
  return (
    <div data-testid="nexus-profile-skill">
      <DetailHead icon={<BookOpen size={24} />} kind="Skill" title={toolTitle(skill.name)} body={skill.description} backLabel={backLabel} onBack={onBack} />
      <code className="nx-pf-wire">{skill.name}</code>
      <Heading>Assignments</Heading>
      <Note>Changes apply when {member.name} next starts. Assigning a skill does not grant tool access.</Note>
      {card.assignments.map((a) => {
        const row = projects.skills.find((p) => p.membership.projectId === a.scope);
        return (
          <Row
            key={a.scope}
            icon={a.scope === "agent" ? <Orbit size={16} /> : <Folder size={16} />}
            title={a.label}
            testId={`nexus-profile-assignment-${a.scope}`}
            detail={a.detail ?? undefined}
            end={
              a.lock && a.on ? (
                <span className="nx-pf-tag">{a.lock}</span>
              ) : !a.known ? (
                <small>{row?.failed ? "Unavailable" : "Reading…"}</small>
              ) : (
                <Switch
                  checked={a.on}
                  label={`Assign to ${a.label}`}
                  disabled={a.scope === "agent" ? grants.readOnly : !projects.canWrite || projects.busy}
                  onChange={(next) => {
                    setError(null);
                    if (a.scope === "agent")
                      grants.write({
                        scope: `agent:${member.agentId ?? ""}`,
                        skills: { [skill.name]: agentWideWrite(grants.config, member.agentId ?? "", "skills", skill.name, next) },
                      });
                    else if (row)
                      projects.setSkill(row.membership, skill.name, next).catch((cause: unknown) =>
                        setError(humanErrorMessage(cause, "The skill was not changed. Try again.")));
                  }}
                />
              )
            }
          />
        );
      })}
      {error ? <Note alert>{error}</Note> : null}
      <Heading>Required tools</Heading>
      {offered.length ? (
        <>
          <Note>
            {card.needs.every((n) => n.state === "allowed")
              ? "Everything this skill asks for is allowed."
              : card.needs.some((n) => n.state !== "allowed" && n.state !== "unknown")
                ? "Some of these need access in Nexus MCP Hub."
                : "The Hub has not reported access to some of these."}
          </Note>
          <div className="nx-pf-tiles">{offered.map((t) => <ToolTile key={t.id} card={t} onOpen={onOpen} />)}</div>
        </>
      ) : card.needs.length ? null : <Note>This skill does not ask for any tools.</Note>}
      {missing.length ? <Note>Not available on this machine: {missing.join(", ")}.</Note> : null}
      {unseen.length ? <Note>The Hub has not reported: {unseen.join(", ")}.</Note> : null}
      {harnessTools.length ? <Note>Harness tools it may use: {harnessTools.join(", ")}.</Note> : null}
    </div>
  );
}

export function ToolDetail({
  card,
  member,
  grants,
  hubKnown,
  skills,
  projects,
  backLabel,
  onBack,
  onOpen,
  onHistory,
  onHub,
}: {
  card: ToolCard;
  member: NexusMember;
  grants: AgentGrants;
  hubKnown: boolean;
  skills: readonly SkillCard[];
  projects: AgentProjects;
  backLabel: string;
  onBack: () => void;
  onOpen: (id: CatalogId) => void;
  onHistory: () => void;
  onHub: (tab: "global" | "by-agent") => void;
}) {
  const { server, tool } = card;
  const hub = server.kind === "hub";
  const usedBy = skillsUsing(card, skills);
  const roles = rolesNeeding(card, projects.skills);
  const target = tool ? `${server.name}/${tool.name}` : server.name;
  const own = tool ? Boolean(tool.isOverride) : server.hasAgentOverride;
  const item = tool ?? server;
  const verdict = TOOL_STATE[card.state];
  const locked = grants.hubReadOnly || !hubKnown;
  const reason = formatBlockedByReason(item.blockedBy, item.globalEnabled);
  const allServer = tool ? serverState(server, hubKnown) : null;
  return (
    <div data-testid="nexus-profile-tool">
      <DetailHead
        icon={tool ? <Wrench size={24} /> : <Plug size={24} />}
        kind={server.kind === "nexus" ? "Nexus" : hub ? `Nexus MCP Hub · ${card.source}` : "Custom server"}
        title={card.name}
        body={card.description}
        backLabel={backLabel}
        onBack={onBack}
      />
      <code className="nx-pf-wire">{card.wire}</code>
      <Heading>Effective access</Heading>
      <Row title={member.name} detail={policy(card)} end={<Verdict tone={verdict.tone}>{verdict.label}</Verdict>} testId="nexus-profile-access-row" />
      {reason && card.state !== "allowed" ? <Note>{reason}.</Note> : null}
      {roles.length ? <Note>Needed by {roles.join(", ")}. A role can ask for a tool but not grant it.</Note> : null}
      {grants.hubError ? <Note alert>{grants.hubError}</Note> : null}
      <div className="nx-pf-decision">
        {hub && card.state === "allowed" ? (
          <Button variant="outline" disabled={locked} onClick={() => grants.hubGrant(target, "deny")}>Revoke in Hub</Button>
        ) : null}
        {hub && card.state === "not-granted" ? (
          <Button variant="primary" disabled={locked} onClick={() => grants.hubGrant(target, "allow")}>Grant in Hub</Button>
        ) : null}
        {hub && card.state === "disabled" ? (
          <Button variant="outline" onClick={() => onHub("global")}>Open Hub setting</Button>
        ) : null}
        {hub && card.state === "blocked" ? (
          <Button
            variant="outline"
            onClick={() => (tool && item.blockedBy === "agent_provider" ? onOpen(`server:${server.name}`) : onHub("by-agent"))}
          >
            Open the blocking rule
          </Button>
        ) : null}
        {hub && own ? (
          <Button variant="outline" disabled={locked} onClick={() => grants.hubGrant(target, "default")}>Reset override</Button>
        ) : null}
        {!hub && server.kind !== "nexus" ? (
          <Switch
            checked={server.on}
            label={`Use ${card.name}`}
            disabled={grants.readOnly || server.locked}
            onChange={(next) =>
              grants.write({
                scope: `agent:${member.agentId ?? ""}`,
                mcpServers: { [server.name]: agentWideWrite(grants.config, member.agentId ?? "", "mcpServers", server.name, next) },
              })
            }
          />
        ) : null}
        {hub ? <LinkButton onClick={onHistory}>Grant history</LinkButton> : null}
      </div>
      {hub ? <Note>Hub changes take effect at once, in every project.</Note> : server.kind === "nexus" ? <Note>Nexus gives this to every agent.</Note> : <Note>This server is not in the Hub. The agent-wide switch covers all its tools and applies when {member.name} next starts.</Note>}
      {tool && allServer && hub ? (
        <>
          <Heading>Whole server</Heading>
          <Row
            icon={<Plug size={16} />}
            title={card.source}
            detail={`${server.tools.length - server.offTools.size} of ${server.tools.length} tools allowed`}
            end={<Verdict tone={TOOL_STATE[allServer].tone}>{TOOL_STATE[allServer].label}</Verdict>}
            onClick={() => onOpen(`server:${server.name}`)}
          />
        </>
      ) : null}
      {!tool && server.tools.length ? (
        <>
          <Heading>Tools · {server.tools.length}</Heading>
          <p className="nx-pf-wires">{server.tools.map((t) => <code key={t.name} title={t.description}>{t.name}</code>)}</p>
          {hub && server.overriddenTools.size ? (
            <Button variant="outline" disabled={locked} onClick={() => grants.resetHubTools(server.name, [...server.overriddenTools])}>
              Reset {server.overriddenTools.size} tool {server.overriddenTools.size === 1 ? "override" : "overrides"}
            </Button>
          ) : null}
        </>
      ) : null}
      <Heading>Used by</Heading>
      {usedBy.length ? (
        <div className="nx-pf-tiles">{usedBy.map((s) => <SkillTile key={s.id} card={s} onOpen={onOpen} />)}</div>
      ) : (
        <Note>No assigned skill asks for this.</Note>
      )}
    </div>
  );
}

/* ---------- Grant history ---------- */

export function GrantHistoryDialog({
  ui,
  scope,
  agentId,
  name,
  onAll,
  onClose,
}: {
  ui: NexusUi;
  scope: McpGrantsScope;
  agentId: string;
  name: string;
  onAll: () => void;
  onClose: () => void;
}) {
  const client = useMemo(() => createMcpGrantsClient(ui.ctx.backend, scope), [ui, scope]);
  const [read, setRead] = useState<{ client: typeof client; rows: readonly McpGrantAuditEntry[] | null } | null>(null);
  useEffect(() => {
    let live = true;
    void client.audit(200).then(
      (res) => live && setRead({ client, rows: Array.isArray(res?.entries) ? res.entries.filter((e) => e.agentId === agentId) : null }),
      () => live && setRead({ client, rows: null }),
    );
    return () => {
      live = false;
    };
  }, [client, agentId]);
  const rows = read?.client === client ? read.rows : undefined;
  return (
    <ProfileDialog
      title="Grant history"
      onClose={onClose}
      testId="nexus-profile-grant-history"
      note={<>Nexus MCP Hub · {name}</>}
      footer={<Button variant="outline" onClick={onAll}>Open MCP access</Button>}
    >
      {rows === undefined ? <Note>Reading history…</Note> : null}
      {rows === null ? <Note>Grant history is not available from this Hub.</Note> : null}
      {rows?.length === 0 ? <Note>No grant changes recorded for {name}.</Note> : null}
      {rows?.map((e) => (
        <Row
          key={`${e.revision}:${e.op}:${e.target ?? ""}`}
          title={e.target ?? "All overrides"}
          detail={[stamp(e.at), e.actor].filter(Boolean).join(" · ")}
          end={
            <Verdict tone={e.effect === "allow" ? "good" : e.effect === "deny" ? "warn" : "muted"}>
              {e.effect === "allow" ? "Granted" : e.effect === "deny" ? "Revoked" : "Reset"}
            </Verdict>
          }
        />
      ))}
    </ProfileDialog>
  );
}
