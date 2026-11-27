import { useId, useState, type FormEvent, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { AlarmClock, Inbox, Repeat2, UserRound, X } from "lucide-react";
import { loopSchedule, type LoopDraft, type LoopKind, type LoopRow, type LoopScheduler, type LoopsBackend } from "./loopsApi";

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
  ["hourly", "Every hour"], ["daily", "Every day at midnight"], ["weekly", "Every Monday at midnight"],
  ["monthly", "Every month"], ["custom", "Custom calendar"],
] as const;

export function LoopEditor({ row, backend, projectId, targets, scheduler, canSubmit, close, saved }: {
  row?: LoopRow; backend: LoopsBackend; projectId?: string; targets: readonly string[]; scheduler?: LoopScheduler;
  canSubmit?: () => boolean; close(): void; saved(): void;
}) {
  const [draft, setDraft] = useState<LoopDraft>(() => ({
    name: row?.name ?? "", kind: row?.kind ?? "reminder", target: row?.target ?? null,
    delivery: row?.delivery ?? "quiet", schedule: row ? row.schedule : "hourly", command: row?.command ?? "",
    project: row ? row.project : projectId ?? null,
  }));
  const [custom, setCustom] = useState(!!row?.schedule && !schedules.some(([id]) => id === row.schedule));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const suggestionsId = useId();
  const patch = (values: Partial<LoopDraft>) => setDraft(old => ({ ...old, ...values }));
  const changeKind = (kind: LoopKind) => {
    patch({ kind, schedule: kind === "watcher" ? null : draft.schedule ?? "hourly",
      // Reminders are message text. Scripts and watchers are executable commands.
      command: (kind === "reminder") !== (draft.kind === "reminder") ? "" : draft.command });
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (canSubmit && !canSubmit()) {
      close();
      return;
    }
    setBusy(true);
    setError("");
    try {
      await backend.invoke("loops_save", {
        draft: { ...draft, name: draft.name.trim(), target: draft.target?.trim() || null, schedule: draft.schedule?.trim() ?? null },
        ...(row ? { loopId: row.id } : {}),
      });
      saved();
    } catch {
      setError("Could not save this loop. Check its schedule, target and command.");
      setBusy(false);
    }
  };
  const isMessage = draft.kind === "reminder";
  const nameLabel = isMessage ? "Message" : "Command";
  return <LoopDialog title={row ? "Edit loop" : "New loop"} close={close} busy={busy} submit={submit}
    footer={<><span className="nxl-created"><UserRound size={14} />{row ? `Made by ${row.made_by}` : "Made by you"}</span>
      <button type="button" className="nxl-btn" disabled={busy} onClick={close}>Cancel</button>
      <button className="nxl-btn nxl-primary" disabled={busy}>{busy ? "Saving…" : row ? "Save changes" : "Create loop"}</button></>}>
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
        <label>Target agent<input list={suggestionsId} value={draft.target ?? ""} required={draft.delivery === "wake"}
          placeholder={draft.delivery === "wake" ? "Agent name" : "Optional agent"} onChange={e => patch({ target: e.target.value })} />
          <datalist id={suggestionsId}>{targets.map(t => <option key={t} value={t} />)}</datalist>
        </label>
        <label>When<select disabled={draft.kind === "watcher"} value={draft.schedule === null ? "always" : custom ? "custom" : draft.schedule}
          onChange={e => { const value = e.target.value; setCustom(value === "custom"); patch({ schedule: value === "always" ? null : value === "custom" ? "" : value }); }}>
          {draft.kind === "watcher" && <option value="always">Always on</option>}
          {schedules.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select></label>
        {draft.schedule !== null && custom && <label>Calendar expression<input required value={draft.schedule}
          title={scheduler === "in-process" ? "Use a local time, a weekday and time, or *:0/N:00 for a minute interval." : "systemd calendar expression"}
          placeholder="Mon *-*-* 09:00:00" onChange={e => patch({ schedule: e.target.value })} /></label>}
        {draft.schedule !== null && custom && scheduler === "in-process" && <small>Use a local time (09:00), a weekday and time (Mon 09:00), or *:0/N:00 for an interval of 1–60 minutes.</small>}
        <fieldset><legend>Deliver</legend><div className="nxl-delivery-options">
          {(["wake", "quiet"] as const).map(mode => <label key={mode} data-checked={draft.delivery === mode}>
            <input type="radio" name={suggestionsId} value={mode} checked={draft.delivery === mode} onChange={() => patch({ delivery: mode })} />
            {mode === "wake" ? <AlarmClock size={16} /> : <Inbox size={16} />}
            <span><b>{mode === "wake" ? "Wake" : "Quiet"}</b><small>{mode === "wake" ? "Notify the target agent." : "Publish to the source topic."}</small></span>
          </label>)}
        </div></fieldset>
        {error && <p role="alert" className="nxl-error">{error}</p>}
      </div>
      <aside className="nxl-preview"><h3>Preview</h3>
        <div><strong>{draft.name.trim() || "Untitled loop"}</strong>
          {isMessage && draft.command && <p>{draft.command}</p>}
          <dl>{scheduler && <><dt>Runs in</dt><dd>{scheduler === "in-process" ? "Runs while Nexus is running" : "User systemd"}</dd></>}<dt>When</dt><dd>{loopSchedule(draft.schedule) || "Custom calendar"}</dd>
            {draft.target && <><dt>Target</dt><dd>{draft.target}</dd></>}
            {draft.project && <><dt>Project</dt><dd>{draft.project}</dd></>}</dl>
        </div>
      </aside>
    </div>
  </LoopDialog>;
}
