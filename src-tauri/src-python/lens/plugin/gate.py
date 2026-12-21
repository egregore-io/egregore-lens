"""The plugin gate — registration-time enforcement, fail-safe never fail-open.

Every violation is a hard error at registration carrying the ERROR CONTRACT
(contract §6): plugin id → locus → violated invariant → EXACT FIX. A gate
error that doesn't say how to fix it is itself a bug.
"""

from __future__ import annotations

from lens.plugin.generated_schema import KNOWN_CAPABILITIES


class PluginGateError(RuntimeError):
    """A plugin violated the contract at registration. Message follows the
    error contract: ``[plugin-gate] <id>: <locus> <problem>. <exact fix>``"""

    def __init__(self, plugin_id: str, locus: str, problem: str, fix: str):
        self.plugin_id = plugin_id
        self.locus = locus
        self.problem = problem
        self.fix = fix
        super().__init__(f"[plugin-gate] {plugin_id}: {locus} {problem}. {fix}")


#: Capabilities revision 1 — CLOSED SET, generated from the language-neutral schema.
#: ``plugin:<id>:open`` is validated structurally by the generated manifest
#: validator because the target id is free-form.
