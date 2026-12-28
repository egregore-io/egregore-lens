import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { ArrowLeft, Check, ChevronRight, Plus, RefreshCw } from "lucide-react";
import { ConfirmDialog } from "@/ui/design/patterns";
import { InnerHead, RowButton, RowGroup, SaveLine, SettingLine, StateWord, TextField, useSettingsLook } from "@/ui/design/patterns/settingRows";
import {
  connectJira, jiraCall, pickSync, resolveJiraDoor, useJiraBoard, useNow,
  type JiraBoardDoor, type JiraConnectionView, type JiraLinkView, type JiraSyncView,
} from "./jiraBoard";
import { disconnectImpactText, shortJiraReason, siteHost, syncedAgo, syncResultText, type JiraField } from "./jiraText";
import { BOARD_ROWS, openJiraRouting, takePendingJiraConnection } from "../settings/actionBoardSettingsIds";
import "./jira.css";

/**
 * Settings > Action Board > Jira. Board-level connections only:
 * site, account, token and health, each with the projects that use it ("Used
 * by" opens that project's routing). Routing itself lives on the project's
 * Jira routing page.
 *
 * Tokens live only in uncontrolled password inputs: read once on submit,
 * handed to the runtime, and the field is emptied on any answer. A saved token
 * reads "Token saved" and is never shown back.
 */
type Stage =
  | { kind: "list" }
  | { kind: "detail"; id: string }
  | { kind: "new" }
  | { kind: "replace"; id: string };

export function JiraConnections({ door: explicit, openRouting = openJiraRouting }: {
  door?: JiraBoardDoor;
  openRouting?(projectId: string): void;
}) {
  const door = resolveJiraDoor(explicit);
  const board = useJiraBoard(door);
  const [stage, setStage] = useState<Stage>(() => {
    const pending = takePendingJiraConnection();
    return pending ? { kind: "detail", id: pending } : { kind: "list" };
  });
  const now = useNow();
  if (board.phase === "unavailable") return <p className="lens-jira-empty">{board.error}</p>;
  const current = stage.kind === "detail" || stage.kind === "replace"
    ? board.connections.find(c => c.connectionId === stage.id) ?? null : null;
  // A connection that went away (disconnected elsewhere) returns to the list.
  if ((stage.kind === "detail" || stage.kind === "replace") && board.phase === "ready" && !current) {
    return <ConnectionList board={board} now={now} open={id => setStage({ kind: "detail", id })}
      reconnect={id => setStage({ kind: "replace", id })} add={() => setStage({ kind: "new" })} openRouting={openRouting} />;
  }
  if (stage.kind === "new") {
    return <Shell back={() => setStage({ kind: "list" })} crumb="Add connection">
      <NewConnection door={door} done={id => { void board.reload(); setStage(id ? { kind: "detail", id } : { kind: "list" }); }}
        cancel={() => setStage({ kind: "list" })} />
    </Shell>;
  }
  if (current && stage.kind === "replace") {
    return <Shell back={() => setStage({ kind: "list" })} crumb={siteHost(current.siteUrl)}>
      <ReplaceToken door={door} connection={current}
        done={() => { void board.reload(); setStage({ kind: "detail", id: current.connectionId }); }}
        cancel={() => setStage({ kind: "detail", id: current.connectionId })} />
    </Shell>;
  }
  if (current) {
    return <Shell back={() => setStage({ kind: "list" })} crumb={siteHost(current.siteUrl)}>
      <ConnectionDetail door={door} connection={current} links={board.links} now={now} openRouting={openRouting}
        reload={board.reload} replace={() => setStage({ kind: "replace", id: current.connectionId })}
        gone={() => { void board.reload(); setStage({ kind: "list" }); }} />
    </Shell>;
  }
  return <ConnectionList board={board} now={now} open={id => setStage({ kind: "detail", id })}
    reconnect={id => setStage({ kind: "replace", id })} add={() => setStage({ kind: "new" })} openRouting={openRouting} />;
}

