/**
 * The sentence the Files editor shows when a confirmed save fails.
 *
 * A save goes through the bound session's file_manager scaffold
 * (`scaffolds.invoke_scaffold`), so its failures arrive wrapped in the Electron
 * bridge and wire prefixes. The user sees a plain sentence; the raw error still
 * reaches the interaction log through the user-action failure helper.
 */
export const FILE_SAVE_AGENT_NOT_RUNNING =
  "Could not save: this chat's agent is not running, so the edit was not written. Your text is still here.";

const FILE_SAVE_FAILED = "Could not save file edit.";
const BRIDGE_PREFIX = /^(?:Error:\s*)?Error invoking remote method '[^']*':\s*(?:Error:\s*)?/;
const WIRE_PREFIX = /^[a-z_]+\.[a-z_]+:\s*/;
const NO_LIVE_AGENT = /\bno live agent for session\b/;

export function fileSaveFailureMessage(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error == null
          ? ""
          : String(error);
  if (NO_LIVE_AGENT.test(raw)) return FILE_SAVE_AGENT_NOT_RUNNING;
  const reason = raw.replace(BRIDGE_PREFIX, "").replace(WIRE_PREFIX, "").trim();
  return reason ? `${FILE_SAVE_FAILED} ${reason}` : FILE_SAVE_FAILED;
}
