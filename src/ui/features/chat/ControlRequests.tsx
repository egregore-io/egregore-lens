// Decision cards for system_control requests (task-control handoff item B).
//
// One card component, two surfaces: the dock renders requests for the chat
// surface's session above the composer; the overlay renders requests scoped
// to OTHER sessions as a fixed stack so they are answerable without leaving
// the current view. Requests with no session id (upstream meta gap) show on
// the active session's dock only, never duplicated in the overlay.

import { useLensRuntime } from "@/runtime";
import {
  respondToControlRequest,
  useControlRequests,
  useControlRequestChannels,
  type ControlRequestEntry,
} from "@/stores/controlRequests/controlRequests";
import { useChatPort } from "@/stores/session/sessions";
import { Button } from "@/ui/design/primitives";

function cardTitle(entry: ControlRequestEntry): string {
  const purpose = entry.purpose.replace(/_/g, " ");
  const toolName = entry.metadata["tool_name"];
  return typeof toolName === "string" && toolName
    ? `${purpose} — ${toolName}`
    : purpose;
}

function metadataPreview(entry: ControlRequestEntry): string | null {
  const output = entry.metadata["output"];
  if (typeof output === "string" && output.trim()) return output;
  const note = entry.metadata["custom_note"];
  if (typeof note === "string" && note.trim()) return note;
  return null;
}

export function ControlRequestCard({ entry }: { entry: ControlRequestEntry }) {
  const runtime = useLensRuntime();
  const preview = metadataPreview(entry);
  const resolution = entry.resolution;
  return (
    <div className="w-full rounded-lg border border-amber-400/40 bg-background/95 p-3 shadow-lg backdrop-blur">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-[10px] font-medium uppercase tracking-wider text-amber-500/90">
          decision needed
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {cardTitle(entry)}
        </span>
      </div>
      {entry.instructions ? (
        <p className="mb-2 whitespace-pre-wrap text-sm text-foreground/90">
          {entry.instructions}
        </p>
      ) : null}
      {preview ? (
        <pre className="mb-2 max-h-32 overflow-auto rounded-md border border-border/60 bg-muted/40 p-2 text-xs text-muted-foreground">
          {preview}
        </pre>
      ) : null}
      {resolution ? (
        <div className="text-xs text-muted-foreground">
          {resolution.success
            ? `answered${resolution.action ? `: ${resolution.action}` : ""}${
                resolution.source ? ` (by ${resolution.source})` : ""
              }`
            : resolution.note ?? "request is no longer active"}
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {entry.allowedActions.map((action) => (
            <Button
              key={action}
              size="sm"
              variant="outline"
              disabled={entry.answering}
              onClick={() => {
                void respondToControlRequest(runtime, entry, action).catch(
                  () => {
                    // respondToControlRequest restores the card on failure;
                    // the bridge logs the error.
                  },
                );
              }}
            >
              {action.replace(/_/g, " ")}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Requests for the chat surface's session, rendered above the composer. */
export function ControlRequestDock() {
  const { sessionId } = useChatPort();
  const entries = useControlRequests().filter(
    (entry) => entry.sessionId === null || entry.sessionId === sessionId,
  );
  if (entries.length === 0) return null;
  return (
    <div className="mx-auto mb-2 flex w-full max-w-2xl flex-col gap-2 px-4">
      {entries.map((entry) => (
        <ControlRequestCard key={entry.key} entry={entry} />
      ))}
    </div>
  );
}

/** App-level host: installs the channel subscriptions and renders requests
 * belonging to non-focused sessions as a fixed overlay stack. */
export function ControlRequestsHost() {
  useControlRequestChannels();
  const { sessionId } = useChatPort();
  const background = useControlRequests().filter(
    (entry) => entry.sessionId !== null && entry.sessionId !== sessionId,
  );
  if (background.length === 0) return null;
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-96 max-w-[90vw] flex-col gap-2">
      {background.map((entry) => (
        <div key={entry.key} className="pointer-events-auto">
          <ControlRequestCard entry={entry} />
        </div>
      ))}
    </div>
  );
}