function Shell({ back, crumb, children }: { back(): void; crumb: string; children: ReactNode }) {
  if (useSettingsLook()) return <><InnerHead back="Jira" onBack={back} title={crumb} />{children}</>;
  return <div className="lens-jira-board">
    <nav className="lens-jira-crumb" aria-label="Jira">
      <button type="button" className="lens-jira-btn" data-variant="quiet" onClick={back}>
        <ArrowLeft aria-hidden="true" />Connections
      </button>
      <span aria-hidden="true">/</span><span className="lens-jira-crumb-here">{crumb}</span>
    </nav>
    {children}
  </div>;
}

/** Health, in the badge's words. */
export function connectionHealth(c: JiraConnectionView): { tone: "good" | "warn"; label: string } {
  if (c.tokenRejected) return { tone: "warn", label: "Key no longer valid" };
  if (c.lastError) return { tone: "warn", label: "Retrying" };
  return { tone: "good", label: "Connected" };
}

function Badge({ connection }: { connection: JiraConnectionView }) {
  const health = connectionHealth(connection);
  if (useSettingsLook()) return <StateWord tone={health.tone}>{connection.tokenRejected ? "Key no longer valid" : health.label}</StateWord>;
  return <span className="lens-jira-badge" data-tone={health.tone}>
    <span className="lens-jira-dot" data-tone={health.tone} aria-hidden="true" />{health.label}
  </span>;
}

function JiraMark() {
  return <span className="lens-jira-mark" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 2h13v13a5 5 0 0 1-5-5V7h-3a5 5 0 0 1-5-5Zm-4 6h11v11a5 5 0 0 1-5-5v-1h-1a5 5 0 0 1-5-5Zm-4 6h9v9a5 5 0 0 1-5-4 5 5 0 0 1-4-5Z" /></svg>
  </span>;
}

/** A name the person chose, not the backend's default (the site's host name). */
function customLabel(c: JiraConnectionView): boolean {
  const site = siteHost(c.siteUrl);
  return Boolean(c.label) && c.label !== site && c.label !== site.replace(/:\d+$/, "");
}

export function usedBy(connectionId: string, links: readonly JiraLinkView[]): JiraLinkView[] {
  return links.filter(link => link.connectionId === connectionId && link.jiraProjectKey);
}

function UsedBy({ links, openRouting, prefix }: { links: JiraLinkView[]; openRouting(projectId: string): void; prefix?: boolean }) {
  return <div className="lens-jira-tags">
    {prefix && <span>Used by</span>}
    {links.length ? links.map(link => (
      <button key={link.projectId} type="button" className="lens-jira-tag"
        aria-label={`${link.projectName} Jira routing`} onClick={() => openRouting(link.projectId)}>
        {link.projectName}<ChevronRight aria-hidden="true" />
      </button>
    )) : <span>no projects</span>}
  </div>;
}

