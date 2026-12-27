"""Lens Plugin Tool Registry — manifest-driven MCP tool host.

Scans validated ``contributes.agentTools`` from enabled plugins, derives
client-neutral wire names (``<namespace>__<id>``), validates inputs/outputs
against the strict manifest schemas, refuses remote callers, honors per-agent
focus switches for local agents, resolves exact resource scopes and execution
fences for resource consistency, injects trusted caller identity (never from
LLM arguments), enforces ``timeoutMs`` and the 256 KiB response size ceiling,
and appends caller-attributed audit records.
"""

from __future__ import annotations

import asyncio
import contextvars
import inspect
import json
import logging
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from collections.abc import Iterable
from typing import Any, Awaitable, Callable

from lens.json_safety import to_jsonable
from lens.plugin.gate import PluginGateError

logger = logging.getLogger(__name__)
from lens.plugin.generated_schema import (
    AgentToolContribution,
    PluginManifest,
    agent_tool_wire_name,
)
from lens.plugin.interop_schema import validate_value
from lens.plugin.tool_permissions import (
    PluginToolCaller,
    PluginToolPermissionStore,
    ToolEffect,
)

MAX_TOOL_RESPONSE_BYTES = 256 * 1024
_SCOPE_PLACEHOLDER_RE = re.compile(r"\{([a-zA-Z0-9_]+)\}")
_SAFE_SCOPE_SEG_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")


@dataclass(frozen=True)
class ResolvedToolAuthorization:
    """Server-captured resource scopes and execution fence for one call.

    ``scopes`` are the exact resolved resource scopes recorded in audit entries.
    ``fence`` carries server-captured row identities and project constraints
    that handlers enforce inside their write transactions independently of
    approval policy.
    """

    scopes: tuple[str, ...]
    fence: dict[str, Any] = field(default_factory=dict)


_CURRENT_TOOL_FENCE: contextvars.ContextVar[dict[str, Any] | None] = contextvars.ContextVar(
    "lens_plugin_tool_fence",
    default=None,
)


def current_authorization_fence() -> dict[str, Any]:
    """Return a shallow copy of the active server-captured resource fence."""
    fence = _CURRENT_TOOL_FENCE.get()
    return dict(fence) if isinstance(fence, dict) else {}


ScopeResolverResult = ResolvedToolAuthorization | str | list[str] | tuple[str, ...]
ToolHandler = Callable[[dict[str, Any], PluginToolCaller, Any], Any | Awaitable[Any]]
ScopeResolver = Callable[
    [dict[str, Any], PluginToolCaller],
    ScopeResolverResult | Awaitable[ScopeResolverResult],
]


class PluginToolError(RuntimeError):
    """Structured tool execution / policy error carrying an MCP JSON-RPC code."""

    def __init__(self, code: int, error_code: str, message: str):
        self.rpc_code = code
        self.error_code = error_code
        super().__init__(message)


class ToolNotFoundError(PluginToolError):
    def __init__(self, tool_name: str):
        super().__init__(-32601, "tool_not_found", f"tool not found or disabled: {tool_name}")


class ToolInvalidInputError(PluginToolError):
    def __init__(self, message: str):
        super().__init__(-32602, "invalid_input", message)


class ToolPermissionDeniedError(PluginToolError):
    def __init__(self, message: str, *, resource_scope: str):
        self.resource_scope = resource_scope
        super().__init__(-32003, "permission_denied", message)


class ToolConflictError(PluginToolError):
    def __init__(self, message: str, *, resource_scope: str):
        self.resource_scope = resource_scope
        super().__init__(-32009, "project_mismatch", message)


class ToolTimeoutError(PluginToolError):
    def __init__(self, tool_name: str, timeout_ms: int):
        super().__init__(-32004, "timeout", f"tool {tool_name} timed out after {timeout_ms}ms")


class ToolOutputInvalidError(PluginToolError):
    def __init__(self, message: str):
        super().__init__(-32005, "invalid_output", message)


