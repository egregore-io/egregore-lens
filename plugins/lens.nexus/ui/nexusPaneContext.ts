import type { PaneContextBinding } from "@/ui/workbench/protocol/paneContextBinding";

// Mirrors runtime.ts nexusBindingKind (thread/dm/agent). Keep in sync with the
// real conversation binding kinds — a Nexus "session" is an AGENT lane, not a
// thread (Integrator B2). session/other → agent.
const KIND_BY_MODE: Record<string, string> = {
  thread: "lens.plugins.nexus.thread",
  dm: "lens.plugins.nexus.dm",
  session: "lens.plugins.nexus.agent",
};

/** Derive a durable pane context from a Nexus surface's OWN open params.
 * PARAMS ONLY — never ui.activeLane()/this.lane/activeSession/ambient. Returns
 * undefined when there is no usable mode+target (so a contextual picker entry
 * stays hidden/disabled rather than materializing an empty context). */
export function nexusPaneContextFromParams(params: {
  mode?: unknown;
  target?: unknown;
  agentId?: unknown;
  node?: unknown;
  threadId?: unknown;
}): PaneContextBinding | undefined {
  const mode = typeof params.mode === "string" ? params.mode : undefined;
  const target =
    typeof params.target === "string" && params.target.trim() ? params.target : undefined;
  if (!mode || !target) return undefined;
  const kind = KIND_BY_MODE[mode];
  if (!kind) return undefined;
  const agentId =
    mode === "session" && typeof params.agentId === "string" && params.agentId.trim()
      ? params.agentId.trim()
      : undefined;
  const node =
    typeof params.node === "string" && params.node.trim()
      ? params.node.trim().toLowerCase()
      : undefined;
  const id = agentId
    ? node && !agentId.includes("@")
      ? `${agentId}@${node}`
      : agentId
    : mode === "thread" && typeof params.threadId === "string" && params.threadId.trim()
      ? params.threadId.trim()
      : target;
  return {
    subject: { kind, id, label: target },
    purpose: "lens.auxiliary",
  };
}