function ConnectionList({ board, now, open, reconnect, add, openRouting }: {
  board: ReturnType<typeof useJiraBoard>; now: number;
  open(id: string): void; reconnect(id: string): void; add(): void; openRouting(projectId: string): void;
}) {
  const { connections, links } = board;
  if (useSettingsLook()) return <>
    {board.phase === "error" && <p role="alert" data-tone="bad">{board.error ?? "Could not read the Jira connections."}</p>}
    <RowGroup title="Connections" count={connections.length} rowId={BOARD_ROWS.jiraConnections} aria-label="Jira connections" aria-busy={board.phase === "loading" || undefined}
      action={<RowButton aria-label="Add a Jira connection" onClick={add}><Plus aria-hidden="true" />Add</RowButton>}>
      {connections.map(c => {
        const site = siteHost(c.siteUrl);
        const users = usedBy(c.connectionId, links).map(link => link.projectName);
        return <SettingLine key={c.connectionId} data-connection={c.connectionId} label={customLabel(c) ? `${c.label}, ${site}` : site}
          hint={`${c.email}. ${users.length ? `Used by ${new Intl.ListFormat("en").format(users)}.` : "No project uses it yet."}`}
          onOpen={() => open(c.connectionId)}><Badge connection={c} /></SettingLine>;
      })}
      {board.phase === "ready" && !connections.length && <p className="lens-rows-none">No Jira connections yet.</p>}
    </RowGroup>
    {links.length > 0 && <RowGroup title="Projects" say="Where each project’s tickets go.">
      {links.map(link => {
        const connection = connections.find(c => c.connectionId === link.connectionId);
        return <SettingLine key={link.projectId} label={link.projectName} onOpen={() => openRouting(link.projectId)}
          hint={!link.jiraProjectKey || !connection ? "Not sent to Jira" : connection.tokenRejected ? "Waits for a new token"
            : `Goes to ${link.jiraProjectName ?? link.jiraProjectKey} on ${siteHost(connection.siteUrl)}`} />;
      })}
    </RowGroup>}
  </>;
  return <div className="lens-jira-board">
    <div className="lens-jira-top">
      <h2 data-settings-row={BOARD_ROWS.jiraConnections}>Connections · {connections.length}</h2>
      <button type="button" className="lens-jira-btn" data-variant="primary" onClick={add}>
        <Plus aria-hidden="true" />Add connection
      </button>
    </div>
    {board.phase === "error" && <Alert tone="bad">{board.error ?? "Could not read the Jira connections."}</Alert>}
    <section className="lens-jira-box" aria-label="Jira connections" aria-busy={board.phase === "loading" || undefined}>
      {board.phase === "loading" ? <div className="lens-jira-row"><span className="lens-jira-muted">Checking…</span></div>
        : connections.length ? connections.map(c => {
          const site = siteHost(c.siteUrl);
          return <div key={c.connectionId} className="lens-jira-row" data-connection={c.connectionId}>
            <JiraMark />
            <div className="lens-jira-row-main">
              <div className="lens-jira-line"><h3>{customLabel(c) ? `${c.label} · ${site}` : site}</h3><Badge connection={c} /></div>
              <p>{c.email}</p>
              <UsedBy links={usedBy(c.connectionId, links)} openRouting={openRouting} prefix />
              <div className="lens-jira-meta">Last checked {syncedAgo(c.lastSyncAt, now)}</div>
            </div>
            {c.tokenRejected
              ? <button type="button" className="lens-jira-btn" data-variant="primary"
                aria-label={`Reconnect ${c.email} on ${site}`} onClick={() => reconnect(c.connectionId)}>Reconnect</button>
              : <button type="button" className="lens-jira-btn" aria-label={`Configure ${c.email} on ${site}`}
                onClick={() => open(c.connectionId)}>Configure<ChevronRight aria-hidden="true" /></button>}
          </div>;
        }) : <div className="lens-jira-row"><span className="lens-jira-muted">No Jira connections yet.</span></div>}
    </section>
  </div>;
}

function Alert({ tone, children }: { tone: "bad" | "warn"; children: string }) {
  return <div className="lens-jira-alert" data-tone={tone} role={tone === "bad" ? "alert" : "status"}>
    <span className="lens-jira-dot" data-tone={tone} aria-hidden="true" /><span>{children}</span>
  </div>;
}

function Spin() {
  return <span className="lens-jira-spin" aria-hidden="true" />;
}

const TOKEN_HINT = "Create one in your Atlassian account under Security, API tokens. Lens stores it and never shows it again.";

