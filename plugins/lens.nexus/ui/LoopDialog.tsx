import { useState, type FormEvent, type ReactNode } from "react";
import { LoopSchedule } from "./LoopSchedule";
import { Dialog } from "radix-ui";
import { Check, Repeat2, X } from "lucide-react";
import { FormField } from "@/ui/design/patterns/forms";
import { Button, Input, Select, Textarea } from "@/ui/design/primitives/controls";
import { DetailPage, KeyValueRow, PageHeader, Panel } from "./components/kit";
import { RelatedLinks } from "./JobParts";
import { humanKind, humanTarget, jobErrorText, loopSchedule, type LoopDraft, type LoopKind, type LoopRow, type LoopScheduler, type LoopsBackend } from "./loopsApi";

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

export function LoopEditor({ row, backend, projectId, projectName, targets, targetLabels, canSubmit, close, saved, startOnSchedule = false }: {
  row?: LoopRow; backend: LoopsBackend; projectId?: string; projectName?: string; targets: readonly string[]; targetLabels?: ReadonlyMap<string, string>; scheduler?: LoopScheduler;
  canSubmit?: () => boolean; close(): void; saved(): void; startOnSchedule?: boolean;
}) {
  const initialSchedule = row ? initialScheduleValue(row.schedule) : "hourly";
  const [draft, setDraft] = useState<LoopDraft>(() => ({
    name: row?.name ?? "", kind: row?.kind ?? "reminder", target: row?.target ?? null,
    delivery: row?.delivery ?? "quiet", schedule: initialSchedule, command: row?.command ?? "",
    project: row ? row.project : projectId ?? null,
  }));
  // Rows list the stored zone and days by field name (time_zone) or alias.
  const stored = row as (LoopRow & { time_zone?: string | null }) | undefined;
  const storedZone = stored?.timeZone ?? stored?.time_zone ?? null;
  const [custom, setCustom] = useState(!!initialSchedule && !schedules.some(([id]) => id === initialSchedule));
  const [picking, setPicking] = useState(startOnSchedule && draft.kind !== "watcher");
  const [allowPrivileged, setAllowPrivileged] = useState(() => (row?.allowed_actors ?? []).includes("privileged"));
  const [extraActors, setExtraActors] = useState(() => (row?.allowed_actors ?? []).filter(a => a !== "privileged").join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const patch = (values: Partial<LoopDraft>) => setDraft(old => ({ ...old, ...values }));
  const changeKind = (kind: LoopKind) => {
    if (kind === "watcher") setCustom(false);
    patch({ kind, schedule: kind === "watcher" ? null : draft.schedule ?? "hourly",
      // Reminders are message text. Scripts and watchers are executable commands.
      command: (kind === "reminder") !== (draft.kind === "reminder") ? "" : draft.command });
  };
  // Target choices are canonical tokens; agent ids without a label stay out of the list.
  const options = new Map<string, string>();
  for (const t of targets) {
    if (/^agent:(?:a_s_|agt_)[a-z0-9]+$/i.test(t) && !targetLabels?.has(t)) continue;
    const label = humanTarget(t, targetLabels).label;
    if (![...options.values()].includes(label)) options.set(t, label);
  }
  if (draft.target && !options.has(draft.target)) options.set(draft.target, humanTarget(draft.target, targetLabels).label);
  const targetDisplay = draft.target ? humanTarget(draft.target, targetLabels).label : "";
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (canSubmit && !canSubmit()) {
      close();
      return;
    }
    if (draft.delivery === "wake" && !draft.target) {
      setError("Choose a target agent to wake.");
      return;
    }
    setBusy(true);
    setError("");
    const resolvedTarget = draft.target?.trim() || null;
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
    } catch (err) {
      setError(jobErrorText(err) ?? "Could not save this job. Check its schedule, target and command.");
      setBusy(false);
    }
  };
  const isMessage = draft.kind === "reminder";
  const previewProject = draft.project
    ? (projectName || (/^[0-9a-f]{32}$/i.test(draft.project) ? "This project" : draft.project))
    : "Workspace";
  const when = loopSchedule(draft.schedule) || "Custom calendar";
  const pageTitle = row ? "Edit job" : "New job";
  // An explicit null in the draft is a cleared zone or day set, not "use the stored one".
  const zoneShown = draft.timeZone !== undefined ? draft.timeZone : storedZone;
  const daysShown = draft.weekdays !== undefined ? draft.weekdays : row?.weekdays;
  if (picking) return <LoopSchedule value={draft.schedule ?? ""} timeZone={zoneShown} weekdays={daysShown}
    back={() => setPicking(false)} backLabel={row ? "Edit job" : "Create job"}
    reach={[`${draft.delivery === "wake" ? "Wake" : "Quiet"}${targetDisplay ? " " + targetDisplay : ""}`, previewProject].join(" · ")}
    change={(schedule, choice) => {
      setCustom(true);
      // Send explicit clears (T-1621): daily drops the days; every hour and custom text drop both.
      setDraft(old => ({ ...old, schedule, timeZone: choice.timeZone ?? null, weekdays: choice.weekdays ?? null }));
    }} />;
  const scheduleValue = draft.schedule === null ? "always" : custom ? "custom" : draft.schedule;
  return <DetailPage width="wide" className="nxj-page" aria-label={pageTitle}>
    <PageHeader title={pageTitle} subtitle={`Scheduled work · ${previewProject}`}
      actions={<Button variant="outline" disabled={busy} onClick={close}>Cancel</Button>} />
    <form className="nx-split" onSubmit={submit} aria-label={pageTitle}>
      <Panel title="Details">
        <div className="nxj-form">
          <FormField label="Name"><Input required autoFocus maxLength={256} placeholder="Name this job" value={draft.name} onChange={e => patch({ name: e.currentTarget.value })} /></FormField>
          <div className="nx-grid2 nxj-pair">
            <FormField label="Type"><Select value={draft.kind} onChange={e => changeKind(e.currentTarget.value as LoopKind)}>
              <option value="reminder">Reminder</option><option value="script">Script</option><option value="watcher">Watcher</option>
            </Select></FormField>
            <FormField label="Target agent"><Select value={draft.target ?? ""} onChange={e => patch({ target: e.currentTarget.value || null })}>
              <option value="">No agent</option>
              {[...options].map(([token, label]) => <option key={token} value={token}>{label}</option>)}
            </Select></FormField>
          </div>
          <FormField label={isMessage ? "Message" : "Command"}><Textarea required rows={3} value={draft.command} spellCheck={isMessage}
            placeholder="What should happen?" onChange={e => patch({ command: e.currentTarget.value })} /></FormField>
          {!isMessage && <small className="nxj-muted">{draft.kind === "watcher" ? "Each output line sends a change event." : "The script reports its exit status."}</small>}
          <FormField label="When"><Select disabled={draft.kind === "watcher"} value={scheduleValue}
            onChange={e => {
              const value = e.currentTarget.value;
              if (value === "pick") { setPicking(true); return; }
              if (value === "custom") return;
              setCustom(false);
              // A preset carries no chosen zone or days: clear the saved ones explicitly (T-1621).
              setDraft(old => ({ ...old, schedule: value === "always" ? null : value, timeZone: null, weekdays: null }));
            }}>
            {draft.kind === "watcher" && <option value="always">Always on</option>}
            {custom && draft.schedule && <option value="custom">{loopSchedule(draft.schedule)}</option>}
            {schedules.map(([id, label]) => id === "custom" ? <option key={id} value="pick">Custom schedule…</option> : <option key={id} value={id}>{label}</option>)}
          </Select></FormField>
          <FormField label="Delivery"><Select value={draft.delivery} onChange={e => patch({ delivery: e.currentTarget.value as LoopDraft["delivery"] })}>
            <option value="wake">Wake agent</option><option value="quiet">Quiet</option>
          </Select></FormField>
          {error && <p role="alert" className="nxl-error">{error}</p>}
        </div>
      </Panel>
      <div className="nx-stack">
        <Panel title="Preview">
          <p className="nxj-preview">{[humanKind(draft.kind), when, targetDisplay].filter(Boolean).join(" · ")}</p>
          <KeyValueRow label="Project">{previewProject}</KeyValueRow>
          <KeyValueRow label="Runs in">Nexus</KeyValueRow>
        </Panel>
        <Panel title="Who can edit">
          <div className="nxj-form">
            <small className="nxj-muted">The owner and you always have access.</small>
            <FormField label="Additional agents"><Input value={extraActors} placeholder="Names separated by commas"
              onChange={e => setExtraActors(e.currentTarget.value)} /></FormField>
            <label className="nxj-check">
              <input type="checkbox" checked={allowPrivileged} onChange={e => setAllowPrivileged(e.currentTarget.checked)} />
              <span>Allow privileged agents</span>
            </label>
          </div>
        </Panel>
        <Button type="submit" variant="primary" className="nxj-submit" disabled={busy}>
          <Check size={15} aria-hidden="true" />{busy ? "Saving…" : row ? "Save changes" : "Create job"}
        </Button>
      </div>
    </form>
    {!row && draft.kind !== "watcher" && <RelatedLinks links={[{ label: "Custom schedule", onClick: () => setPicking(true) }]} />}
  </DetailPage>;
}