# the Nexus MCP Hub's own identifier rules (nexus-mcp-hub types.rs validate_provider_id,
# validate_tool_id, wire_tool_name). A plugin tool that breaks them stays usable locally but
# cannot be published to the Hub; the reason is surfaced where the manifest is registered.
HUB_MAX_WIRE_NAME_LEN = 64
_HUB_PROVIDER_ID_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
_HUB_TOOL_ID_RE = re.compile(r"^[a-zA-Z0-9_-]+$")


def hub_wire_name_issue(provider_id: str, tool_id: str) -> str | None:
    """Why ``provider_id__tool_id`` cannot be a Nexus MCP Hub tool, or None when it can."""
    if not provider_id or len(provider_id) > 32:
        return f'plugin namespace "{provider_id}" must be 1..32 characters to be a Hub provider id'
    if not _HUB_PROVIDER_ID_RE.fullmatch(provider_id):
        return f'plugin namespace "{provider_id}" must be [a-z][a-z0-9_]* to be a Hub provider id'
    if not tool_id or len(tool_id) > HUB_MAX_WIRE_NAME_LEN:
        return f'tool id "{tool_id}" must be 1..{HUB_MAX_WIRE_NAME_LEN} characters'
    if "__" in tool_id:
        return f'tool id "{tool_id}" must not contain the Hub namespace separator "__"'
    if not _HUB_TOOL_ID_RE.fullmatch(tool_id):
        return f'tool id "{tool_id}" must contain only [a-zA-Z0-9_-]'
    wire = f"{provider_id}__{tool_id}"
    if len(wire) > HUB_MAX_WIRE_NAME_LEN:
        return f'Hub wire name "{wire}" is {len(wire)} characters; the Hub allows {HUB_MAX_WIRE_NAME_LEN}'
    # The Hub routes tools/call by splitting the wire name on "__" (types.rs parse_wire_tool_name).
    # A namespace with a trailing "_" or an embedded "__" (from a manifest segment with a trailing
    # or doubled hyphen) generates a name that splits into a different provider/tool: keep it local.
    if wire.split("__") != [provider_id, tool_id]:
        return (f'Hub wire name "{wire}" would route to a different provider/tool '
                f'(namespace "{provider_id}" must not end in "_" or contain "__")')
    return None


