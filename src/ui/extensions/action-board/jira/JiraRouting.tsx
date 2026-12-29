import { useEffect, useMemo, useState } from "react";
import { ArrowRight } from "lucide-react";
import { ConfirmDialog } from "@/ui/design/patterns";
import { InnerHead, OneOf, OnOff, RowButton, RowGroup, SaveLine, SettingLine, StateWord, useSettingsLook } from "@/ui/design/patterns/settingRows";
import type { JiraProjectSummary, JiraStatusMappingError, JiraWorkflowStatus } from "@/runtime/types/projects";
import { statusLabel } from "../actionBoardModel";
import {
  jiraCall, pickMappingErrors, pickProjects, pickStatuses, resolveJiraDoor, useJiraBoard, useNow,
  type JiraBoardDoor, type JiraConnectionView, type JiraLinkView,
} from "./jiraBoard";
import { shortJiraReason, siteHost, syncedAgo } from "./jiraText";
import { JiraPeopleLinking } from "./JiraPeopleLinking";
import { openJiraConnections, ROUTING_ROWS } from "../settings/actionBoardSettingsIds";
import "./jira.css";

/**
 * a project's Jira routing. Pick a connection, then a Jira
 * project, save; then map each Lens stage to a Jira status ("Auto" clears).
 * Statuses can only be listed for a saved route (board.jira_list_statuses
 * reads the project's link), so the mapping appears once the route is saved.
 */
export const LENS_STAGES = ["backlog", "todo", "in_progress", "in_review", "blocked", "done", "cancelled"] as const;

const AUTO = "";

export function JiraRouting({ projectId, door: explicit, manageConnections = openJiraConnections }: {
  projectId: string;
  door?: JiraBoardDoor;
  manageConnections?(connectionId?: string): void;
}) {
  const door = resolveJiraDoor(explicit);
  const board = useJiraBoard(door);
  const link = board.links.find(row => row.projectId === projectId) ?? null;
  const look = useSettingsLook();
  if (look) return <>
    <InnerHead back="Jira" onBack={() => manageConnections()} title={`${link?.projectName ?? "This project"} in Jira`} say="Where this project’s tickets go." />
    {board.phase === "ready" ? <Routing key={`${projectId}:${link?.connectionId ?? ""}:${link?.jiraProjectKey ?? ""}`} projectId={projectId} door={door}
      connections={board.connections} links={board.links} link={link} reload={board.reload} manageConnections={manageConnections} />
      : board.phase === "loading" ? null : <p className="lens-rows-none" role="alert">{board.error}</p>}
  </>;
  if (board.phase === "unavailable") return <p className="lens-jira-empty">{board.error}</p>;
  if (board.phase === "loading") return <p className="lens-jira-empty" role="status">Checking…</p>;
  if (board.phase === "error") return <div className="lens-jira-alert" data-tone="bad" role="alert">
    <span className="lens-jira-dot" data-tone="bad" aria-hidden="true" /><span>{board.error}</span>
  </div>;
  // Re-key on the saved route so a change elsewhere resets the draft.
  const saved = `${projectId}:${link?.connectionId ?? ""}:${link?.jiraProjectKey ?? ""}`;
  return <Routing key={saved} projectId={projectId} door={door} connections={board.connections} links={board.links}
    link={link} reload={board.reload} manageConnections={manageConnections} />;
}

