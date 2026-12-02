"""Lens Plugin Tool Registry — manifest-driven MCP tool host (T-781).

Scans validated ``contributes.agentTools`` from enabled plugins, derives
unforgeable wire names (``<namespace>__<id>``), validates inputs/outputs
against the strict manifest schemas, resolves exact ACL resource scopes,
enforces per-agent permissions and the Lens approval flow, injects trusted
caller identity (never from LLM arguments), enforces ``timeoutMs`` and the
256 KiB response size ceiling, and appends audit records.
"""

from __future__ import annotations

import asyncio
import contextvars
import inspect
import json
import os
import re
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Awaitable, Callable, Literal

from lens.json_safety import to_jsonable
from lens.plugin.gate import PluginGateError
from lens.plugin.generated_schema import (
    AgentToolContribution,
    PluginManifest,
    agent_tool_wire_name,
)
from lens.plugin.interop_schema import validate_value
from lens.plugin.tool_permissions import (
    PluginToolApprovalBroker,
    PluginToolCaller,
    PluginToolPermissionStore,
    ToolEffect,
)

MAX_TOOL_RESPONSE_BYTES = 256 * 1024
_SCOPE_PLACEHOLDER_RE = re.compile(r"\{([a-zA-Z0-9_]+)\}")
_SAFE_SCOPE_SEG_RE = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")

@dataclass(frozen=True)
class ResolvedToolAuthorization:
    """Server-captured authorization scopes and execution fence for one call.

    ``scopes`` are the exact ACL resource scopes checked before execution (and
    re-checked after any interactive approval wait). ``fence`` carries
    server-captured row identities and project constraints that the handler
    must enforce inside its write transaction — never trusted from caller args.
    """

    scopes: tuple[str, ...]
    fence: dict[str, Any] = field(default_factory=dict)


_CURRENT_TOOL_FENCE: contextvars.ContextVar[dict[str, Any] | None] = contextvars.ContextVar(
    "lens_plugin_tool_fence",
    default=None,
)


def current_authorization_fence() -> dict[str, Any]:
    """Return a shallow copy of the active server-captured authorization fence."""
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


class ToolTimeoutError(PluginToolError):
    def __init__(self, tool_name: str, timeout_ms: int):
        super().__init__(-32004, "timeout", f"tool {tool_name} timed out after {timeout_ms}ms")


