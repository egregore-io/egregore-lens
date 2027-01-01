import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { Button, Select } from "@/ui/design/primitives";
import { OneOf, OnOff, RowGroup, SettingLine, useSettingsLook } from "@/ui/design/patterns/settingRows";
import {
  boardIntentCurrent, captureBoardIntent, currentActionItemsDoor, dispatchBoardGesture,
  type ExtensionSurfaceRenderProps,
} from "@/ui/extensions/host";
import type { ProjectSyncConfig } from "@/runtime/types/projects";
import { JiraConnections } from "../jira/JiraConnections";
import { JiraRouting } from "../jira/JiraRouting";
import { BOARD_ROWS, BOARD_SECTIONS } from "./actionBoardSettingsIds";
import {
  GROUPING_CHOICES, VIEW_CHOICES, useTicketViewPrefs, writeTicketViewPrefs,
  type DefaultGrouping, type DefaultView, type TicketViewPrefs,
} from "./ticketViewPrefs";
import "./actionBoardSettings.css";

/**
 * Settings > Action Board, a plugin page with three host-drawn
 * sections: Ticket views (this device), Jira (board-level connections) and
 * Sync (the Board's sync, moved here from the old project settings).
 */
export function ActionBoardSettingsSurface({ contract }: ExtensionSurfaceRenderProps) {
  const section = contract.params?.sectionId;
  return <ActionBoardSettings section={typeof section === "string" ? section : undefined} />;
}

export function ActionBoardSettings({ section }: { section?: string }) {
  return <div className="lens-board-settings">
    {section === BOARD_SECTIONS.jira ? <JiraConnections />
      : section === BOARD_SECTIONS.sync ? <BoardSync />
        : <TicketViews />}
  </div>;
}

/** The project-scoped "Jira routing" page: the host's Project picker chooses the project. */
export function JiraRoutingSurface({ contract }: ExtensionSurfaceRenderProps) {
  const projectId = contract.params?.projectId;
  return <div className="lens-board-settings">
    {typeof projectId === "string" && projectId
      ? <JiraRouting key={projectId} projectId={projectId} />
      : <p className="lens-jira-empty">Choose a project to route its tickets to Jira.</p>}
  </div>;
}

function Row({ label, hint, rowId, children }: { label: string; hint?: string; rowId: string; children: ReactNode }) {
  if (useSettingsLook()) return <SettingLine label={label} hint={hint} rowId={rowId} stacked>{children}</SettingLine>;
  return <div className="lens-settings-row" data-settings-row={rowId}>
    <div className="lens-settings-row-label">
      <div className="lens-settings-row-label-text">{label}</div>
      {hint && <div className="lens-settings-row-hint">{hint}</div>}
    </div>
    {children}
  </div>;
}

function Group({ title, children, note, after }: { title: string; children: ReactNode; note?: ReactNode; after?: string }) {
  if (useSettingsLook()) return <RowGroup after={after}>{children}</RowGroup>;
  return <section className="lens-settings-group">
    <div className="lens-settings-group-head u-row u-gap-2">
      <div className="u-flex-1 u-min-w-0"><h2 className="lens-settings-group-title">{title}</h2></div>
    </div>
    <div className="lens-settings-section"><div className="lens-settings-divide">{children}</div></div>
    {note}
  </section>;
}