function Routing({ projectId, door, connections, links, link, reload, manageConnections }: {
  projectId: string; door: JiraBoardDoor | undefined; connections: JiraConnectionView[]; links: JiraLinkView[];
  link: JiraLinkView | null; reload(): Promise<void>; manageConnections(connectionId?: string): void;
}) {
  const look = useSettingsLook();
  const [connectionId, setConnectionId] = useState(link?.connectionId ?? "");
  const [key, setKey] = useState(link?.jiraProjectKey ?? "");
  const [projects, setProjects] = useState<{ forId: string; list: JiraProjectSummary[] | null; error: string | null }>();
  const [busy, setBusy] = useState<"save" | "remove" | "inbound" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [sharedAfterSave, setSharedAfterSave] = useState<string[] | null>(null);
  const connection = connections.find(c => c.connectionId === connectionId) ?? null;
  const usable = connection !== null && !connection.tokenRejected;
  const now = useNow();

  async function toggleInbound(nextEnabled: boolean) {
    if (!door?.jiraSetInbound || busy) return;
    setBusy("inbound");
    setError(null);
    const answer = await jiraCall(
      () => door.jiraSetInbound!({ projectId, inboundEnabled: nextEnabled }),
      () => true,
      "Could not update Jira import settings.",
    );
    setBusy(null);
    if (!answer.ok) { setError(shortJiraReason(answer.error).text); return; }
    void reload();
  }

  async function chooseReceiver(targetProjectId: string) {
    if (!door?.jiraSetInbound || !targetProjectId || busy) return;
    setBusy("inbound");
    setError(null);
    const answer = await jiraCall(
      () => door.jiraSetInbound!({ projectId: targetProjectId, inboundReceiver: true }),
      () => true,
      "Could not update the receiving project.",
    );
    setBusy(null);
    if (!answer.ok) { setError(shortJiraReason(answer.error).text); return; }
    void reload();
  }

  useEffect(() => {
    if (!usable || !connection) return;
    let live = true;
    const forId = connection.connectionId;
    setProjects({ forId, list: null, error: null });
    void jiraCall(door?.jiraListProjects && (() => door.jiraListProjects!({ connectionId: forId })),
      raw => pickProjects(raw.projects), "Could not list Jira projects.").then(answer => {
      if (!live) return;
      setProjects(answer.ok ? { forId, list: answer.value, error: null } : { forId, list: [], error: answer.error });
    });
    return () => { live = false; };
  }, [door, usable, connection?.connectionId]); // keyed by id: a re-read connection object must not refetch

  const list = projects?.forId === connectionId ? projects.list : null;
  // The saved key stays choosable while the list loads or if Jira no longer lists it.
  const options = useMemo(() => {
    const out = [...(list ?? [])];
    if (link?.jiraProjectKey && link.connectionId === connectionId && !out.some(p => p.key === link.jiraProjectKey)) {
      out.unshift({ key: link.jiraProjectKey, name: link.jiraProjectName ?? link.jiraProjectKey });
    }
    return out;
  }, [list, link, connectionId]);
  const picked = options.find(p => p.key === key) ?? null;
  const isSaved = Boolean(link?.jiraProjectKey) && link?.connectionId === connectionId && link?.jiraProjectKey === key;
  const dirty = !isSaved && Boolean(connectionId && key);
  const name = (id: string) => links.find(row => row.projectId === id)?.projectName ?? (id || "Default board");
  const sharedNow = isSaved
    ? (sharedAfterSave ?? link?.sharedWithProjectIds ?? [])
    : links.filter(row => row.projectId !== projectId && row.connectionId === connectionId && row.jiraProjectKey === key && key)
      .map(row => row.projectId);

  async function save() {
    if (!connection || !picked || busy) return;
    setBusy("save");
    setError(null);
    const answer = await jiraCall(door?.jiraLinkProject && (() => door.jiraLinkProject!({
      projectId, connectionId: connection.connectionId, jiraProjectKey: picked.key, jiraProjectName: picked.name,
    })), raw => (Array.isArray(raw.sharedWithProjectIds) ? raw.sharedWithProjectIds.filter((p): p is string => typeof p === "string") : []),
    "Could not save the routing.");
    setBusy(null);
    if (!answer.ok) { setError(shortJiraReason(answer.error).text); return; }
    setSharedAfterSave(answer.value);
    void reload();
  }
  async function remove() {
    setBusy("remove");
    const answer = await jiraCall(door?.jiraLinkProject && (() => door.jiraLinkProject!({
      projectId, connectionId: null, jiraProjectKey: null,
    })), () => true, "Could not remove the routing.");
    setBusy(null);
    if (!answer.ok) { setError(shortJiraReason(answer.error).text); return; }
    setConfirmRemove(false);
    void reload();
  }
  const projectNote = !connectionId
    ? (connections.length ? "Select a site and account to see its Jira projects." : "Add a connection in Action Board to get started.")
    : connection?.tokenRejected ? null
      : projects?.forId === connectionId && projects.error ? shortJiraReason(projects.error).text
        : connection ? `Connected · ${connection.email}` : null;
  const removal = <ConfirmDialog open={confirmRemove} destructive title="Remove routing?"
    description={`Sync stops for ${name(projectId)}. Existing tickets and the shared Jira connection stay in place.`}
    confirmLabel="Remove routing" busy={busy === "remove"} error={null}
    onCancel={() => setConfirmRemove(false)} onConfirm={() => void remove()} />;
  const undo = () => { setConnectionId(link?.connectionId ?? ""); setKey(link?.jiraProjectKey ?? ""); setError(null); };
  if (look) {
    const leaves = Boolean(link?.jiraProjectKey) && !connectionId;
    return <>
      <RowGroup>
        <SettingLine label="Connection" rowId={ROUTING_ROWS.connection} hint={connectionId ? connection?.email : "Tickets stay in Lens."} stacked>
          <OneOf label="Connection" value={connectionId || "none"} disabled={busy !== null}
            options={[{ value: "none", label: "Nowhere" }, ...connections.map(c => ({ value: c.connectionId, label: siteHost(c.siteUrl) }))]}
            onChange={id => { setConnectionId(id === "none" ? "" : id); setKey(id === link?.connectionId ? link.jiraProjectKey ?? "" : ""); setError(null); setSharedAfterSave(null); }} />
        </SettingLine>
        {connection?.tokenRejected && <div className="lens-row-save"><p role="status"><StateWord tone="warn">This connection needs a new token first.</StateWord></p>
          <RowButton onClick={() => manageConnections(connection.connectionId)}>Open it</RowButton></div>}
        {usable && <SettingLine label="Jira project" rowId={ROUTING_ROWS.project} stacked
          hint={projects?.forId === connectionId && projects.error ? shortJiraReason(projects.error).text
            : isSaved && link ? `Last synced ${syncedAgo(link.lastSyncAt, now)}${link.linkedCount ? `, ${link.linkedCount} linked` : ""}.` : undefined}>
          <OneOf label="Jira project" value={key} disabled={busy !== null || !options.length} shown={list && !options.length ? "None found" : "Choose one"}
            options={options.map(p => ({ value: p.key, label: `${p.name} (${p.key})` }))}
            onChange={next => { setKey(next); setError(null); setSharedAfterSave(null); }} />
        </SettingLine>}
      </RowGroup>
      {sharedNow.length > 0 && <p className="lens-rows-after">{key} also gets the tickets from {sharedNow.map(name).join(", ")}.</p>}
      <SaveLine changed={dirty || leaves} saving={busy !== null} error={error} canSave={leaves || Boolean(picked && usable)}
        onUndo={undo} onSave={() => (leaves ? setConfirmRemove(true) : void save())} />
      {isSaved && link && !connection?.tokenRejected && (
        <RowGroup title="From Jira" say="Bring newly created Jira issues into Lens as unassigned tickets.">
          <SettingLine
            label="Import new tickets from Jira"
            hint={link.inboundEnabled && !link.inboundReceiver && sharedNow.length > 0
              ? (link.needsInboundReceiverChoice
                ? `Pick which project receives new ${key} tickets below before importing starts.`
                : `New ${key} tickets currently go to ${name(link.sharedInboundReceiverProjectId ?? "")}.`)
              : "Only tickets created after this is turned on."}
          >
            <OnOff label="Import new tickets from Jira" value={link.inboundEnabled} disabled={busy !== null}
              onChange={next => void toggleInbound(next)} />
          </SettingLine>
          {sharedNow.length > 0 && (
            <SettingLine
              label={`Receive new ${key} tickets`}
              hint={link.needsInboundReceiverChoice
                ? `Choose which Lens project receives new tickets from ${key}.`
                : `Only one Lens project linked to ${key} receives new tickets.`}
              stacked
            >
              <OneOf
                label={`Receive new ${key} tickets`}
                value={link.sharedInboundReceiverProjectId ?? ""}
                disabled={busy !== null}
                shown="Choose a project"
                options={[projectId, ...sharedNow].map(pid => ({ value: pid, label: name(pid) }))}
                onChange={pid => void chooseReceiver(pid)}
              />
            </SettingLine>
          )}
        </RowGroup>
      )}
      {isSaved && link && !connection?.tokenRejected && <JiraPeopleLinking projectId={projectId} door={door} />}
      {isSaved && link && !connection?.tokenRejected && <StatusMapping projectId={projectId} door={door} link={link} reload={reload} />}
      {removal}
    </>;
  }
  return <div className="lens-jira-routing">
    <div className="lens-jira-top">
      <h2>Destination</h2>
      <button type="button" className="lens-jira-btn" data-variant="quiet" onClick={() => manageConnections()}>
        Manage connections<ArrowRight aria-hidden="true" />
      </button>
    </div>
    <section className="lens-jira lens-jira-box">
      <label className="lens-jira-field" data-settings-row={ROUTING_ROWS.connection}>Connection
        <select className="lens-jira-input" aria-label="Connection" value={connectionId} disabled={busy !== null}
          onChange={event => { setConnectionId(event.target.value); setKey(""); setError(null); setSharedAfterSave(null); }}>
          <option value="">Choose a connection</option>
          {connections.map(c => <option key={c.connectionId} value={c.connectionId}>
            {siteHost(c.siteUrl)} · {c.email}{c.tokenRejected ? " (token rejected)" : ""}
          </option>)}
        </select>
      </label>
      {connection?.tokenRejected ? <div className="lens-jira-alert" data-tone="warn" role="status">
        <span className="lens-jira-dot" data-tone="warn" aria-hidden="true" />
        <span>Key no longer valid. Replace it in Action Board before routing tickets.</span>
        <button type="button" className="lens-jira-btn" data-size="sm" onClick={() => manageConnections(connection.connectionId)}>Reconnect</button>
      </div> : projectNote && <p className="lens-jira-say">{projectNote}</p>}
      {usable && <label className="lens-jira-field" data-settings-row={ROUTING_ROWS.project}>Jira project
        <select className="lens-jira-input" aria-label="Jira project" value={key} disabled={busy !== null || (!list && !options.length)}
          onChange={event => { setKey(event.target.value); setError(null); setSharedAfterSave(null); }}>
          <option value="">{!list && !options.length ? "Loading projects…" : options.length ? "Choose a Jira project" : "No projects found"}</option>
          {options.map(p => <option key={p.key} value={p.key}>{p.key} · {p.name}</option>)}
        </select>
      </label>}
      {sharedNow.length > 0 && <div className="lens-jira-alert" data-tone="warn" role="status">
        <span className="lens-jira-dot" data-tone="warn" aria-hidden="true" />
        <span>{key} is also routed from {sharedNow.map(name).join(", ")}. Tickets from {sharedNow.length > 1 ? "these projects" : "both projects"} land in the same Jira project.</span>
      </div>}
      {isSaved && link && !connection?.tokenRejected && (
        <div className="lens-jira-inbound">
          <label className="lens-jira-toggle">
            <input
              type="checkbox"
              checked={link.inboundEnabled}
              disabled={busy !== null}
              onChange={event => void toggleInbound(event.target.checked)}
            />
            <span>
              <strong>Import new tickets from Jira</strong>
              <small className="lens-jira-hint">
                {link.inboundEnabled && !link.inboundReceiver && sharedNow.length > 0
                  ? (link.needsInboundReceiverChoice
                    ? `Pick which project receives new ${key} tickets below before importing starts.`
                    : `New ${key} tickets currently go to ${name(link.sharedInboundReceiverProjectId ?? "")}.`)
                  : "Only tickets created after this is turned on."}
              </small>
            </span>
          </label>
          {sharedNow.length > 0 && (
            <label className="lens-jira-field">
              Receive new {key} tickets in
              <select
                className="lens-jira-input"
                aria-label={`Receive new ${key} tickets`}
                value={link.sharedInboundReceiverProjectId ?? ""}
                disabled={busy !== null}
                onChange={event => void chooseReceiver(event.target.value)}
              >
                <option value="">Choose which project receives new tickets</option>
                {[projectId, ...sharedNow].map(pid => (
                  <option key={pid} value={pid}>{name(pid)}</option>
                ))}
              </select>
              {link.needsInboundReceiverChoice && (
                <small className="lens-jira-hint">
                  Two Lens projects share {key}. Pick one to receive new Jira tickets.
                </small>
              )}
            </label>
          )}
        </div>
      )}
      {isSaved && link && <p className="lens-jira-say">Last synced {syncedAgo(link.lastSyncAt, now)}
        {link.linkedCount ? ` · ${link.linkedCount} ${link.linkedCount === 1 ? "ticket" : "tickets"} linked` : ""}</p>}
      {error && <div className="lens-jira-alert" data-tone="bad" role="alert">
        <span className="lens-jira-dot" data-tone="bad" aria-hidden="true" /><span>{error}</span>
      </div>}
    </section>
    {isSaved && link && !connection?.tokenRejected && <JiraPeopleLinking projectId={projectId} door={door} />}
    {isSaved && link && !connection?.tokenRejected && <StatusMapping projectId={projectId} door={door} link={link} reload={reload} />}
    <div className="lens-jira-actions lens-jira-foot">
      {link?.jiraProjectKey && <button type="button" className="lens-jira-btn" data-variant="danger-text"
        disabled={busy !== null} onClick={() => setConfirmRemove(true)}>Remove routing</button>}
      <button type="button" className="lens-jira-btn" data-variant="quiet" disabled={!dirty || busy !== null}
        onClick={undo}>Reset</button>
      <button type="button" className="lens-jira-btn" data-variant="primary" disabled={!dirty || !picked || !usable || busy !== null}
        onClick={() => void save()}>{busy === "save" ? <><span className="lens-jira-spin" aria-hidden="true" />Saving…</> : "Save routing"}</button>
    </div>
    {removal}
  </div>;
}

