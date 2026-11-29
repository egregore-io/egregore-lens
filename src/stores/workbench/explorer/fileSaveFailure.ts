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
const STACK_TAIL = /\r?\n(?:\s+at\s+|Traceback\b)[\s\S]*$/;
const NO_LIVE_AGENT = /\bno live agent for session\b/;
const RAW_EROFS = /\b(?:EROFS|Errno 30)\b/i;
const RAW_PERMISSION_DENIED = /\b(?:EACCES|EPERM|Errno 13|Errno 1|PermissionError)\b/i;

function rawMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return error == null ? "" : String(error);
}

function plainReason(error: unknown): string {
  return rawMessage(error)
    .replace(STACK_TAIL, "")
    .replace(BRIDGE_PREFIX, "")
    .replace(WIRE_PREFIX, "")
    .trim();
}

function osPermissionReason(reason: string): string | null {
  if (RAW_EROFS.test(reason)) return "The file system is read-only.";
  if (RAW_PERMISSION_DENIED.test(reason)) return "Permission denied.";
  return null;
}

export function fileSaveFailureMessage(error: unknown): string {
  if (NO_LIVE_AGENT.test(rawMessage(error))) return FILE_SAVE_AGENT_NOT_RUNNING;
  const reason = plainReason(error);
  // The workspace door already words its failures as a full sentence.
  if (reason.startsWith("Could not save")) return reason;
  const permission = osPermissionReason(reason);
  if (permission) return `${FILE_SAVE_FAILED} ${permission} Your text is still here.`;
  return reason ? `${FILE_SAVE_FAILED} ${reason}` : FILE_SAVE_FAILED;
}

/** Why Edit could not start on a file, e.g. its bytes could not be kept exactly. */
export function fileEditOpenFailureMessage(path: string, error: unknown): string {
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
  const reason = plainReason(error);
  const display = osPermissionReason(reason) ?? reason;
  return display ? `Can't edit ${name} here. ${display}` : `Can't edit ${name} here.`;
}
