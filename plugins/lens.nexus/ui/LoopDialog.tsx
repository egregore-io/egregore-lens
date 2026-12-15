import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { AlarmClock, Inbox, Repeat2, UserRound, X } from "lucide-react";
import { humanMadeBy, humanScheduler, humanTarget, loopSchedule, type LoopDraft, type LoopKind, type LoopRow, type LoopScheduler, type LoopsBackend } from "./loopsApi";

export function LoopDialog({ title, close, busy, children, footer, submit }: {
  title: string; close(): void; busy: boolean; children: ReactNode; footer: ReactNode; submit(event: FormEvent): void;
}) {
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="nxl-overlay" />
      <Dialog.Content className="nxl-dialog" aria-describedby={undefined}>
        <form onSubmit={submit}>
          <header><Dialog.Title><Repeat2 size={17} />{title}</Dialog.Title>
            <Dialog.Close className="nxl-icon" aria-label="Close dialog" disabled={busy}><X size={16} /></Dialog.Close>
          </header>
          {children}
          <footer>{footer}</footer>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

const schedules = [
  ["Every 15 minutes", "Every 15 minutes"],
  ["Every 30 minutes", "Every 30 minutes"],
  ["hourly", "Every hour"],
  ["Every hour at :30", "Every hour at :30"],
  ["Every 6 hours", "Every 6 hours"],
  ["daily", "Every day at midnight"],
  ["Daily at 3:00 AM", "Daily at 3:00 AM"],
  ["Daily at 9:00 AM", "Daily at 9:00 AM"],
  ["weekly", "Every Monday at midnight"],
  ["monthly", "Every month"],
  ["custom", "Custom schedule"],
] as const;

const CANONICAL_TO_PRESET: Record<string, string> = {
  "Every hour": "hourly",
  "Every day": "daily",
  "Every week": "weekly",
  "Every month": "monthly",
};

function initialScheduleValue(schedule: string | null | undefined): string | null {
  if (schedule === null) return null;
  if (schedule === undefined) return "hourly";
  return CANONICAL_TO_PRESET[schedule] ?? schedule;
}

export function LoopEditor({ row, backend, projectId, projectName, targets, targetLabels, scheduler, canSubmit, close, saved }: {
  row?: LoopRow; backend: LoopsBackend; projectId?: string; projectName?: string; targets: readonly string[]; targetLabels?: ReadonlyMap<string, string>; scheduler?: LoopScheduler;
  canSubmit?: () => boolean; close(): void; saved(): void;
}) {
  const initialSchedule = row ? initialScheduleValue(row.schedule) : "hourly";
  const [draft, setDraft] = useState<LoopDraft>(() => ({
    name: row?.name ?? "", kind: row?.kind ?? "reminder", target: row?.target ?? null,
    delivery: row?.delivery ?? "quiet", schedule: initialSchedule, command: row?.command ?? "",
    project: row ? row.project : projectId ?? null,
  }));
  const [custom, setCustom] = useState(!!initialSchedule && !schedules.some(([id]) => id === initialSchedule));
  const [allowPrivileged, setAllowPrivileged] = useState(() => (row?.allowed_actors ?? []).includes("privileged"));
  const [extraActors, setExtraActors] = useState(() => (row?.allowed_actors ?? []).filter(a => a !== "privileged").join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const suggestionsId = useId();
  const patch = (values: Partial<LoopDraft>) => setDraft(old => ({ ...old, ...values }));
  const changeKind = (kind: LoopKind) => {
    patch({ kind, schedule: kind === "watcher" ? null : draft.schedule ?? "hourly",
      // Reminders are message text. Scripts and watchers are executable commands.
      command: (kind === "reminder") !== (draft.kind === "reminder") ? "" : draft.command });
  };
  // Map display label back to canonical target token when submitting if user picked a human label.
  const displayToCanonical = new Map<string, string>();
  const suggestionLabels: string[] = [];
  const seenLabels = new Set<string>();
  for (const t of targets) {
    if (/^agent:(?:a_s_|agt_)[a-z0-9]+$/i.test(t)) continue;
    const label = humanTarget(t, targetLabels).label;
    if (!seenLabels.has(label)) {
      seenLabels.add(label);
      suggestionLabels.push(label);
    }
    displayToCanonical.set(label, t);
  }
  const targetDisplay = draft.target ? humanTarget(draft.target, targetLabels).label : "";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (canSubmit && !canSubmit()) {
      close();
      return;
    }
    setBusy(true);
    setError("");
    const rawTarget = draft.target?.trim() || null;
    const resolvedTarget = rawTarget ? (displayToCanonical.get(rawTarget) ?? rawTarget) : null;
    const parsedActors = extraActors.split(",").map(s => s.trim()).filter(Boolean);
    const allowedActors = [...(allowPrivileged ? ["privileged"] : []), ...parsedActors];
    const includeAccess = allowedActors.length > 0 || (row?.allowed_actors?.length ?? 0) > 0;
    const preserved: Partial<LoopDraft> = {};
    if (row?.working_dir) preserved.working_dir = row.working_dir;
    if (row?.adopted_from) preserved.adopted_from = row.adopted_from;
    if (row?.owner_kind && resolvedTarget === row.target) preserved.owner_kind = row.owner_kind;
    if (row?.owner_id && resolvedTarget === row.target) preserved.owner_id = row.owner_id;
    try {
      await backend.invoke("loops_save", {
        draft: {
          ...draft,
          ...preserved,
          name: draft.name.trim(),
          target: resolvedTarget,
          schedule: draft.schedule?.trim() ?? null,
          ...(includeAccess ? { allowed_actors: allowedActors } : {}),
        },
        ...(row ? { loopId: row.id } : {}),
      });
      saved();
    } catch {
      setError("Could not save this job. Check its schedule, target and command.");
      setBusy(false);
    }
  };
  const isMessage = draft.kind === "reminder";
  const nameLabel = isMessage ? "Message" : "Command";
  const previewProject = draft.project
    ? (projectName || (/^[0-9a-f]{32}$/i.test(draft.project) ? "This project" : draft.project))
    : null;
  return <LoopDialog title={row ? "Edit job" : "New job"} close={close} busy={busy} submit={submit}
    footer={<><span className="nxl-created"><UserRound size={14} />{row ? `Made by ${humanMadeBy(row.made_by)}` : "Made by you"}</span>
      <button type="button" className="nxl-btn" disabled={busy} onClick={close}>Cancel</button>
      <button className="nxl-btn nxl-primary" disabled={busy}>{busy ? "Saving…" : row ? "Save changes" : "Create job"}</button></>}>
    <div className="nxl-editor">
      <div className="nxl-fields">
        <div className="nxl-field-pair">
          <label>Name<input required autoFocus maxLength={256} value={draft.name} onChange={e => patch({ name: e.target.value })} /></label>
          <label>Kind<select value={draft.kind} onChange={e => changeKind(e.target.value as LoopKind)}>
            <option value="reminder">Reminder</option><option value="script">Script</option><option value="watcher">Watcher</option>
          </select></label>
        </div>
        <label>{nameLabel}<textarea required rows={3} value={draft.command} spellCheck={isMessage}
          placeholder={isMessage ? "What should the reminder say?" : "Path to a local script or a shell command"}
          onChange={e => patch({ command: e.target.value })} /></label>
        {!isMessage && <small>{draft.kind === "watcher" ? "Each output line sends a change event." : "The script reports its exit status."}</small>}
        <label>Target agent<input list={suggestionsId} value={targetDisplay} required={draft.delivery === "wake"}
          placeholder={draft.delivery === "wake" ? "Agent name" : "Optional agent"} onChange={e => patch({ target: e.target.value })} />
          <datalist id={suggestionsId}>{suggestionLabels.map(t => <option key={t} value={t} />)}</datalist>
        </label>
        <label>When<select disabled={draft.kind === "watcher"} value={draft.schedule === null ? "always" : custom ? "custom" : draft.schedule}
          onChange={e => { const value = e.target.value; setCustom(value === "custom"); patch({ schedule: value === "always" ? null : value === "custom" ? "" : value }); }}>
          {draft.kind === "watcher" && <option value="always">Always on</option>}
          {schedules.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        {draft.schedule !== null && custom && <label>Schedule<input required value={draft.schedule}
          title="Use plain language such as Every 15 minutes, Every hour at :30, Every 6 hours, Daily at 3:00 AM, or Mondays at 9:00 AM."
          placeholder="Daily at 3:00 AM" onChange={e => patch({ schedule: e.target.value })} /></label>}
        {draft.schedule !== null && custom && <small>Plain schedules: Every 15 minutes, Every hour at :30, Every 6 hours, Daily at 3:00 AM, or Mondays at 9:00 AM.</small>}
        <fieldset><legend>Deliver</legend><div className="nxl-delivery-options">
          {(["wake", "quiet"] as const).map(mode => <label key={mode} data-checked={draft.delivery === mode}>
            <input type="radio" name={suggestionsId} value={mode} checked={draft.delivery === mode} onChange={() => patch({ delivery: mode })} />
            {mode === "wake" ? <AlarmClock size={16} /> : <Inbox size={16} />}
            <span><b>{mode === "wake" ? "Wake" : "Quiet"}</b><small>{mode === "wake" ? "Notify the target agent." : "Publish to the source topic."}</small></span>
          </label>)}
        </div></fieldset>
        <fieldset><legend>Who can pause or edit</legend>
          <label className="nxl-access-check">
            <input type="checkbox" checked={allowPrivileged} onChange={e => setAllowPrivileged(e.target.checked)} />
            <span>Also allow privileged agents</span>
          </label>
          <label>Additional agents with access<input value={extraActors} placeholder="Optional comma-separated agent names"
            onChange={e => setExtraActors(e.target.value)} /></label>
          <small>The job owner and you always have access.</small>
        </fieldset>
        {error && <p role="alert" className="nxl-error">{error}</p>}
      </div>
      <aside className="nxl-preview"><h3>Preview</h3>
        <div><strong>{draft.name.trim() || "Untitled job"}</strong>
          {isMessage && draft.command && <p>{draft.command}</p>}
          <dl>{scheduler && <><dt>Runs in</dt><dd>{humanScheduler("managed", scheduler)}</dd></>}<dt>When</dt><dd>{loopSchedule(draft.schedule) || "Custom calendar"}</dd>
            {targetDisplay && <><dt>Target</dt><dd>{targetDisplay}</dd></>}
            {previewProject && <><dt>Project</dt><dd>{previewProject}</dd></>}</dl>
        </div>
      </aside>
    </div>
  </LoopDialog>;
}