function Choice<T extends string>({ label, rowId, value, options, disabled, onChange }: {
  label: string; rowId: string; value: T; options: ReadonlyArray<{ id: T; label: string }>; disabled?: boolean; onChange(value: T): void;
}) {
  const look = useSettingsLook();
  if (look) {
    const words = look.rows[rowId];
    return <OneOf label={words?.label ?? label} value={value} disabled={disabled} onChange={onChange}
      options={options.map(option => ({ value: option.id, label: words?.options?.[option.id] ?? option.label }))} />;
  }
  const offered = options.some(option => option.id === value);
  return <label className="lens-settings-select-wrapper">
    <Select aria-label={label} className="lens-settings-select" value={value} disabled={disabled}
      onChange={event => onChange(event.target.value as T)}>
      {!offered && value ? <option value={value} hidden disabled /> : null}
      {options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
    </Select>
    <ChevronDown className="lens-settings-select-caret" aria-hidden="true" />
  </label>;
}

function TicketViews() {
  const prefs = useTicketViewPrefs();
  const [failed, setFailed] = useState(false);
  function save(patch: Partial<TicketViewPrefs>) {
    try {
      writeTicketViewPrefs(patch);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }
  const look = useSettingsLook();
  return <Group title="Task views" after="Saved on this device. A board you set up yourself stays as it is." note={<p className="lens-board-settings-note">
    Saved on this device. A board you have already set up keeps its own view and grouping.
  </p>}>
    <Row label="Default view" hint="The view a board opens on. Project boards have no Calendar view." rowId={BOARD_ROWS.defaultView}>
      <Choice<DefaultView> label="Default view" rowId={BOARD_ROWS.defaultView} value={prefs.defaultView} options={VIEW_CHOICES}
        onChange={defaultView => save({ defaultView })} />
    </Row>
    <Row label="Group by" hint="How the List view groups tasks. Boards without a project group by Status only." rowId={BOARD_ROWS.groupBy}>
      <Choice<DefaultGrouping> label="Group by" rowId={BOARD_ROWS.groupBy} value={prefs.groupBy} options={GROUPING_CHOICES}
        onChange={groupBy => save({ groupBy })} />
    </Row>
    <Row label="Show archived tasks" hint="Adds the Archived view to the board toolbar." rowId={BOARD_ROWS.showArchived}>
      {look ? <OnOff label="Show archived tasks" value={prefs.showArchived} onChange={showArchived => save({ showArchived })} />
        : <Button type="button" variant="ghost" role="switch" aria-checked={prefs.showArchived} aria-label="Show archived tasks"
        className="lens-settings-toggle" onClick={() => save({ showArchived: !prefs.showArchived })}>
        <span className="lens-settings-toggle-thumb" />
      </Button>}
    </Row>
    {failed && <p role="alert" className="lens-board-settings-error">Could not save this on this device.</p>}
  </Group>;
}

const BOARD_PLUGIN = "lens.action-board";
const SYNC_MODES: ReadonlyArray<{ id: ProjectSyncConfig["mode"]; label: string }> = [
  { id: "local_only", label: "Local only" },
  ...(egregoreChatEnabled ? [{ id: "egregore_sync" as const, label: "Hosted" }] : []),
  { id: "self_hosted", label: "Self-hosted" },
];

/** The Board's sync (was "Sync · Board" in each project's settings). Global for now (default b). */
function BoardSync() {
  const door = currentActionItemsDoor();
  const [data, setData] = useState<ProjectSyncConfig | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitted = useRef(false);
  useEffect(() => {
    if (!door?.getSyncConfig) { setError("Sync settings unavailable."); return; }
    let live = true;
    setError("");
    void Promise.resolve(door.getSyncConfig(BOARD_PLUGIN)).then(result => {
      if (!live) return;
      if (result?.ok) setData(result);
      else setError((result as { message?: string } | undefined)?.message || "Sync settings unavailable.");
    }, () => { if (live) setError("Could not load sync settings."); });
    return () => { live = false; };
  }, [door]);
  async function write(mode: ProjectSyncConfig["mode"]) {
    if (!door?.setSyncConfig || !data || submitted.current) return;
    const intent = captureBoardIntent("", BOARD_PLUGIN);
    if (!boardIntentCurrent(intent)) return;
    submitted.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await dispatchBoardGesture(intent, async () => {
        const answer = await door.setSyncConfig!(BOARD_PLUGIN, mode);
        if (!answer?.ok) throw new Error("refused");
        return answer;
      }, { writable: () => currentActionItemsDoor() === door ? null : "Board changed." });
      if (boardIntentCurrent(intent)) setData(result);
    } catch {
      if (boardIntentCurrent(intent)) setError("Could not save changes. Check your permissions and retry.");
    } finally {
      submitted.current = false;
      setBusy(false);
    }
  }
  const look = useSettingsLook();
  const replica = data?.mode === "local_only" ? (look ? "On this computer" : "Local copy") : data?.replicaStatus || (look ? "Not connected yet" : "No replica connected");
  return <Group title="Board sync" after="Going back to this computer only keeps everything. Projects has its own setting." note={<p className="lens-board-settings-note">
    Board sync is global for now: one setting for every project. Switching to local only keeps your data. Projects sync is managed separately.
  </p>}>
    <Row label="Sync mode" hint="Applies to Action Board across all projects." rowId={BOARD_ROWS.boardSync}>
      {data ? <Choice label="Board sync mode" rowId={BOARD_ROWS.boardSync} value={data.mode} options={SYNC_MODES} disabled={busy} onChange={mode => void write(mode)} />
        : <span className="lens-settings-row-hint">{error ? "Unavailable" : look ? null : "Loading…"}</span>}
    </Row>
    {data && <>
      <Row label="Replica" rowId="board-sync-replica"><span className="lens-board-settings-value">{replica}</span></Row>
      <Row label="Last sync" rowId="board-sync-last"><span className="lens-board-settings-value">
        {data.lastSyncMs ? new Date(data.lastSyncMs).toLocaleString() : look ? "Never" : "Never synced"}</span></Row>
      <Row label="Conflicts" rowId="board-sync-conflicts"><span className="lens-board-settings-value"
        data-warning={data.conflictsCount ? true : undefined}>{look && !data.conflictsCount ? "None" : data.conflictsCount}</span></Row>
    </>}
    {error && <p role="alert" className="lens-board-settings-error">{error}</p>}
  </Group>;
}
