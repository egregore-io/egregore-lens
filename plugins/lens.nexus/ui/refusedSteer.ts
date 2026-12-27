/** Nexus's code for a steer it refused because no turn was running. Nothing was written. */
const NO_TURN_RUNNING = -32006;
const PROMPT_SUFFIX = ":prompt";
/** Nexus's limit for an ID. */
const ID_BYTES = 256;

/** The one ID under which a refused steer goes out as a prompt, or null when it
 * would not fit. Nexus answers a prompt with the refused ID by that old refusal
 * and sends nothing. Always the same ID, so Nexus drops a second copy.
 * submission_recovery.py knows the ending. */
export function promptIdAfterRefusal(id: string): string | null {
  const next = `${id}${PROMPT_SUFFIX}`;
  return new TextEncoder().encode(next).length <= ID_BYTES ? next : null;
}

export const isPromptAfterRefusal = (id: string): boolean => id.endsWith(PROMPT_SUFFIX);

/** Nexus's own record says that this steer met no turn. */
export const wasRefusedWithoutTurn = (command: {
  state: string; mode?: string | null; errorCode?: number | null; correlationOwned?: boolean; deliveryEvidence?: unknown;
}): boolean => command.state === "failed" && command.mode === "redirect" && command.errorCode === NO_TURN_RUNNING &&
  command.correlationOwned === true && !command.deliveryEvidence;
