import type {
  ScaffoldPanelData,
  ShellState,
  InternalNotesState,
  FileManagerState,
  TaskListState,
} from "../../lib/types";
import { PanelShell } from "./PanelShell";
import { ShellPanel } from "./ShellPanel";
import { InternalNotesPanel } from "./InternalNotesPanel";
import { FileManagerPanel } from "./FileManagerPanel";
import { TaskListPanel } from "./TaskListPanel";
import { DefaultPanel } from "./DefaultPanel";

export type InvokeFn = (
  scaffold_type: string,
  operation: string,
  params: Record<string, unknown>,
) => Promise<void> | void;

interface Props {
  data: ScaffoldPanelData;
  onExpand?: () => void;
  onInvoke?: InvokeFn;
  // Routes a tab-key (file path or `note:<id>`) up to the host so it
  // can open the source as an editor tab. file_manager and
  // internal_notes both use this — file_manager passes paths, notes
  // pass `note:<id>` strings; the host (App.tsx) splits on prefix.
  // Not all hosts wire this (modal-expand can pass nothing and the
  // panel falls back to inline preview).
  onOpenInEditor?: (key: string) => void;
}

export function ScaffoldPanel({ data, onExpand, onInvoke, onOpenInEditor }: Props) {
  let body: JSX.Element;
  switch (data.type) {
    case "shell":
      body = (
        <ShellPanel
          summary={data.summary}
          state={data.state as ShellState}
          onInvoke={onInvoke}
        />
      );
      break;
    case "internal_notes":
      body = (
        <InternalNotesPanel
          summary={data.summary}
          state={data.state as InternalNotesState}
          onInvoke={onInvoke}
          onOpenInEditor={onOpenInEditor}
        />
      );
      break;
    case "file_manager":
      body = (
        <FileManagerPanel
          summary={data.summary}
          state={data.state as FileManagerState}
          onInvoke={onInvoke}
          onOpenInEditor={onOpenInEditor}
        />
      );
      break;
    case "task_list":
      body = (
        <TaskListPanel
          summary={data.summary}
          state={data.state as TaskListState}
          onInvoke={onInvoke}
        />
      );
      break;
    default:
      body = <DefaultPanel type={data.type} summary={data.summary} state={data.state} />;
  }
  return (
    <PanelShell type={data.type} summary={data.summary} onExpand={onExpand}>
      <NotificationBanners notes={data.notifications} />
      {body}
    </PanelShell>
  );
}

// Live @notification messages from this scaffold rendered as a
// persistent banner above the panel body — same signal the LLM sees,
// surfaced for the user. Stays visible as long as the @notification
// method returns non-empty; disappears when the condition stops firing.
// NOT an auto-dismissing toast — debugging affordance.
function NotificationBanners({ notes }: { notes?: string[] }) {
  if (!notes || notes.length === 0) return null;
  return (
    <div className="notif-stack">
      {notes.map((n, i) => (
        <div key={i} className="notif-banner">
          {n}
        </div>
      ))}
    </div>
  );
}
