import type { LayoutPort } from "@/ports";
import type { TerminalShellPreparation, TerminalShellPreparationDecision } from "@/types/electron";
import { localShellTerminalBinding } from "@/ui/terminal/localShell";
import {
  canOpenShellTab,
  markOperatorSessionShellStarted,
  openSessionShellTab,
} from "@/ui/terminal/shellTabs";
import { resetTerminalConnectionAfterPrepare } from "@/ui/terminal/terminalSessionRegistry";

/** Only explicit Shell and Run call this. Selection and restore never prepare.
 * The prepared Shell opens as (or jumps to) the session's own Shell tab. */
export async function prepareOperatorSessionShellTab({
  layout, sessionKey, title, cwd, isCurrent, startupFolderIsCurrent, prepare, finish,
}: {
  layout: LayoutPort;
  sessionKey: string;
  /** The tab's name ("Timber · Shell"). */
  title?: string;
  cwd?: string;
  isCurrent(): boolean;
  startupFolderIsCurrent?(): boolean;
  prepare(input: { endpointId: string; cwd?: string }): Promise<TerminalShellPreparation>;
  finish(input: TerminalShellPreparationDecision): Promise<boolean>;
}) {
  if (!isCurrent()) return null;
  const canOpen = () => Boolean(sessionKey && layout.openTab) &&
    canOpenShellTab(layout.getState?.() ?? layout.state);
  if (!canOpen()) throw new Error("Shell tab is unavailable.");
  const { endpoint } = localShellTerminalBinding(undefined, undefined, { sessionKey, operatorDrawer: true });
  const prepared = await prepare({ endpointId: endpoint.endpointId, ...(cwd ? { cwd } : {}) });
  if ("started" in prepared && prepared.started) {
    const decision = { endpointId: endpoint.endpointId, preparationId: prepared.preparationId };
    let accepted = false;
    try {
      if (!isCurrent() || (startupFolderIsCurrent && !startupFolderIsCurrent()) || !canOpen()) return null;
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
  const tab = openSessionShellTab(layout, { sessionKey, title });
  if (!tab || tab.endpointId !== endpoint.endpointId) throw new Error("Shell tab is unavailable.");
  return tab;
}
