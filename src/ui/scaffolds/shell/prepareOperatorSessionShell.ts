import type { LayoutPort } from "@/ports";
import { localShellTerminalBinding } from "@/ui/terminal/localShell";
import { resetTerminalConnectionAfterPrepare } from "@/ui/terminal/terminalSessionRegistry";
import {
  canOpenOperatorSessionShellDrawer,
  markOperatorSessionShellStarted,
  openOperatorShellDrawer,
} from "./openFloatingShell";

/** Only explicit Shell and Run call this. Selection and restore never prepare. */
export async function prepareOperatorSessionShellDrawer({
  layout, sessionKey, cwd, isCurrent, prepare,
}: {
  layout: LayoutPort;
  sessionKey: string;
  cwd: string;
  isCurrent(): boolean;
  prepare(input: { endpointId: string; cwd: string }): Promise<{ started: boolean }>;
}) {
  if (!isCurrent()) return null;
  if (!canOpenOperatorSessionShellDrawer(layout, sessionKey)) throw new Error("Shell drawer is unavailable.");
  const { endpoint } = localShellTerminalBinding(undefined, undefined, { sessionKey, operatorDrawer: true });
  const prepared = await prepare({ endpointId: endpoint.endpointId, cwd });
  if (!isCurrent()) return null;
  resetTerminalConnectionAfterPrepare(endpoint, prepared.started);
  markOperatorSessionShellStarted(layout, { sessionKey });
  const drawer = openOperatorShellDrawer(layout, { sessionKey });
  if (!drawer || drawer.endpointId !== endpoint.endpointId) throw new Error("Shell drawer is unavailable.");
  return drawer;
}
