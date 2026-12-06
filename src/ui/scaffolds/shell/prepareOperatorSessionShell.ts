import type { LayoutPort } from "@/ports";
import type { TerminalShellPreparation, TerminalShellPreparationDecision } from "@/types/electron";
import { localShellTerminalBinding } from "@/ui/terminal/localShell";
import { resetTerminalConnectionAfterPrepare } from "@/ui/terminal/terminalSessionRegistry";
import {
  canOpenOperatorSessionShellDrawer,
  markOperatorSessionShellStarted,
  openOperatorShellDrawer,
} from "./openFloatingShell";

/** Only explicit Shell and Run call this. Selection and restore never prepare. */
export async function prepareOperatorSessionShellDrawer({
  layout, sessionKey, cwd, isCurrent, startupFolderIsCurrent, prepare, finish,
}: {
  layout: LayoutPort;
  sessionKey: string;
  cwd?: string;
  isCurrent(): boolean;
  startupFolderIsCurrent?(): boolean;
  prepare(input: { endpointId: string; cwd?: string }): Promise<TerminalShellPreparation>;
  finish(input: TerminalShellPreparationDecision): Promise<boolean>;
}) {
  if (!isCurrent()) return null;
  if (!canOpenOperatorSessionShellDrawer(layout, sessionKey)) throw new Error("Shell drawer is unavailable.");
  const { endpoint } = localShellTerminalBinding(undefined, undefined, { sessionKey, operatorDrawer: true });
  const prepared = await prepare({ endpointId: endpoint.endpointId, ...(cwd ? { cwd } : {}) });
  if ("started" in prepared && prepared.started) {
    const decision = { endpointId: endpoint.endpointId, preparationId: prepared.preparationId };
    let accepted = false;
    try {
      if (!isCurrent() || (startupFolderIsCurrent && !startupFolderIsCurrent()) ||
        !canOpenOperatorSessionShellDrawer(layout, sessionKey)) return null;
      // Accept is sent only while both witnesses still hold. If its reply
      // arrives after navigation, the Shell is warm but we do not reveal it.
      accepted = await finish({ ...decision, accept: true });
      if (!accepted) throw new Error("Shell preparation expired.");
    } finally {
      if (!accepted) await finish({ ...decision, accept: false }).catch(() => { /* Native retires it on document loss or timeout. */ });
    }
  }
  if (!isCurrent()) return null;
  if ("needsFolder" in prepared) return prepared;
  if ("preparing" in prepared) throw new Error("This session’s Shell is still opening.");
  resetTerminalConnectionAfterPrepare(endpoint, prepared.started);
  markOperatorSessionShellStarted(layout, { sessionKey });
  const drawer = openOperatorShellDrawer(layout, { sessionKey });
  if (!drawer || drawer.endpointId !== endpoint.endpointId) throw new Error("Shell drawer is unavailable.");
  return drawer;
}
