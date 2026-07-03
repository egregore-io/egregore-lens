"""The plugin gate — registration-time enforcement, fail-safe never fail-open.

Every violation is a hard error at registration carrying the ERROR CONTRACT
(contract §6): plugin id → locus → violated invariant → EXACT FIX. A gate
error that doesn't say how to fix it is itself a bug.
"""

from __future__ import annotations


class PluginGateError(RuntimeError):
    """A plugin violated the contract at registration. Message follows the
    error contract: ``[plugin-gate] <id>: <locus> <problem>. <exact fix>``"""

    def __init__(self, plugin_id: str, locus: str, problem: str, fix: str):
        self.plugin_id = plugin_id
        self.locus = locus
        self.problem = problem
        self.fix = fix
        super().__init__(f"[plugin-gate] {plugin_id}: {locus} {problem}. {fix}")


#: Capabilities v1 — CLOSED SET (contract §5). Unknown strings hard-error.
KNOWN_CAPABILITIES: frozenset[str] = frozenset(
    {
        "storage",
        "events:session",
        "events:turn",
        "events:nav",
        "events:fleet",
        "network:localhost",
        "network:internet",
        "sidecar",
        "bus:transport",
        "agent:tools",
        "agent:scaffolds",
        "kernel:chat-plane",
        "kernel:sessions:read",
    }
    # plugin:<id>:open is validated structurally (see manifest.py) because the
    # target id is free-form.
)
