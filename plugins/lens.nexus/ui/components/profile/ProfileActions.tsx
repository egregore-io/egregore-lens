// The Actions dialog: the profile's commands on this exact agent and session.
// Anything that interrupts the session asks first.
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { Button, Input } from "@/ui/design/primitives/controls";
import { humanErrorMessage } from "@/lib/humanErrors";
import type { NexusUi } from "../../runtime";
import type { NexusSnapshot } from "../../store";
import { isRemoteMember, type NexusMember } from "../../model";
import { memberBinding } from "../AgentActionsMenu";
import { agentRenameSource } from "../AgentContextMenu";
import { RestartAgentDialog, useMemberLifecycle } from "../DetailPages";
import { openAgentPage } from "../NexusDirectory";
import { PreviousSessionsDialog } from "./ActivityTab";
import { ConfirmDialog, Note, ProfileDialog } from "./ProfileParts";

type Step = "menu" | "edit" | "restart" | "stop" | "sessions";

function EditProfile({ ui, member, offline, onClose }: { ui: NexusUi; member: NexusMember; offline: boolean; onClose: () => void }) {
  const [value, setValue] = useState(member.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const can = !offline && !isRemoteMember(member) && Boolean(member.agentId) && typeof ui.renameAgent === "function";
  const save = async () => {
    const next = value.trim();
    if (!next || next === member.name) return onClose();
    setBusy(true);
    setError(null);
    try {
      await ui.renameAgent(agentRenameSource(member), member.name, next);
      onClose();
    } catch (cause) {
      setError(humanErrorMessage(cause, "The name was not changed. Try again."));
      setBusy(false);
    }
  };
  return (
    <ProfileDialog
      title="Edit profile"
      onClose={onClose}
      testId="nexus-profile-edit"
      footer={
        <>
          <Button variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={!can || busy || !value.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Button>
        </>
      }
    >
      <label className="nx-pf-field">
        Display name
        <Input value={value} maxLength={64} disabled={!can || busy} onChange={(e) => setValue(e.currentTarget.value)} />
      </label>
      {can ? null : <Note>{offline ? "Reconnect to rename this agent." : "This agent can only be renamed on its own machine."}</Note>}
      {error ? <Note alert>{error}</Note> : null}
      <Note>Links and conversations keep working after a rename. Change the avatar from the picture in the header. Personality and archiving are not available yet.</Note>
    </ProfileDialog>
  );
}

export function ProfileActions({ ui, snapshot, member: m, onClose }: { ui: NexusUi; snapshot: NexusSnapshot; member: NexusMember; onClose: () => void }) {
  const [step, setStep] = useState<Step>("menu");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const life = useMemberLifecycle(ui, m);
  const binding = memberBinding(m);
  const remote = isRemoteMember(m);
  if (step === "edit") return <EditProfile ui={ui} member={m} offline={life.offline} onClose={onClose} />;
  if (step === "restart") return <RestartAgentDialog ui={ui} member={m} onClose={onClose} />;
  if (step === "sessions") return <PreviousSessionsDialog ui={ui} snapshot={snapshot} member={m} onClose={onClose} />;
  if (step === "stop")
    return (
      <ConfirmDialog
        title="Stop session?"
        body="This interrupts the current turn. The agent and its conversation are kept."
        confirm={busy ? "Stopping…" : "Stop session"}
        busy={busy}
        error={error}
        onConfirm={() => {
          setBusy(true);
          setError(null);
          life.run("stop").then(onClose, (cause: unknown) => {
            setError(humanErrorMessage(cause, "Could not stop the session."));
            setBusy(false);
          });
        }}
        onClose={onClose}
      />
    );
  const rows: readonly [string, string, () => void, boolean?][] = [
    ["Open conversation", "Continue in place", () => ui.openAgentSession(m.name, binding)],
    ["Float", "In its own window", () => ui.openAgentSessionInRail(m.name, binding, "float"), life.offline],
    ["Session details", "The conversation Brief", () => ui.openAgentBrief(m.name, binding)],
    ["Edit profile", "Display name", () => setStep("edit")],
    ["Memory & restarts", "Limits for this agent", () => openAgentPage(ui, "agent-memory", m), remote],
    ["Interface", "Headed or headless", () => openAgentPage(ui, "session-controls", m), life.offline],
    ["Restart", "Starts a new process", () => setStep("restart"), !life.canRestart],
    ["Stop", "Keeps the conversation", () => setStep("stop"), !life.canStop],
    ["Previous sessions", "Read an earlier conversation", () => setStep("sessions")],
    ["More", "Hide from the rail or end the process", () => openAgentPage(ui, "agent-actions", m), life.offline],
  ];
  return (
    <ProfileDialog title={`Actions for ${m.name}`} onClose={onClose} testId="nexus-profile-actions">
      <div className="lens-dialog-rows">{rows.map(([title, detail, run, disabled]) => (
        <button
          key={title}
          type="button"
          className="lens-dialog-row"
          disabled={disabled}
          onClick={() => {
            run();
            if (!["Edit profile", "Restart", "Stop", "Previous sessions"].includes(title)) onClose();
          }}
        >
          <span className="nx-pf-rowtext">
            <b>{title}</b>
            <small>{detail}</small>
          </span>
          <span className="nx-pf-rowend"><ChevronRight size={15} aria-hidden="true" /></span>
        </button>
      ))}</div>
    </ProfileDialog>
  );
}