/** Lens stage -> Jira status, per row; "Auto" leaves it to Lens's name matching. */
function StatusMapping({ projectId, door, link, reload }: {
  projectId: string; door: JiraBoardDoor | undefined; link: JiraLinkView; reload(): Promise<void>;
}) {
  const [statuses, setStatuses] = useState<JiraWorkflowStatus[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>(link.statusMapping);
  const [errors, setErrors] = useState<JiraStatusMappingError[]>(link.statusMappingErrors);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "bad" | "good"; text: string } | null>(null);
  const savedJson = JSON.stringify(link.statusMapping);
  useEffect(() => {
    setDraft(link.statusMapping);
    setErrors(link.statusMappingErrors);
  }, [savedJson]);
  useEffect(() => {
    let live = true;
    void jiraCall(door?.jiraListStatuses && (() => door.jiraListStatuses!({ projectId })),
      raw => pickStatuses(raw.statuses), "Could not read the Jira statuses.").then(answer => {
      if (!live) return;
      if (answer.ok) setStatuses(answer.value);
      else { setStatuses([]); setLoadError(shortJiraReason(answer.error).text); }
    });
    return () => { live = false; };
  }, [door, projectId]);
  const known = new Set((statuses ?? []).map(s => s.id));
  const broken = new Set(errors.map(e => e.lensStatus));
  // A mapped id Jira no longer lists needs remapping, even before the backend says so.
  if (statuses?.length) for (const [stage, id] of Object.entries(draft)) if (!known.has(id)) broken.add(stage);
  const dirty = JSON.stringify(clean(draft)) !== JSON.stringify(clean(link.statusMapping));
  async function save() {
    setBusy(true);
    setMessage(null);
    const statusMapping = clean(draft);
    const answer = await jiraCall(door?.jiraSetStatusMapping && (() => door.jiraSetStatusMapping!({ projectId, statusMapping })),
      raw => pickMappingErrors(raw.statusMappingErrors), "Could not save the status mapping.");
    setBusy(false);
    if (!answer.ok) { setMessage({ tone: "bad", text: shortJiraReason(answer.error).text }); return; }
    setErrors(answer.value);
    setMessage({ tone: "good", text: "Status mapping saved." });
    void reload();
  }
  function choose(stage: string, id: string) {
    const next = { ...draft };
    if (id === AUTO) delete next[stage];
    else next[stage] = id;
    setDraft(next);
    setMessage(null);
  }
  if (useSettingsLook()) return <RowGroup title="Stages" rowId={ROUTING_ROWS.statusMapping} say="What each stage in Lens is called in Jira." aria-busy={statuses === null || undefined}>
    {loadError && <p role="alert" data-tone="bad">{loadError}</p>}
    {LENS_STAGES.map(stage => {
      const label = statusLabel(stage, { egregoreProjectId: projectId });
      return <SettingLine key={stage} label={label} hint={broken.has(stage) ? "Jira no longer has the chosen one." : undefined}>
        <OneOf label={`${label} in Jira`} value={draft[stage] ?? "auto"} disabled={busy || statuses === null} shown={statuses ? "Missing" : ""}
          options={[{ value: "auto", label: "Automatic" }, ...(statuses ?? []).map(s => ({ value: s.id, label: s.name }))]}
          onChange={id => choose(stage, id === "auto" ? AUTO : id)} />
      </SettingLine>;
    })}
    <SaveLine changed={dirty} saving={busy} error={message?.tone === "bad" ? message.text : null} note={message?.text}
      onUndo={() => { setDraft(link.statusMapping); setMessage(null); }} onSave={() => void save()} />
  </RowGroup>;
  return <>
    <div className="lens-jira-top">
      <h2 data-settings-row={ROUTING_ROWS.statusMapping}>Status mapping</h2>
      <span className="lens-jira-count">Lens → Jira</span>
    </div>
    <section className="lens-jira lens-jira-box lens-jira-map" aria-busy={statuses === null || undefined}>
      {loadError && <div className="lens-jira-alert" data-tone="bad" role="alert">
        <span className="lens-jira-dot" data-tone="bad" aria-hidden="true" /><span>{loadError}</span>
      </div>}
      {LENS_STAGES.map(stage => {
        const label = statusLabel(stage, { egregoreProjectId: projectId });
        const value = draft[stage] ?? AUTO;
        const stale = broken.has(stage);
        return <label key={stage} className="lens-jira-maprow" data-stage={stage} data-stale={stale || undefined}>
          <span className="lens-jira-mapname">{label}{stale && <span className="lens-jira-badge" data-tone="warn">Needs remapping</span>}</span>
          <ArrowRight aria-hidden="true" />
          <select className="lens-jira-input" aria-label={`Jira status for ${label}`} value={value}
            disabled={busy || statuses === null}
            onChange={event => choose(stage, event.target.value)}>
            <option value={AUTO}>Auto</option>
            {value && !known.has(value) && <option value={value}>{statuses === null ? "Loading…" : `Missing status (${value})`}</option>}
            {(statuses ?? []).map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>;
      })}
    </section>
    <div className="lens-jira-actions lens-jira-foot">
      {message && <span className="lens-jira-result" role={message.tone === "bad" ? "alert" : "status"}
        data-tone={message.tone === "bad" ? "warn" : undefined}>{message.text}</span>}
      <button type="button" className="lens-jira-btn" data-variant="quiet" disabled={!dirty || busy}
        onClick={() => { setDraft(link.statusMapping); setMessage(null); }}>Reset</button>
      <button type="button" className="lens-jira-btn" data-variant="primary" disabled={!dirty || busy || statuses === null}
        onClick={() => void save()}>{busy ? <><span className="lens-jira-spin" aria-hidden="true" />Saving…</> : "Save mapping"}</button>
    </div>
  </>;
}

function clean(mapping: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(mapping).filter(([, id]) => id).sort(([a], [b]) => a.localeCompare(b)));
}
