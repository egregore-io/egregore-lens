"""Lens MCP — official MCP server surface for interacting with a Lens
agent from external clients (other agents, dev tools, integrations).

Boots a LensAgent in-process and exposes its lifecycle + introspection
through MCP tools. Same code path the Tauri app uses; just no UI.

See internal/plans/lens-devtools-mcp-plan.md in egregore-v2 for the
design + tool surface.
"""

__version__ = "0.1.0"