class ToolOutputInvalidError(PluginToolError):
    def __init__(self, message: str):
        super().__init__(-32005, "invalid_output", message)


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

    def mcp_annotations(self) -> dict[str, bool]:
        return {
            "readOnlyHint": self.effect == "read",
            "destructiveHint": self.effect == "destructive",
            "idempotentHint": self.effect == "read",
        }

    def descriptor(self, *, evaluation: dict[str, Any] | None = None) -> dict[str, Any]:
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
        return out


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
        approvals: PluginToolApprovalBroker | None = None,
    ):
        self.permissions = permission_store or PluginToolPermissionStore(_default_permissions_db_path())
        self.approvals = approvals or PluginToolApprovalBroker(self.permissions)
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
            )
            registered_names.append(wire_name)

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

    def is_plugin_enabled(self, plugin_id: str) -> bool:
        return plugin_id not in self._disabled_plugins

    def get_tool(self, wire_name: str) -> RegisteredPluginTool | None:
        tool = self._tools.get(wire_name)
        if tool is None or not self.is_plugin_enabled(tool.plugin_id):
            return None
        return tool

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
            if verified is not None:
                evaluation = self.permissions.evaluate(
                    verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=tool.resource_scope,
                )
                if filter_denied and evaluation.decision == "deny":
                    continue
                evaluation_dict = evaluation.to_dict()
            out.append(tool.descriptor(evaluation=evaluation_dict))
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
        auth = await self._resolve_authorization(tool, args, verified)
        scopes = list(auth.scopes)
        primary_scope, evaluation = self._evaluate_scopes(verified, tool, scopes)
        return {
            "tool": tool.wire_name,
            "pluginId": tool.plugin_id,
            "effect": tool.effect,
            "resourceScopes": scopes,
            **evaluation.to_dict(),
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

    async def _resolve_scopes(
        self,
        tool: RegisteredPluginTool,
        arguments: dict[str, Any],
        caller: PluginToolCaller,
    ) -> list[str]:
        return list((await self._resolve_authorization(tool, arguments, caller)).scopes)

    def _evaluate_scopes(
        self,
        caller: PluginToolCaller,
        tool: RegisteredPluginTool,
        scopes: list[str],
    ) -> tuple[str, Any]:
        evals = [
            (
                scope,
                self.permissions.evaluate(
                    caller,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=scope,
                ),
            )
            for scope in scopes
        ]
        for scope, ev in evals:
            if ev.decision == "deny":
                return scope, ev
        for scope, ev in evals:
            if ev.decision == "ask":
                return scope, ev
        return evals[0]

    async def call_tool(
        self,
        tool_name: str,
        arguments: dict[str, Any] | None,
        caller: PluginToolCaller,
        *,
        app_handle: Any = None,
        permission_mode: Literal["enforce", "evaluate"] = "enforce",
        approval_timeout_s: float = 120.0,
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

        pre_auth = await self._resolve_authorization(tool, args, verified)
        scopes = list(pre_auth.scopes)
        resolved_scope, evaluation = self._evaluate_scopes(verified, tool, scopes)
        effective_decision: str = evaluation.decision
        active_auth = pre_auth

        if evaluation.decision == "deny":
            elapsed_ms = int((time.monotonic() - started) * 1000)
            self.permissions.record_audit(
                caller=verified,
                plugin_id=tool.plugin_id,
                tool_name=tool.wire_name,
                effect=tool.effect,
                resource_scope=resolved_scope,
                decision="deny",
                ok=False,
                duration_ms=elapsed_ms,
                error_code="permission_denied",
            )
            raise ToolPermissionDeniedError(
                f"agent {verified.name!r} is denied {tool.wire_name} ({resolved_scope}): {evaluation.reason}",
                resource_scope=resolved_scope,
            )

        if evaluation.decision == "ask":
            if permission_mode == "evaluate":
                elapsed_ms = int((time.monotonic() - started) * 1000)
                self.permissions.record_audit(
                    caller=verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=resolved_scope,
                    decision="ask",
                    ok=False,
                    duration_ms=elapsed_ms,
                    error_code="approval_required",
                )
                return {
                    "ok": False,
                    "decision": "ask",
                    "errorCode": "approval_required",
                    "error": evaluation.reason,
                    "tool": tool.wire_name,
                    "pluginId": tool.plugin_id,
                    "resourceScope": resolved_scope,
                }
            # Every scope that requires approval must receive an explicit
            # call-specific approval; keep pre-allowed scopes SEPARATE so if an
            # earlier rule is revoked during the wait, revalidation catches it.
            explicitly_approved_scopes: set[str] = set()
            for scope in scopes:
                ev = self.permissions.evaluate(
                    verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=scope,
                )
                if ev.decision == "allow":
                    continue
                if ev.decision == "deny":
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    self.permissions.record_audit(
                        caller=verified,
                        plugin_id=tool.plugin_id,
                        tool_name=tool.wire_name,
                        effect=tool.effect,
                        resource_scope=scope,
                        decision="deny",
                        ok=False,
                        duration_ms=elapsed_ms,
                        error_code="permission_denied",
                    )
                    raise ToolPermissionDeniedError(
                        f"agent {verified.name!r} is denied {tool.wire_name} ({scope}): {ev.reason}",
                        resource_scope=scope,
                    )
                approval = await self.approvals.request_approval(
                    caller=verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    title=tool.title,
                    description=tool.description,
                    effect=tool.effect,
                    resource_scope=scope,
                    arguments=args,
                    app_handle=app_handle,
                    timeout_s=approval_timeout_s,
                )
                if approval.decision != "allow":
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    self.permissions.record_audit(
                        caller=verified,
                        plugin_id=tool.plugin_id,
                        tool_name=tool.wire_name,
                        effect=tool.effect,
                        resource_scope=scope,
                        decision="deny",
                        ok=False,
                        duration_ms=elapsed_ms,
                        error_code="permission_denied",
                    )
                    raise ToolPermissionDeniedError(
                        f"approval denied for {tool.wire_name} ({scope}): {approval.reason}",
                        resource_scope=scope,
                    )
                explicitly_approved_scopes.add(scope)
                effective_decision = f"approved_{approval.remember}"

            # Recheck tool lifetime in case the plugin was disabled/unregistered
            # while awaiting interactive approval.
            if self.get_tool(tool.wire_name) is not tool:
                elapsed_ms = int((time.monotonic() - started) * 1000)
                self.permissions.record_audit(
                    caller=verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=resolved_scope,
                    decision="deny",
                    ok=False,
                    duration_ms=elapsed_ms,
                    error_code="tool_not_found",
                )
                raise ToolNotFoundError(tool.wire_name)

            # Revalidate target identity, scopes, and EVERY scope's current
            # authorization AFTER waiting for approval:
            # - A current deny always wins.
            # - A scope whose earlier rule was revoked during the wait (now ask)
            #   is refused unless it actually received call-specific approval.
            # - Any scope/fence drift (e.g. ticket moved) is refused.
            post_auth = await self._resolve_authorization(tool, args, verified)
            post_scopes = list(post_auth.scopes)
            if post_auth.scopes != pre_auth.scopes or post_auth.fence != pre_auth.fence:
                post_primary = post_scopes[0]
                elapsed_ms = int((time.monotonic() - started) * 1000)
                self.permissions.record_audit(
                    caller=verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=post_primary,
                    decision="deny",
                    ok=False,
                    duration_ms=elapsed_ms,
                    error_code="stale_scope",
                )
                raise ToolPermissionDeniedError(
                    f"target resource scope changed while awaiting approval for {tool.wire_name} ({post_primary})",
                    resource_scope=post_primary,
                )
            for scope in post_scopes:
                post_ev = self.permissions.evaluate(
                    verified,
                    plugin_id=tool.plugin_id,
                    tool_name=tool.wire_name,
                    effect=tool.effect,
                    resource_scope=scope,
                )
                if post_ev.decision == "deny":
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    self.permissions.record_audit(
                        caller=verified,
                        plugin_id=tool.plugin_id,
                        tool_name=tool.wire_name,
                        effect=tool.effect,
                        resource_scope=scope,
                        decision="deny",
                        ok=False,
                        duration_ms=elapsed_ms,
                        error_code="permission_denied",
                    )
                    raise ToolPermissionDeniedError(
                        f"agent {verified.name!r} is denied {tool.wire_name} ({scope}): {post_ev.reason}",
                        resource_scope=scope,
                    )
                if post_ev.decision == "ask" and scope not in explicitly_approved_scopes:
                    elapsed_ms = int((time.monotonic() - started) * 1000)
                    self.permissions.record_audit(
                        caller=verified,
                        plugin_id=tool.plugin_id,
                        tool_name=tool.wire_name,
                        effect=tool.effect,
                        resource_scope=scope,
                        decision="deny",
                        ok=False,
                        duration_ms=elapsed_ms,
                        error_code="permission_denied",
                    )
                    raise ToolPermissionDeniedError(
                        f"authorization for {tool.wire_name} ({scope}) changed while awaiting approval",
                        resource_scope=scope,
                    )
            active_auth = post_auth
            resolved_scope = ", ".join(post_scopes) if len(post_scopes) > 1 else post_scopes[0]

        fence_token = _CURRENT_TOOL_FENCE.set(active_auth.fence)
        try:
            call_result = tool.handler(dict(args), verified, app_handle)
            if inspect.isawaitable(call_result):
                call_result = await asyncio.wait_for(call_result, timeout=tool.timeout_ms / 1000.0)
        except asyncio.TimeoutError as err:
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
                error_code="timeout",
            )
            raise ToolTimeoutError(tool.wire_name, tool.timeout_ms) from err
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