@dataclass(frozen=True)
class RegisteredPluginTool:
    plugin_id: str
    namespace: str
    tool_id: str
    wire_name: str
    title: str
    description: str
    command: str
    effect: ToolEffect
    resource_scope: str
    timeout_ms: int
    input_schema: dict[str, Any]
    output_schema: dict[str, Any] | None
    handler: ToolHandler
    scope_resolver: ScopeResolver | None = None
    plugin_name: str = ""
    plugin_version: str = ""
    #: Why this tool cannot be published to the Nexus MCP Hub (None = publishable).
    hub_issue: str | None = None

    def mcp_annotations(self) -> dict[str, bool]:
        return {
            "readOnlyHint": self.effect == "read",
            "destructiveHint": self.effect == "destructive",
            "idempotentHint": self.effect == "read",
        }

    def descriptor(
        self,
        *,
        evaluation: dict[str, Any] | None = None,
        focus: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        out: dict[str, Any] = {
            "name": self.wire_name,
            "pluginId": self.plugin_id,
            "toolId": self.tool_id,
            "title": self.title,
            "description": self.description,
            "command": self.command,
            "effect": self.effect,
            "resourceScope": self.resource_scope,
            "timeoutMs": self.timeout_ms,
            "inputSchema": self.input_schema,
            "annotations": self.mcp_annotations(),
        }
        if self.output_schema is not None:
            out["outputSchema"] = self.output_schema
        if evaluation is not None:
            out["permission"] = evaluation
        if focus is not None:
            out["focus"] = focus
        out["hubPublishable"] = self.hub_issue is None
        if self.hub_issue is not None:
            out["hubIssue"] = self.hub_issue
        return out


@dataclass(frozen=True)
class ProviderCatalogSnapshot:
    """Enabled tool catalog grouped by client-neutral provider namespace."""

    provider_id: str
    display_name: str
    version: str | None
    tools: tuple[RegisteredPluginTool, ...]


def _resolve_scope_template(template: str, arguments: dict[str, Any], caller: PluginToolCaller) -> str:
    def replace(match: re.Match[str]) -> str:
        key = match.group(1)
        val = arguments.get(key)
        if val is None and key == "projectId":
            val = caller.project_id
        if val is None:
            return "_"
        if not isinstance(val, str) or not _SAFE_SCOPE_SEG_RE.fullmatch(val):
            raise ToolInvalidInputError(f"invalid scope segment for {{{key}}}")
        return val

    return _SCOPE_PLACEHOLDER_RE.sub(replace, template)


def _default_permissions_db_path() -> Path:
    from lens.appspace import resolve_lens_data_home

    return resolve_lens_data_home() / "plugin-tools" / "permissions.sqlite3"


class PluginToolRegistry:
    """Central host registry for manifest-declared plugin MCP tools."""

    def __init__(
        self,
        permission_store: PluginToolPermissionStore | None = None,
    ):
        self.permissions = permission_store or PluginToolPermissionStore(_default_permissions_db_path())
        self._tools: dict[str, RegisteredPluginTool] = {}
        self._plugin_tools: dict[str, list[str]] = {}
        self._disabled_plugins: set[str] = set()
        self._list_changed_listeners: list[Callable[[int], None]] = []
        self.revision: int = 0

    def on_list_changed(self, listener: Callable[[int], None]) -> Callable[[], None]:
        self._list_changed_listeners.append(listener)

        def unsubscribe() -> None:
            if listener in self._list_changed_listeners:
                self._list_changed_listeners.remove(listener)

        return unsubscribe

    def _notify_list_changed(self) -> None:
        self.revision += 1
        for listener in list(self._list_changed_listeners):
            try:
                listener(self.revision)
            except Exception:
                pass

    def register_plugin_tools(
        self,
        manifest: PluginManifest,
        *,
        bound_tools: dict[str, tuple[ToolHandler, ScopeResolver | None]],
        command_registry: dict[str, Callable[..., Any]] | None = None,
    ) -> list[str]:
        """Bind every declared ``contributes.agentTools`` for a validated plugin."""
        declared: list[AgentToolContribution] = list(manifest.contributes.agent_tools)
        if not declared:
            return []
        if "mcp:tools" not in manifest.capabilities:
            raise PluginGateError(
                manifest.id,
                "lens-plugin.json#contributes.agentTools",
                "agentTools declared without the mcp:tools capability",
                'Add "mcp:tools" to capabilities',
            )
        registered_names: list[str] = []
        new_entries: dict[str, RegisteredPluginTool] = {}
        for tool in declared:
            wire_name = agent_tool_wire_name(manifest.id, tool.id)
            expected_prefix = f"{manifest.namespace}."
            if not tool.command.startswith(expected_prefix):
                raise PluginGateError(
                    manifest.id,
                    f"lens-plugin.json#contributes.agentTools[{tool.id}].command",
                    f'command "{tool.command}" targets foreign namespace',
                    f'Use a command under "{expected_prefix}*"',
                )
            if not tool.resource_scope.startswith(f"mcp:{manifest.namespace}/"):
                raise PluginGateError(
                    manifest.id,
                    f"lens-plugin.json#contributes.agentTools[{tool.id}].resourceScope",
                    f'resourceScope "{tool.resource_scope}" does not belong to mcp:{manifest.namespace}/',
                    f'Prefix resourceScope with "mcp:{manifest.namespace}/"',
                )
            existing = self._tools.get(wire_name)
            if existing is not None and existing.plugin_id != manifest.id:
                raise PluginGateError(
                    manifest.id,
                    f"lens-plugin.json#contributes.agentTools[{tool.id}]",
                    f'tool wire name "{wire_name}" is already owned by "{existing.plugin_id}"',
                    "Choose a unique plugin namespace or tool id",
                )
            bound = bound_tools.get(tool.id)
            scope_resolver: ScopeResolver | None = None
            if bound is not None:
                handler, scope_resolver = bound
            elif command_registry is not None and tool.command in command_registry:
                cmd_fn = command_registry[tool.command]

                async def _cmd_adapter(
                    args: dict[str, Any],
                    _caller: PluginToolCaller,
                    app_handle: Any,
                    _fn: Callable[..., Any] = cmd_fn,
                ) -> Any:
                    res = _fn(args, app_handle)
                    if inspect.isawaitable(res):
                        return await res
                    return res

                handler = _cmd_adapter
            else:
                raise PluginGateError(
                    manifest.id,
                    f"lens-plugin.json#contributes.agentTools[{tool.id}]",
                    f'declared tool "{tool.id}" (command "{tool.command}") has no bound backend handler',
                    f'Bind it in register(host) via host.tool("{tool.id}", fn) or host.command(...)',
                )
            new_entries[wire_name] = RegisteredPluginTool(
                plugin_id=manifest.id,
                namespace=manifest.namespace,
                tool_id=tool.id,
                wire_name=wire_name,
                title=tool.title,
                description=tool.description,
                command=tool.command,
                effect=tool.effect,
                resource_scope=tool.resource_scope,
                timeout_ms=tool.timeout_ms,
                input_schema=dict(tool.input_schema),
                output_schema=None if tool.output_schema is None else dict(tool.output_schema),
                handler=handler,
                scope_resolver=scope_resolver,
                plugin_name=manifest.name,
                plugin_version=manifest.version,
                hub_issue=hub_wire_name_issue(manifest.namespace, tool.id),
            )
            registered_names.append(wire_name)

        # say at the manifest boundary which tools cannot reach the Hub (others are unaffected).
        for entry in new_entries.values():
            if entry.hub_issue is not None:
                logger.warning(
                    "[plugin-tools] %s: tool %s stays local; it cannot be published to the Nexus MCP Hub: %s",
                    manifest.id, entry.tool_id, entry.hub_issue,
                )

        # Atomic swap for this plugin's tool set
        for old_name in self._plugin_tools.get(manifest.id, []):
            self._tools.pop(old_name, None)
        self._tools.update(new_entries)
        self._plugin_tools[manifest.id] = registered_names
        self._notify_list_changed()
        return registered_names

    def unregister_plugin(self, plugin_id: str) -> bool:
        names = self._plugin_tools.pop(plugin_id, None)
        self._disabled_plugins.discard(plugin_id)
        if not names:
            return False
        for name in names:
            self._tools.pop(name, None)
        self._notify_list_changed()
        return True

    def reconcile(self, active_plugin_ids: set[str]) -> bool:
        stale = [pid for pid in list(self._plugin_tools) if pid not in active_plugin_ids]
        changed = False
        for pid in stale:
            names = self._plugin_tools.pop(pid, [])
            self._disabled_plugins.discard(pid)
            for name in names:
                self._tools.pop(name, None)
            if names:
                changed = True
        if changed:
            self._notify_list_changed()
        return changed

    def set_plugin_enabled(self, plugin_id: str, enabled: bool) -> bool:
        was_disabled = plugin_id in self._disabled_plugins
        if enabled:
            self._disabled_plugins.discard(plugin_id)
        else:
            self._disabled_plugins.add(plugin_id)
        if was_disabled != (plugin_id in self._disabled_plugins):
            self._notify_list_changed()
            return True
        return False

    def set_plugins_off(self, plugin_ids: Iterable[str]) -> None:
        """Exactly these plugins are switched off: their tools are gone until they are on again."""
        off = set(plugin_ids)
        for plugin_id in off | self._disabled_plugins:
            self.set_plugin_enabled(plugin_id, plugin_id not in off)

    def is_plugin_enabled(self, plugin_id: str) -> bool:
        return plugin_id not in self._disabled_plugins

    def get_tool(self, wire_name: str) -> RegisteredPluginTool | None:
        tool = self._tools.get(wire_name)
        if tool is None or not self.is_plugin_enabled(tool.plugin_id):
            return None
        return tool

    def hub_compatibility_issues(self) -> list[dict[str, str]]:
        """Registered tools that cannot be published to the Nexus MCP Hub, with the reason."""
        return [
            {"pluginId": tool.plugin_id, "toolId": tool.tool_id, "issue": tool.hub_issue}
            for _name, tool in sorted(self._tools.items())
            if tool.hub_issue is not None
        ]

    def provider_catalogs(self) -> dict[str, ProviderCatalogSnapshot]:
        """Return enabled registered tools grouped by client-neutral provider id."""
        grouped: dict[str, list[RegisteredPluginTool]] = {}
        for wire_name in sorted(self._tools):
            tool = self._tools[wire_name]
            if not self.is_plugin_enabled(tool.plugin_id):
                continue
            grouped.setdefault(tool.namespace, []).append(tool)

        snapshots: dict[str, ProviderCatalogSnapshot] = {}
        for provider_id in sorted(grouped):
            tools = tuple(sorted(grouped[provider_id], key=lambda item: item.tool_id))
            first = tools[0]
            display_name = (first.plugin_name or provider_id).strip() or provider_id
            version = (first.plugin_version or "").strip() or None
            snapshots[provider_id] = ProviderCatalogSnapshot(
                provider_id=provider_id,
                display_name=display_name,
                version=version,
                tools=tools,
            )
        return snapshots

    def list_tools(
        self,
        *,
        caller: PluginToolCaller | None = None,
        filter_denied: bool = False,
        plugin_id: str | None = None,
    ) -> list[dict[str, Any]]:
        verified = caller.validated() if caller is not None else None
        out: list[dict[str, Any]] = []
        for wire_name in sorted(self._tools):
            tool = self._tools[wire_name]
            if not self.is_plugin_enabled(tool.plugin_id):
                continue
            if plugin_id is not None and tool.plugin_id != plugin_id:
                continue
            evaluation_dict: dict[str, Any] | None = None
            focus_dict: dict[str, Any] | None = None
            if verified is not None:
                evaluation = self.permissions.evaluate(
                    verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=tool.resource_scope,
                )
                focus = self.permissions.evaluate_focus(
                    verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                )
                if filter_denied and (evaluation.decision != "allow" or not focus.visible):
                    continue
                evaluation_dict = evaluation.to_dict()
                focus_dict = focus.to_dict()
            out.append(tool.descriptor(evaluation=evaluation_dict, focus=focus_dict))
        return out

    async def evaluate_call(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None,
        caller: PluginToolCaller,
    ) -> dict[str, Any]:
        verified = caller.validated()
        tool = self.get_tool(tool_name)
        if tool is None:
            raise ToolNotFoundError(tool_name)
        args = {} if arguments is None else arguments
        if type(args) is not dict:
            raise ToolInvalidInputError("arguments must be a JSON object")
        try:
            validate_value(tool.input_schema, args)
        except ValueError as err:
            raise ToolInvalidInputError(str(err)) from err

        access = self.permissions.evaluate(
            verified,
            plugin_id=tool.plugin_id,
            tool_name=tool.wire_name,
            effect=tool.effect,
            resource_scope=tool.resource_scope,
        )
        focus = self.permissions.evaluate_focus(
            verified,
            plugin_id=tool.plugin_id,
            tool_name=tool.wire_name,
        )
        if access.decision != "allow":
            return {
                "tool": tool.wire_name,
                "pluginId": tool.plugin_id,
                "effect": tool.effect,
                "resourceScopes": [tool.resource_scope],
                **access.to_dict(),
                "focus": focus.to_dict(),
                "resourceScope": tool.resource_scope,
            }

        auth = await self._resolve_authorization(tool, args, verified)
        scopes = list(auth.scopes)
        primary_scope = scopes[0]
        resolved_eval = self.permissions.evaluate(
            verified,
            plugin_id=tool.plugin_id,
            tool_name=tool.wire_name,
            effect=tool.effect,
            resource_scope=primary_scope,
        )
        return {
            "tool": tool.wire_name,
            "pluginId": tool.plugin_id,
            "effect": tool.effect,
            "resourceScopes": scopes,
            **resolved_eval.to_dict(),
            "focus": focus.to_dict(),
            "resourceScope": primary_scope,
        }

    async def _resolve_authorization(
        self,
        tool: RegisteredPluginTool,
        arguments: dict[str, Any],
        caller: PluginToolCaller,
    ) -> ResolvedToolAuthorization:
        if tool.scope_resolver is not None:
            resolved = tool.scope_resolver(arguments, caller)
            if inspect.isawaitable(resolved):
                resolved = await resolved
            fence: dict[str, Any] = {}
            if isinstance(resolved, ResolvedToolAuthorization):
                raw_scopes = list(resolved.scopes)
                fence = dict(resolved.fence)
            elif isinstance(resolved, str):
                raw_scopes = [resolved]
            elif isinstance(resolved, (list, tuple)):
                raw_scopes = list(resolved)
            else:
                raw_scopes = []
            if not raw_scopes:
                raise ToolInvalidInputError("resolved tool resourceScope is empty")
            scopes: list[str] = []
            for scope in raw_scopes:
                if not isinstance(scope, str) or not scope.startswith(f"mcp:{tool.namespace}/"):
                    raise ToolInvalidInputError("resolved tool resourceScope is outside plugin namespace")
                if scope not in scopes:
                    scopes.append(scope)
            return ResolvedToolAuthorization(scopes=tuple(scopes), fence=fence)
        return ResolvedToolAuthorization(
            scopes=(_resolve_scope_template(tool.resource_scope, arguments, caller),),
            fence={},
        )

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None,
        caller: PluginToolCaller,
        *,
        app_handle: Any = None,
        timeout_ms_override: int | None = None,
        deadline_at_ms: int | None = None,
        now_ms: Callable[[], int] | None = None,
    ) -> dict[str, Any]:
        started = time.monotonic()
        verified = caller.validated()
        tool = self.get_tool(tool_name)
        if tool is None:
            raise ToolNotFoundError(tool_name)
        args = {} if arguments is None else arguments
        if type(args) is not dict:
            raise ToolInvalidInputError("arguments must be a JSON object")
        try:
            validate_value(tool.input_schema, args)
        except ValueError as err:
            raise ToolInvalidInputError(str(err)) from err

        # Dispatch authority check (remote refusal runs before any board reads
        # or mutations; local callers run directly even when hidden from focus).
        access = self.permissions.evaluate(
            verified,
            plugin_id=tool.plugin_id,
            tool_name=tool.wire_name,
            effect=tool.effect,
            resource_scope=tool.resource_scope,
        )
        if access.decision != "allow":
            elapsed_ms = int((time.monotonic() - started) * 1000)
            self.permissions.record_audit(
                caller=verified,
                plugin_id=tool.plugin_id,
                tool_name=tool.wire_name,
                effect=tool.effect,
                resource_scope=tool.resource_scope,
                decision="deny",
                ok=False,
                duration_ms=elapsed_ms,
                error_code="permission_denied",
            )
            raise ToolPermissionDeniedError(
                f"agent {verified.name!r} is denied {tool.wire_name} ({tool.resource_scope}): {access.reason}",
                resource_scope=tool.resource_scope,
            )

        effective_timeout_ms = tool.timeout_ms
        if timeout_ms_override is not None:
            effective_timeout_ms = min(tool.timeout_ms, max(1, int(timeout_ms_override)))
        call_deadline_mono = started + (effective_timeout_ms / 1000.0)

        def _remaining_budget_sec() -> float:
            rem_mono = call_deadline_mono - time.monotonic()
            if deadline_at_ms is not None:
                current_ms = int(now_ms()) if now_ms is not None else int(time.time() * 1000)
                rem_wall = (deadline_at_ms - current_ms) / 1000.0
                return min(rem_mono, rem_wall)
            return rem_mono

        def _fail_timeout(scope_for_audit: str, cause: BaseException | None = None) -> None:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            self.permissions.record_audit(
                caller=verified,
                plugin_id=tool.plugin_id,
                tool_name=tool.wire_name,
                effect=tool.effect,
                resource_scope=scope_for_audit,
                decision="allow",
                ok=False,
                duration_ms=elapsed_ms,
                error_code="timeout",
            )
            if cause is not None:
                raise ToolTimeoutError(tool.wire_name, effective_timeout_ms) from cause
            raise ToolTimeoutError(tool.wire_name, effective_timeout_ms)

        # Include scope resolution inside the overall timeout/deadline budget.
        scope_budget_sec = _remaining_budget_sec()
        if scope_budget_sec <= 0:
            _fail_timeout(tool.resource_scope)
        try:
            auth = await asyncio.wait_for(
                self._resolve_authorization(tool, args, verified),
                timeout=scope_budget_sec,
            )
        except asyncio.TimeoutError as err:
            _fail_timeout(tool.resource_scope, err)

        scopes = list(auth.scopes)
        resolved_scope = ", ".join(scopes) if len(scopes) > 1 else scopes[0]
        effective_decision = "allow"

        # Re-check remaining budget at actual handler entry so a deadline that
        # expired during scope resolution never starts the tool handler.
        handler_budget_sec = _remaining_budget_sec()
        if handler_budget_sec <= 0:
            _fail_timeout(resolved_scope)

        fence_token = _CURRENT_TOOL_FENCE.set(auth.fence)
        try:
            call_result = tool.handler(dict(args), verified, app_handle)
            if inspect.isawaitable(call_result):
                call_result = await asyncio.wait_for(call_result, timeout=handler_budget_sec)
        except asyncio.TimeoutError as err:
            _fail_timeout(resolved_scope, err)
        except PluginToolError as err:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            self.permissions.record_audit(
                caller=verified,
                plugin_id=tool.plugin_id,
                tool_name=tool.wire_name,
                effect=tool.effect,
                resource_scope=resolved_scope,
                decision=effective_decision,
                ok=False,
                duration_ms=elapsed_ms,
                error_code=err.error_code,
            )
            raise
        except Exception as err:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            self.permissions.record_audit(
                caller=verified,
                plugin_id=tool.plugin_id,
                tool_name=tool.wire_name,
                effect=tool.effect,
                resource_scope=resolved_scope,
                decision=effective_decision,
                ok=False,
                duration_ms=elapsed_ms,
                error_code="handler_error",
            )
            raise PluginToolError(-32000, "handler_error", str(err)) from err
        finally:
            _CURRENT_TOOL_FENCE.reset(fence_token)

        structured = to_jsonable(call_result)
        if tool.output_schema is not None:
            try:
                validate_value(tool.output_schema, structured)
            except ValueError as err:
                elapsed_ms = int((time.monotonic() - started) * 1000)
                self.permissions.record_audit(
                    caller=verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=resolved_scope,
                    decision=effective_decision,
                    ok=False,
                    duration_ms=elapsed_ms,
                    error_code="invalid_output",
                )
                raise ToolOutputInvalidError(f"tool {tool.wire_name} returned invalid output: {err}") from err

        encoded_text = json.dumps(structured, ensure_ascii=False, separators=(",", ":"))
        if len(encoded_text.encode("utf-8")) > MAX_TOOL_RESPONSE_BYTES:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            self.permissions.record_audit(
                caller=verified,
                plugin_id=tool.plugin_id,
                tool_name=tool.wire_name,
                effect=tool.effect,
                resource_scope=resolved_scope,
                decision=effective_decision,
                ok=False,
                duration_ms=elapsed_ms,
                error_code="response_too_large",
            )
            raise ToolOutputInvalidError(
                f"tool {tool.wire_name} response exceeded {MAX_TOOL_RESPONSE_BYTES} byte limit"
            )

        elapsed_ms = int((time.monotonic() - started) * 1000)
        self.permissions.record_audit(
            caller=verified,
            plugin_id=tool.plugin_id,
            tool_name=tool.wire_name,
            effect=tool.effect,
            resource_scope=resolved_scope,
            decision=effective_decision,
            ok=True,
            duration_ms=elapsed_ms,
        )
        return {
            "ok": True,
            "tool": tool.wire_name,
            "pluginId": tool.plugin_id,
            "resourceScope": resolved_scope,
            "decision": effective_decision,
            "durationMs": elapsed_ms,
            "structuredContent": structured,
            "text": encoded_text,
        }


_DEFAULT_TOOL_REGISTRY: PluginToolRegistry | None = None


def default_tool_registry() -> PluginToolRegistry:
    global _DEFAULT_TOOL_REGISTRY
    if _DEFAULT_TOOL_REGISTRY is None:
        _DEFAULT_TOOL_REGISTRY = PluginToolRegistry()
    return _DEFAULT_TOOL_REGISTRY


def set_default_tool_registry(registry: PluginToolRegistry | None) -> None:
    global _DEFAULT_TOOL_REGISTRY
    _DEFAULT_TOOL_REGISTRY = registry
