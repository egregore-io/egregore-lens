// The agent's shared terminal endpoint: ONE definition used by the brief's
// "Open terminal" (openAgentTerminal) and by the lane's Chat | Terminal flip,
// so both are "a facet of the terminal, like nexus attach <name>" (Owner
// 2026-11-25) on the same daemon pty.
import type { ExactAgentIdentity } from "./exactAgentSideChat";

export function agentTerminalEndpoint(name: string, identity?: ExactAgentIdentity) {
  const node = identity?.node?.trim().toLowerCase() || undefined;
  // The handset observes the daemon grid. Its keyboard and viewport must
  // never take over input or geometry from a desktop viewer.
  const viewer = typeof document !== "undefined" && document.documentElement.hasAttribute("data-lens-phone");
  return {
    providerId: "lens.plugins.nexus.terminal",
    endpointId: identity
      ? `session:${JSON.stringify(
          node
            ? [identity.gatewayUrl, identity.agentId, identity.sessionId, node]
            : [identity.gatewayUrl, identity.agentId, identity.sessionId],
        )}`
      : name,
    title: name,
    writable: !viewer,
    // tmux-client semantics (Owner 2026-07-10): the pane being resized drives the
    // pty; the daemon broadcasts the new size so every other viewer stays a
    // coherent viewport instead of rendering a stale grid.
    resizePty: !viewer,
  } as const;
}