function NewConnection({ door, done, cancel }: { door: JiraBoardDoor | undefined; done(id?: string): void; cancel(): void }) {
  const [siteUrl, setSiteUrl] = useState("");
  const [email, setEmail] = useState("");
  const [failure, setFailure] = useState<{ text: string; fields: JiraField[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const token = useRef<HTMLInputElement>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const input = token.current;
    setBusy(true);
    setFailure(null);
    let answer;
    try {
      answer = await connectJira(door, { siteUrl: siteUrl.trim(), email: email.trim(), token: input?.value ?? "" });
    } finally {
      if (input) input.value = "";
      setBusy(false);
    }
    if (answer.ok) done(answer.connectionId);
    else setFailure(shortJiraReason(answer.error));
  }
  const invalid = (field: JiraField) => (failure?.fields.includes(field) ? true : undefined);
  if (useSettingsLook()) return <form onSubmit={event => void submit(event)} aria-busy={busy || undefined}>
    <RowGroup>
      <SettingLine label="Site" stacked><TextField type="url" name="jira-site" aria-label="Site" placeholder="https://your-site.atlassian.net"
        required disabled={busy} aria-invalid={invalid("site")} value={siteUrl} onChange={event => setSiteUrl(event.target.value)} /></SettingLine>
      <SettingLine label="Email" stacked><TextField type="email" name="jira-email" aria-label="Email" placeholder="you@example.com"
        required disabled={busy} aria-invalid={invalid("email")} value={email} onChange={event => setEmail(event.target.value)} /></SettingLine>
      <TokenField inputRef={token} busy={busy} invalid={invalid("token")} again={Boolean(failure)} />
    </RowGroup>
    {failure && <p role="alert" data-tone="bad">{failure.text}</p>}
    <div className="lens-row-actions" data-end=""><RowButton kind="quiet" disabled={busy} onClick={cancel}>Cancel</RowButton>
      <RowButton type="submit" kind="key" disabled={busy}>Connect</RowButton></div>
  </form>;
  return <section className="lens-jira">
    <h2>Connect Jira Cloud</h2>
    <form onSubmit={event => void submit(event)} aria-busy={busy || undefined}>
      <label className="lens-jira-field">Site URL
        <input className="lens-jira-input" type="url" name="jira-site" placeholder="https://your-site.atlassian.net"
          autoComplete="off" spellCheck={false} required disabled={busy} aria-invalid={invalid("site")}
          value={siteUrl} onChange={event => setSiteUrl(event.target.value)} />
      </label>
      <label className="lens-jira-field">Atlassian email
        <input className="lens-jira-input" type="email" name="jira-email" placeholder="you@example.com"
          autoComplete="off" spellCheck={false} required disabled={busy} aria-invalid={invalid("email")}
          value={email} onChange={event => setEmail(event.target.value)} />
      </label>
      <TokenField inputRef={token} busy={busy} invalid={invalid("token")} again={Boolean(failure)} />
      {failure && <Alert tone="bad">{failure.text}</Alert>}
      <div className="lens-jira-actions">
        <button type="submit" className="lens-jira-btn" data-variant="primary" disabled={busy}>
          {busy ? <><Spin />Connecting…</> : "Connect"}
        </button>
        <button type="button" className="lens-jira-btn" data-variant="quiet" disabled={busy} onClick={cancel}>Cancel</button>
      </div>
    </form>
  </section>;
}

function TokenField({ inputRef, busy, invalid, again, label = "API token" }: {
  inputRef: RefObject<HTMLInputElement>; busy: boolean; invalid?: true; again: boolean; label?: string;
}) {
  if (useSettingsLook()) return <SettingLine label={label} hint="Make one in your Atlassian account, under Security. Lens keeps it and never shows it again." stacked>
    <TextField ref={inputRef} type="password" name="jira-token" aria-label={label} placeholder={again ? "Paste it here again" : "Paste it here"}
      required disabled={busy} aria-invalid={invalid} defaultValue="" />
  </SettingLine>;
  return <label className="lens-jira-field">{label}
    <input ref={inputRef} className="lens-jira-input" type="password" name="jira-token" aria-label={label}
      placeholder={again ? "Paste the API token again" : "Paste an API token"}
      autoComplete="off" spellCheck={false} required disabled={busy} aria-invalid={invalid} defaultValue="" />
    <small className="lens-jira-hint">{TOKEN_HINT}</small>
  </label>;
}

function ReplaceToken({ door, connection, done, cancel }: {
  door: JiraBoardDoor | undefined; connection: JiraConnectionView; done(): void; cancel(): void;
}) {
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const token = useRef<HTMLInputElement>(null);
  useEffect(() => { token.current?.focus(); }, []);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const input = token.current;
    setBusy(true);
    setFailure(null);
    let answer;
    try {
      answer = await connectJira(door, { connectionId: connection.connectionId, token: input?.value ?? "" });
    } finally {
      if (input) input.value = "";
      setBusy(false);
    }
    if (answer.ok) done();
    else setFailure(shortJiraReason(answer.error).text);
  }
  if (useSettingsLook()) return <form onSubmit={event => void submit(event)} aria-busy={busy || undefined}>
    <RowGroup say={connection.tokenRejected ? "Jira no longer takes the saved token." : undefined}>
      <SettingLine label="Signed in as">{connection.email}</SettingLine>
      <TokenField inputRef={token} busy={busy} invalid={failure ? true : undefined} again={Boolean(failure)} label="New API token" />
    </RowGroup>
    {failure && <p role="alert" data-tone="bad">{failure}</p>}
    <div className="lens-row-actions" data-end=""><RowButton kind="quiet" disabled={busy} onClick={cancel}>Cancel</RowButton>
      <RowButton type="submit" kind="key" disabled={busy}>Connect</RowButton></div>
  </form>;
  return <section className="lens-jira">
    <h2>Replace API token</h2>
    <p className="lens-jira-lead">{connection.email} · {siteHost(connection.siteUrl)}</p>
    {connection.tokenRejected && <Alert tone="warn">Jira rejected the saved token. Paste a new one to reconnect.</Alert>}
    <form onSubmit={event => void submit(event)} aria-busy={busy || undefined}>
      <TokenField inputRef={token} busy={busy} invalid={failure ? true : undefined} again={Boolean(failure)} label="New API token" />
      {failure && <Alert tone="bad">{failure}</Alert>}
      <div className="lens-jira-actions">
        <button type="submit" className="lens-jira-btn" data-variant="primary" disabled={busy}>
          {busy ? <><Spin />Checking…</> : "Replace token"}
        </button>
        <button type="button" className="lens-jira-btn" data-variant="quiet" disabled={busy} onClick={cancel}>Cancel</button>
      </div>
    </form>
  </section>;
}

