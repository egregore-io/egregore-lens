import { BannerControl } from "../notifications/PhoneBanner";
// Decision cards for system_control requests (task-control handoff item B).
//
// Active-session requests render inside the composer AuxiliaryChatBar; this
// app-level host renders requests scoped to OTHER sessions as a fixed stack so
// they are answerable without leaving the current view.

import { useLensRuntime } from "@/runtime";
import { fireUserAction } from "@/stores/userActions";
import {
  respondToControlRequest,
  useControlRequests,
  type ControlRequestEntry,
} from "@/stores/controlRequests/controlRequests";
import { useChatPort } from "@/stores/session/sessions";
import { Button } from "@/ui/design/primitives";
import {
  controlActionFormat,
  controlRequestDetail,
  controlRequestKicker,
  controlRequestTitle,
  userMayAnswerControlRequest,
} from "./controlRequestFormat";
import "./chat-shell-chrome.css";

function metadataPreview(entry: ControlRequestEntry): string | null {
  const output = entry.metadata["output"];
  if (typeof output === "string" && output.trim()) return output;
  // Live peek for a still-running task (task_wait), refreshed each
  // time the request re-raises — the running-task equivalent of "output".
  const tail = entry.metadata["output_tail"];
  if (typeof tail === "string" && tail.trim()) return tail;
  const note = entry.metadata["custom_note"];
  if (typeof note === "string" && note.trim()) return note;
  return null;
}

export function ControlRequestCard({ entry }: { entry: ControlRequestEntry }) {
  const runtime = useLensRuntime();
  const preview = metadataPreview(entry);
  const resolution = entry.resolution;
  // `audience` is who may ANSWER, not who may see. Every request renders; the
  // action buttons appear only when the user is an allowed answerer. audience
  // "model" is observational here — the agent answers it.
  const userMayAnswer = userMayAnswerControlRequest(entry);
  return (
    <div className="lens-chat-shell-control-card u-p-3">
      <div className="lens-chat-shell-control-header">
        <span className="lens-chat-shell-control-kicker">
          {controlRequestKicker(entry)}
        </span>
        <span className="lens-chat-shell-control-title">
          {controlRequestTitle(entry)}
        </span>
      </div>
      {controlRequestDetail(entry) ? (
        <p className="lens-chat-shell-control-instructions">
          {controlRequestDetail(entry)}
        </p>
      ) : null}
      {entry.instructions ? (
        <p className="lens-chat-shell-control-instructions">
          {entry.instructions}
        </p>
      ) : null}
      {preview ? (
        <pre className="lens-chat-shell-control-preview u-p-2">
          {preview}
        </pre>
      ) : null}
      {resolution ? (
        <div className="lens-chat-shell-control-resolution">
          {resolution.success
            ? `answered${resolution.action ? `: ${resolution.action}` : ""}${
                resolution.source ? ` (by ${resolution.source})` : ""
              }`
            : resolution.note ?? "request is no longer active"}
        </div>
      ) : userMayAnswer ? (
        <div className="u-row u-wrap u-gap-2">
          {entry.allowedActions.map((action) => {
            const format = controlActionFormat(entry, action);
            return (
              <Button
                key={action}
                size="sm"
                variant={format.tone === "danger" ? "destructive" : "outline"}
                disabled={entry.answering}
                onClick={() => {
                  fireUserAction(
                    () => respondToControlRequest(runtime, entry, action),
                    {
                      area: "control",
                      action: "respond",
                      details: {
                        controlAction: action,
                        requestId: entry.requestId,
                        sessionId: entry.sessionId,
                      },
                      message: `Could not answer control request (${format.label}).`,
                    },
                  );
                }}
              >
                {format.label}
              </Button>
            );
          })}
        </div>
      ) : (
        <div className="lens-chat-shell-control-resolution">
          {entry.allowedActions.length > 0
            ? `The agent will answer this (${entry.allowedActions.join(" / ")})`
            : "The agent will answer this"}
        </div>
      )}
    </div>
  );
}

/** App-level host: renders requests belonging to non-focused sessions as a
 * fixed overlay stack. */
export function ControlRequestsHost() {
  // Ingestion is installed app-wide by `useGlobalAguiBridge` (control.* facts ride
  // the global agui channel); this host only renders cards for other sessions.
  const { sessionId } = useChatPort();
  const background = useControlRequests().filter(
    (entry) => entry.sessionId !== null && entry.sessionId !== sessionId,
  );
  if (background.length === 0) return null;
  return (
    <div className="lens-chat-shell-control-overlay u-stack u-gap-2">
      {background.map((entry) => (
        <BannerControl key={entry.key} requestKey={entry.key} title={controlRequestTitle(entry)}>
          <div className="lens-chat-shell-control-overlay-item">
            <ControlRequestCard entry={entry} />
          </div>
        </BannerControl>
      ))}
    </div>
  );
}