function LabelRow({ door, connection, reload }: { door: JiraBoardDoor | undefined; connection: JiraConnectionView; reload(): Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(connection.label);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const look = useSettingsLook();
  if (look) return <>
    <SettingLine label="Name" stacked><TextField aria-label="Connection name" value={draft} disabled={busy} onChange={event => setDraft(event.target.value)} /></SettingLine>
    <SaveLine changed={draft.trim() !== connection.label} saving={busy} error={failure}
      onUndo={() => { setDraft(connection.label); setFailure(null); }} onSave={() => void save()} />
  </>;
  if (!editing) {
    return <>{connection.label || siteHost(connection.siteUrl)}{" "}
      <button type="button" className="lens-jira-btn" data-variant="quiet" data-size="sm"
        onClick={() => { setDraft(connection.label); setFailure(null); setEditing(true); }}>Rename</button></>;
  }
  async function save(event?: FormEvent) {
    event?.preventDefault();
    if (busy) return;
    setBusy(true);
    // Label-only edit: no token is sent; the saved one stays.
    const answer = await connectJira(door, { connectionId: connection.connectionId, label: draft.trim() });
    setBusy(false);
    if (!answer.ok) { setFailure(shortJiraReason(answer.error).text); return; }
    setEditing(false);
    void reload();
  }
  return <form className="lens-jira-inline" onSubmit={event => void save(event)}>
    <input className="lens-jira-input" aria-label="Connection name" value={draft} disabled={busy}
      onChange={event => setDraft(event.target.value)} autoFocus />
    <button type="submit" className="lens-jira-btn" data-size="sm" disabled={busy}>Save</button>
    <button type="button" className="lens-jira-btn" data-variant="quiet" data-size="sm" disabled={busy}
      onClick={() => setEditing(false)}>Cancel</button>
    {failure && <Alert tone="bad">{failure}</Alert>}
  </form>;
}

function ConnectionDetail({ door, connection, links, now, openRouting, reload, replace, gone }: {
  door: JiraBoardDoor | undefined; connection: JiraConnectionView; links: JiraLinkView[]; now: number;
  openRouting(projectId: string): void; reload(): Promise<void>; replace(): void; gone(): void;
}) {
  const look = useSettingsLook();
  const [syncing, setSyncing] = useState(false);
  const [sync, setSync] = useState<JiraSyncView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ text: string } | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectError, setDisconnectError] = useState<string | null>(null);
  const site = siteHost(connection.siteUrl);
  const users = usedBy(connection.connectionId, links);
  const rejected = connection.tokenRejected;
  async function syncNow() {
    if (!door?.jiraSyncNow) return;
    setSyncing(true);
    setError(null);
    try {
      // A sync with per-ticket errors answers ok: false and still reports its counts.
      const result = pickSync(await door.jiraSyncNow({ connectionId: connection.connectionId }));
      setSync(result);
      if (!result.ok && result.errorCount === 0) setError(shortJiraReason(result.error).text);
    } catch (thrown) {
      setSync(null);
      setError(shortJiraReason(thrown instanceof Error ? thrown.message : "Jira sync failed.").text);
    } finally {
      setSyncing(false);
    }
    void reload();
  }
  async function askDisconnect() {
    setDisconnectError(null);
    const impact = await jiraCall(
      door?.jiraDisconnectImpact && (() => door.jiraDisconnectImpact!({ connectionId: connection.connectionId })),
      raw => ({
        projectIds: Array.isArray(raw.projectIds) ? raw.projectIds.filter((p): p is string => typeof p === "string") : [],
        linkedTicketCount: typeof raw.linkedTicketCount === "number" ? raw.linkedTicketCount : null,
      }),
      "Could not read what disconnecting changes.");
    const ids = impact.ok ? impact.value.projectIds : users.map(link => link.projectId);
    const names = ids.map(id => links.find(link => link.projectId === id)?.projectName ?? (id || "Default board"));
    setConfirm({ text: disconnectImpactText({
      email: connection.email, site, projectNames: names, linkedTicketCount: impact.ok ? impact.value.linkedTicketCount : null,
    }) });
  }
  async function disconnect() {
    setDisconnecting(true);
    const answer = await jiraCall(door?.jiraDisconnect && (() => door.jiraDisconnect!({ connectionId: connection.connectionId })),
      () => true, "Could not disconnect Jira.");
    setDisconnecting(false);
    if (!answer.ok) { setDisconnectError("Could not disconnect Jira. Try again."); return; }
    setConfirm(null);
    gone();
  }
  const confirmDisconnect = <ConfirmDialog open={confirm !== null} destructive title="Disconnect Jira?" description={confirm?.text}
    confirmLabel="Disconnect" busy={disconnecting} error={disconnectError}
    onCancel={() => setConfirm(null)} onConfirm={() => void disconnect()} />;
  if (look) return <>
    {(rejected || connection.lastError) && <div className="lens-row-save"><p role="status"><StateWord tone="warn">{rejected
      ? "Jira no longer takes the saved token." : "Jira did not answer the last check. Lens keeps trying."}</StateWord></p>
      {rejected && <RowButton kind="key" onClick={replace}>New token</RowButton>}</div>}
    <RowGroup>
      <SettingLine label="Connection" hint={`Last checked ${syncedAgo(connection.lastSyncAt, now)}.`}><Badge connection={connection} /></SettingLine>
      <SettingLine label="Site">{site}</SettingLine>
      <SettingLine label="Signed in as">{connection.accountName && connection.accountName !== connection.email
        ? `${connection.accountName}, ${connection.email}` : connection.email}</SettingLine>
      <LabelRow key={connection.label} door={door} connection={connection} reload={reload} />
      <SettingLine label="API token">{rejected ? "Not accepted" : connection.tokenSet ? "Saved" : "None"}
        {!rejected && <RowButton aria-label="Replace the API token" onClick={replace}>Replace</RowButton>}</SettingLine>
    </RowGroup>
    <RowGroup title="Used by">
      {users.map(link => <SettingLine key={link.projectId} label={link.projectName} onOpen={() => openRouting(link.projectId)} />)}
      {!users.length && <p className="lens-rows-none">No project uses this connection yet.</p>}
    </RowGroup>
    {error && <p role="alert" data-tone="bad">{error}</p>}
    <div className="lens-row-actions">
      {!rejected && <RowButton disabled={syncing || !users.length} onClick={() => void syncNow()}><RefreshCw aria-hidden="true" />Sync now</RowButton>}
      <RowButton kind="quiet" disabled={disconnecting} onClick={() => void askDisconnect()}>Disconnect</RowButton>
      {sync && !syncing && <StateWord tone={sync.errorCount > 0 || !sync.ok ? "warn" : "good"}>{syncResultText(sync)}</StateWord>}
    </div>
    {confirmDisconnect}
  </>;
  const syncTone = sync && (sync.errorCount > 0 || !sync.ok) ? "warn" : undefined;
  return <section className="lens-jira-detail">
    <div className="lens-jira-top"><h2>Connection</h2><Badge connection={connection} /></div>
    <dl className="lens-jira-pairs">
      <div><dt>Site</dt><dd>{site}</dd></div>
      <div><dt>Connected as</dt><dd>{connection.accountName && connection.accountName !== connection.email
        ? `${connection.accountName} · ${connection.email}` : connection.email}</dd></div>
      <div><dt>Name</dt><dd><LabelRow key={connection.label} door={door} connection={connection} reload={reload} /></dd></div>
      <div><dt>Used by</dt><dd><UsedBy links={users} openRouting={openRouting} /></dd></div>
      <div><dt>Last successful check</dt><dd>{syncedAgo(connection.lastSyncAt, now)}</dd></div>
      <div><dt>API token</dt><dd>{rejected ? "Key no longer valid" : <span className="lens-jira-token">
        {connection.tokenSet && <Check aria-hidden="true" />}{connection.tokenSet ? "Token saved" : "No token saved"}
        <button type="button" className="lens-jira-btn" data-variant="quiet" data-size="sm"
          aria-label="Replace the API token" onClick={replace}>Replace</button>
      </span>}</dd></div>
    </dl>
    {rejected && <Alert tone="warn">Jira rejected the saved token. Replace it to reconnect.</Alert>}
    {!rejected && connection.lastError && <Alert tone="warn">Jira did not answer the last check. Lens keeps trying.</Alert>}
    {error && <Alert tone="bad">{error}</Alert>}
    <div className="lens-jira-actions lens-jira-foot">
      <button type="button" className="lens-jira-btn" data-variant="danger-text" disabled={disconnecting}
        onClick={() => void askDisconnect()}>Disconnect</button>
      {sync && !syncing && <span className="lens-jira-result" role="status" data-tone={syncTone}>{syncResultText(sync)}</span>}
      {rejected
        ? <button type="button" className="lens-jira-btn" data-variant="primary" onClick={replace}>Replace token</button>
        : <button type="button" className="lens-jira-btn" data-variant="primary" disabled={syncing || !users.length}
          title={users.length ? undefined : "No project uses this connection yet."} onClick={() => void syncNow()}>
          {syncing ? <><Spin />Syncing…</> : <><RefreshCw aria-hidden="true" />Sync now</>}
        </button>}
    </div>
    {confirmDisconnect}
  </section>;
}
