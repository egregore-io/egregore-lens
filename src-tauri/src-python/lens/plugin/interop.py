"""Host-authoritative, bounded plugin operation broker.

Trusted in-process extensions, not an OS sandbox. Leases prevent accidental
renderer-selected identity; bootstrap and management stay kernel-private.
Timeout/cancel after dispatch means outcome unknown: never automatically retry.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import hashlib
import inspect
import json
import math
from pathlib import Path
import secrets
import threading
import time
from typing import Any, Callable

from lens.plugin.generated_schema import PluginManifest, schema_violation_for_raw
from lens.plugin.interop_schema import validate_value
from lens.plugin.interop_store import InteropStore
from lens.plugin.interop_transport import is_exact_host_reply, is_exact_operation_value


class InteropError(RuntimeError):
    def __init__(self, code: str, *, outcome_unknown: bool = False):
        self.code = code
        self.outcome_unknown = outcome_unknown
        super().__init__(code)


def _json_copy(value: Any, limit: int, code: str = "invalid_input") -> tuple[Any, int]:
    # No custom objects, NaN, non-string keys, prototype aliases, or deep graphs.
    nodes = 0
    def check(item: Any, depth: int = 0) -> None:
        nonlocal nodes
        nodes += 1
        if depth > 24 or nodes > 10000:
            raise InteropError(code)
        if item is None or type(item) in (str, bool, int):
            return
        if type(item) is float and math.isfinite(item):
            return
        if type(item) is list:
            for child in item:
                check(child, depth + 1)
            return
        if type(item) is dict:
            for key, child in item.items():
                if type(key) is not str or key in ("__proto__", "prototype", "constructor"):
                    raise InteropError(code)
                check(child, depth + 1)
            return
        raise InteropError(code)
    try:
        check(value)
        encoded = json.dumps(value, allow_nan=False, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        if len(encoded) > limit:
            raise InteropError("payload_too_large")
        return json.loads(encoded), len(encoded)
    except (ValueError, OverflowError, RecursionError, UnicodeError) as err:
        raise InteropError(code) from err


@dataclass
class OperationContext:
    invocation_id: str
    caller_id: str
    deadline: float
    cancelled: threading.Event = field(default_factory=threading.Event)


@dataclass
class _Installed:
    manifest: dict
    identity: str
    status: str = "inactive"
    caller_lease: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    owner_lease: str = field(default_factory=lambda: secrets.token_urlsafe(32))
    backend: dict = field(default_factory=dict)
    frontend: set = field(default_factory=set)
    frontend_failed: bool = False
    frontend_bound: bool = False


@dataclass
class _Invocation:
    id: str
    caller: str
    provider: str
    caller_identity: str
    provider_identity: str
    request: dict
    operation: dict
    fingerprint: str
    context: OperationContext
    future: asyncio.Future
    reserved_bytes: int
    owner_lease: str
    dispatched: bool = False
    frontend_running: bool = False
    task: asyncio.Task | None = None
    timer: asyncio.TimerHandle | None = None
    error: InteropError | None = None
    consumed: bool = False
    waiting: bool = False


class InteropBroker:
    request_byte_limit = 64 * 1024
    result_byte_limit = 64 * 1024
    aggregate_byte_limit = 2 * 1024 * 1024
    global_limit = 16
    per_caller_limit = 4
    deadline_seconds = 15.0
    installation_limit = 256
    metadata_byte_limit = 192 * 1024

    def __init__(self, path: Path):
        self.store = InteropStore(path)
        self.installed: dict[str, _Installed] = {}
        self.invocations: dict[str, _Invocation] = {}
        self.management_lease = secrets.token_urlsafe(32)

    def install(self, manifest: dict | PluginManifest, installation_key: str) -> None:
        raw = manifest.model_dump(by_alias=True, exclude_none=True) if isinstance(manifest, PluginManifest) else manifest
        raw, _ = _json_copy(raw, 256 * 1024, "invalid_manifest")
        if type(raw.get("id")) is not str or len(raw["id"]) > 128:
            raise InteropError("invalid_manifest")
        if raw.get("id") not in self.installed and len(self.installed) >= self.installation_limit:
            raise InteropError("capacity")
        violation = schema_violation_for_raw(raw.get("id", ""), raw)
        if violation:
            raise InteropError("invalid_manifest")
        try:
            raw = PluginManifest.model_validate(raw).model_dump(by_alias=True, exclude_none=True)
        except ValueError as err:
            raise InteropError("invalid_manifest") from err
        plugin = raw["id"]
        if plugin in self.installed:
            self.set_unavailable(plugin, "replaced")
        identity = self.store.install(plugin, installation_key)
        self.installed[plugin] = _Installed(raw, identity)
        self._prune_grants()

    def _prune_grants(self) -> None:
        fingerprints = {}
        for caller in self.installed:
            for provider, item in self.installed.items():
                for contract in item.manifest.get("interop", {}).get("exports", []):
                    for operation in contract["operations"]:
                        req = {"pluginId": provider, "contract": contract["contractId"],
                               "version": contract["majorVersion"], "operation": operation["id"]}
                        try:
                            _, fingerprint, key = self._resolve(caller, req)
                            fingerprints[key] = fingerprint
                        except InteropError:
                            pass
        self.store.prune(fingerprints, {p.identity for p in self.installed.values()})

    def reconcile(self, plugin_ids: set[str]) -> None:
        for plugin in set(self.installed) - plugin_ids:
            self.retire(plugin)
        self.store.reconcile(plugin_ids)

    def grant_bundled_manifest_defaults(self, bundled_ids: set[str]) -> None:
        """Auto-grant manifest-declared interop between bundled plugins (T-1845).

        Re-derived from installed manifests on every startup/upgrade so bundled
        first-party plugins (e.g. lens.video -> lens.nexus) work immediately
        without a manual Review access wall. Explicit user deny/revoke decisions
        are preserved and never overwritten.
        """
        candidates = [pid for pid in bundled_ids if pid in self.installed]
        for caller in candidates:
            for provider in candidates:
                if caller == provider:
                    continue
                item = self.installed[provider]
                for export in item.manifest.get("interop", {}).get("exports", []):
                    for op in export["operations"]:
                        req = {
                            "pluginId": provider,
                            "contract": export["contractId"],
                            "version": export["majorVersion"],
                            "operation": op["id"],
                        }
                        try:
                            _, fingerprint, key = self._resolve(caller, req)
                        except InteropError:
                            continue
                        if self.store.decision(key, fingerprint) == "pending":
                            self.store.decision(key, fingerprint, "allow")

    def _installed(self, plugin: str) -> _Installed:
        item = self.installed.get(plugin)
        if item is None:
            raise InteropError("unavailable")
        return item

    def _lease(self, token: str, role: str) -> str:
        if type(token) is not str or not token.isascii():
            raise InteropError("invalid_lease")
        for plugin, item in self.installed.items():
            if secrets.compare_digest(getattr(item, role + "_lease"), token):
                return plugin
        raise InteropError("invalid_lease")

    def require_management(self, token: str) -> None:
        if type(token) is not str or not token.isascii() or not secrets.compare_digest(self.management_lease, token):
            raise InteropError("invalid_lease")

    def bootstrap(self) -> dict:
        """Kernel only: never hand this record to a plugin context."""
        return {"managementLease": self.management_lease, "plugins": {
            plugin: {"callerLease": item.caller_lease, "ownerLease": item.owner_lease}
            for plugin, item in self.installed.items()}}

    def catalog(self) -> list[dict]:
        return [{"pluginId": plugin, "name": item.manifest["name"][:1024], "version": item.manifest["version"][:128],
                 "installationId": item.identity,
                 "status": "failed" if item.status == "inactive" and item.frontend_failed else item.status,
                 "discoveryDecision": self.store.discovery(item.identity),
                 "exports": item.manifest.get("interop", {}).get("exports", []),
                 "dependencies": item.manifest.get("interop", {}).get("dependencies", [])}
                for plugin, item in sorted(self.installed.items())]

    def _page(self, rows: list[dict], cursor: str | None) -> dict:
        if cursor is not None and (not cursor.isascii() or not cursor.isdigit() or len(cursor) > 8):
            raise InteropError("invalid_cursor")
        start = int(cursor or "0")
        if start > len(rows):
            raise InteropError("invalid_cursor")
        items, size = [], 64
        for row in rows[start:]:
            row_size = len(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8")) + 1
            if size + row_size > self.metadata_byte_limit:
                if not items:
                    raise InteropError("metadata_too_large")
                break
            size += row_size
            items.append(row)
        next_index = start + len(items)
        return json.loads(json.dumps({"items": items, "nextCursor": str(next_index) if next_index < len(rows) else None}))

    def catalog_page(self, cursor: str | None, public: bool = False) -> dict:
        rows = self.catalog()
        if public:
            rows = [{key: value for key, value in row.items() if key != "discoveryDecision"} for row in rows]
        return self._page(rows, cursor)

    def set_discovery(self, caller: str, decision: str) -> None:
        self._decision(decision)
        self.store.discovery(self._installed(caller).identity, decision)

    def list_plugins(self, caller_lease: str) -> list[dict]:
        caller = self._installed(self._lease(caller_lease, "caller"))
        if caller.status != "active":
            raise InteropError("unavailable")
        if "plugins:discover" not in caller.manifest["capabilities"]:
            raise InteropError("missing_capability")
        if self.store.discovery(caller.identity) != "allow":
            raise InteropError("discovery_denied")
        # Fresh JSON: callers cannot mutate authority through returned references.
        return [{key: value for key, value in row.items() if key != "discoveryDecision"}
                for row in json.loads(json.dumps(self.catalog()))]

    def _operation(self, provider: str, contract: str, version: int, operation: str) -> dict:
        for export in self._installed(provider).manifest.get("interop", {}).get("exports", []):
            if export["contractId"] == contract and export["majorVersion"] == version:
                for op in export["operations"]:
                    if op["id"] == operation:
                        return op
        raise InteropError("undeclared")

    def _resolve(self, caller: str, request: dict) -> tuple[dict, str, tuple]:
        source, target = self._installed(caller), self._installed(request["pluginId"])
        op = self._operation(request["pluginId"], request["contract"], request["version"], request["operation"])
        deps = source.manifest.get("interop", {}).get("dependencies", [])
        dep = next((dep for dep in deps if dep["contractId"] == request["contract"]
                    and dep["majorVersion"] == request["version"] and request["operation"] in dep["operations"]
                    and (dep.get("pluginId") == request["pluginId"] or dep.get("provider") == "select")), None)
        if dep is None:
            raise InteropError("undeclared")
        # Fingerprint the consumed operation, not plugin version or unrelated exports.
        access = {key: op[key] for key in ("id", "effect", "permission", "inputSchema", "outputSchema", "handler")}
        consumption = {key: value for key, value in dep.items() if key != "operations"}
        fingerprint = hashlib.sha256(json.dumps([access, consumption], sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        key = (source.identity, target.identity, request["contract"], request["version"], request["operation"])
        return op, fingerprint, key

    @staticmethod
    def _decision(decision: str) -> None:
        if decision not in ("allow", "deny", "revoke"):
            raise InteropError("invalid_decision")

    def set_decision(self, caller: str, provider: str, contract: str, version: int, operation: str, decision: str) -> None:
        self._decision(decision)
        req = {"pluginId": provider, "contract": contract, "version": version, "operation": operation}
        _, fingerprint, key = self._resolve(caller, req)
        self.store.decision(key, fingerprint, decision)
        if decision != "allow":
            for invocation in list(self.invocations.values()):
                if invocation.caller == caller and invocation.provider == provider and all(invocation.request[k] == req[k] for k in req):
                    self._fail(invocation, "revoked")

    def set_contract_decision(self, caller: str, provider: str, contract: str, version: int, decision: str) -> None:
        self._decision(decision)
        for export in self._installed(provider).manifest.get("interop", {}).get("exports", []):
            if export["contractId"] == contract and export["majorVersion"] == version:
                for op in export["operations"]:
                    try:
                        self._resolve(caller, {"pluginId": provider, "contract": contract, "version": version, "operation": op["id"]})
                    except InteropError:
                        continue
                    self.set_decision(caller, provider, contract, version, op["id"], decision)

    def decisions(self, caller: str, provider: str) -> list[dict]:
        """Pair page projection: only interfaces/operations this caller consumes."""
        result = []
        for export in self._installed(provider).manifest.get("interop", {}).get("exports", []):
            for op in export["operations"]:
                req = {"pluginId": provider, "contract": export["contractId"], "version": export["majorVersion"], "operation": op["id"]}
                try:
                    _, fingerprint, key = self._resolve(caller, req)
                except InteropError:
                    continue
                result.append({**req, "decision": self.store.decision(key, fingerprint)})
        return result

    def decisions_page(self, caller: str, provider: str, cursor: str | None) -> dict:
        return self._page(self.decisions(caller, provider), cursor)

    def bind_backend(self, provider: str, contract: str, version: int, operation: str, fn: Callable) -> None:
        item = self._installed(provider)
        op = self._operation(provider, contract, version, operation)
        key = (contract, version, operation)
        if op["handler"] != "backend" or not callable(fn) or key in item.backend:
            raise InteropError("invalid_binding")
        item.backend[key] = fn

    def bind_frontend(self, provider: str, operations: list[tuple[str, int, str]]) -> None:
        item = self._installed(provider)
        expected = {(ex["contractId"], ex["majorVersion"], op["id"])
                    for ex in item.manifest.get("interop", {}).get("exports", [])
                    for op in ex["operations"] if op["handler"] == "frontend"}
        if len(operations) != len(set(operations)) or set(operations) != expected:
            raise InteropError("registration_gap")
        item.frontend = set(operations)
        item.frontend_bound = True

    def activate(self, provider: str) -> None:
        item = self._installed(provider)
        if item.status in ("failed", "disabled", "replaced", "retired"):
            raise InteropError("unavailable")
        if item.frontend_failed and not item.frontend_bound:
            raise InteropError("registration_gap")
        for ex in item.manifest.get("interop", {}).get("exports", []):
            for op in ex["operations"]:
                key = (ex["contractId"], ex["majorVersion"], op["id"])
                if key not in (item.backend if op["handler"] == "backend" else item.frontend):
                    raise InteropError("registration_gap")
        item.status = "active"
        item.frontend_failed = False

    def check_backend_bindings(self, provider: str) -> None:
        item = self._installed(provider)
        for ex in item.manifest.get("interop", {}).get("exports", []):
            for op in ex["operations"]:
                if op["handler"] == "backend" and (ex["contractId"], ex["majorVersion"], op["id"]) not in item.backend:
                    raise InteropError("registration_gap")

    def set_unavailable(self, plugin: str, status: str = "inactive") -> None:
        item = self._installed(plugin)
        # A renderer closing its frontend must not erase host registration or
        # installation failure/disablement and thereby reopen activation.
        if status != "inactive" or item.status not in ("failed", "disabled", "replaced", "retired"):
            item.status = status
        for invocation in list(self.invocations.values()):
            if plugin in (invocation.caller, invocation.provider):
                self._fail(invocation, "retired")

    def deactivate_frontend(self, plugin: str, *, failed: bool = False) -> None:
        item = self._installed(plugin)
        if failed:
            item.frontend_failed = True
            item.frontend_bound = False
            item.frontend.clear()
        self.set_unavailable(plugin)

    def retire(self, plugin: str) -> None:
        if plugin in self.installed:
            self.set_unavailable(plugin, "retired")
            del self.installed[plugin]
        self.store.retire(plugin)

    def _authorize(self, caller: str, request: dict) -> tuple[dict, str]:
        source, target = self._installed(caller), self._installed(request["pluginId"])
        if source.status != "active" or target.status != "active":
            raise InteropError("unavailable")
        if "plugins:invoke" not in source.manifest["capabilities"]:
            raise InteropError("missing_capability")
        op, fingerprint, key = self._resolve(caller, request)
        if self.store.decision(key, fingerprint) != "allow":
            raise InteropError("denied")
        return op, fingerprint

    def _recheck(self, invocation: _Invocation) -> None:
        if invocation.error:
            raise invocation.error
        if time.monotonic() >= invocation.context.deadline:
            self._fail(invocation, "timeout")
            raise invocation.error
        if (self._installed(invocation.caller).identity != invocation.caller_identity
                or self._installed(invocation.provider).identity != invocation.provider_identity):
            raise InteropError("retired", outcome_unknown=invocation.dispatched)
        _, fingerprint = self._authorize(invocation.caller, invocation.request)
        if fingerprint != invocation.fingerprint:
            raise InteropError("revoked", outcome_unknown=invocation.dispatched)

    def begin(self, caller_lease: str, request: dict) -> str:
        caller = self._lease(caller_lease, "caller")
        if type(request) is not dict or set(request) != {"pluginId", "contract", "version", "operation", "args"}:
            raise InteropError("invalid_request")
        if any(type(request[k]) is not str or len(request[k]) > 128 for k in ("pluginId", "contract", "operation")) or type(request["version"]) is not int or request["version"] < 1:
            raise InteropError("invalid_request")
        op, fingerprint = self._authorize(caller, request)
        args, size = _json_copy(request["args"], self.request_byte_limit)
        try:
            validate_value(op["inputSchema"], args)
        except ValueError as err:
            raise InteropError("invalid_input") from err
        if not is_exact_operation_value(args):
            raise InteropError("transport_limit")
        reserved = size + self.result_byte_limit
        if (len(self.invocations) >= self.global_limit
                or sum(v.caller == caller for v in self.invocations.values()) >= self.per_caller_limit
                or sum(v.reserved_bytes for v in self.invocations.values()) + reserved > self.aggregate_byte_limit):
            raise InteropError("capacity")
        invocation_id = secrets.token_urlsafe(32)
        # Admission must not schedule work whose handle cannot be delivered.
        # Use the actual token and handler, not only the operation payload.
        if not is_exact_host_reply({"ok": True, "value": {"invocationId": invocation_id, "handler": op["handler"]}}):
            raise InteropError("transport_limit")
        loop = asyncio.get_running_loop()
        ctx = OperationContext(invocation_id, caller, time.monotonic() + self.deadline_seconds)
        invocation = _Invocation(invocation_id, caller, request["pluginId"], self._installed(caller).identity,
            self._installed(request["pluginId"]).identity, {**request, "args": args}, op, fingerprint,
            ctx, loop.create_future(), reserved, self._installed(request["pluginId"]).owner_lease)
        self.invocations[invocation_id] = invocation
        invocation.timer = loop.call_later(self.deadline_seconds, self._expire, invocation)
        if op["handler"] == "backend":
            invocation.task = loop.create_task(self._run_backend(invocation))
        return invocation_id

    async def _run_backend(self, invocation: _Invocation) -> None:
        try:
            self._recheck(invocation)
            req = invocation.request
            fn = self._installed(invocation.provider).backend[(req["contract"], req["version"], req["operation"])]
            invocation.dispatched = True
            if inspect.iscoroutinefunction(fn):
                value = await fn(req["args"], invocation.context)
            else:
                # Keep task/capacity until thread actually returns; no force-join claim.
                def call_sync():
                    # The shared executor may queue work. All authority changes
                    # synchronously signal this invocation before a queued fn
                    # may start; SQLite stays on the host event-loop thread.
                    if invocation.context.cancelled.is_set():
                        raise InteropError("cancelled")
                    if time.monotonic() >= invocation.context.deadline:
                        raise InteropError("timeout")
                    return fn(req["args"], invocation.context)
                value = await asyncio.to_thread(call_sync)
                if inspect.isawaitable(value):
                    value = await value
            self._complete(invocation, value)
        except InteropError as err:
            self._fail(invocation, err.code)
        except asyncio.CancelledError:
            self._fail(invocation, "cancelled")
        except Exception:
            self._fail(invocation, "handler_failed")
        finally:
            invocation.task = None
            if invocation.consumed or time.monotonic() >= invocation.context.deadline:
                self._drop(invocation)

    def _get(self, invocation_id: str) -> _Invocation:
        invocation = self.invocations.get(invocation_id)
        if invocation is None:
            raise InteropError("unknown_invocation")
        return invocation

    def _owner(self, owner_lease: str, invocation: _Invocation) -> None:
        # Retired owner may settle/status only its existing work. Dispatch still
        # rechecks live activation/grants; no lease enables a fresh invocation.
        if type(owner_lease) is not str or not owner_lease.isascii() or not secrets.compare_digest(owner_lease, invocation.owner_lease):
            raise InteropError("wrong_owner")

    def dispatch_frontend(self, owner_lease: str, invocation_id: str) -> dict:
        invocation = self._get(invocation_id)
        self._owner(owner_lease, invocation)
        self._recheck(invocation)
        if invocation.operation["handler"] != "frontend" or invocation.dispatched:
            raise InteropError("already_dispatched")
        payload = json.loads(json.dumps({**invocation.request, "callerPluginId": invocation.caller,
            "deadlineMs": max(0, int((invocation.context.deadline - time.monotonic()) * 1000))}))
        if not is_exact_host_reply({"ok": True, "value": payload}):
            self._fail(invocation, "transport_limit")
            raise invocation.error
        # Ownership/capacity changes only after the complete dispatch envelope
        # can be delivered. Otherwise no frontend handler could settle the slot.
        invocation.dispatched = True
        invocation.frontend_running = True
        return payload

    def complete_frontend(self, owner_lease: str, invocation_id: str, value: Any, failed: bool = False) -> None:
        invocation = self._get(invocation_id)
        self._owner(owner_lease, invocation)
        if invocation.operation["handler"] != "frontend" or not invocation.frontend_running:
            raise InteropError("invalid_completion")
        # Completion also acknowledges actual handler settlement, even after a
        # revoke/timeout. Only this releases capacity for dispatched JS work.
        invocation.frontend_running = False
        try:
            if failed:
                self._recheck(invocation)
                self._fail(invocation, "handler_failed")
            else:
                self._complete(invocation, value)
        except InteropError as err:
            self._fail(invocation, err.code)
            raise
        finally:
            if invocation.consumed or time.monotonic() >= invocation.context.deadline:
                self._drop(invocation)

    def _complete(self, invocation: _Invocation, value: Any) -> None:
        self._recheck(invocation)
        result, _ = _json_copy(value, self.result_byte_limit, "invalid_output")
        try:
            validate_value(invocation.operation["outputSchema"], result)
        except ValueError as err:
            raise InteropError("invalid_output") from err
        if not is_exact_operation_value(result):
            raise InteropError("transport_limit")
        if not invocation.future.done():
            invocation.future.set_result(result)

    async def result(self, caller_lease: str, invocation_id: str) -> Any:
        invocation = self._get(invocation_id)
        if self._lease(caller_lease, "caller") != invocation.caller:
            raise InteropError("wrong_owner")
        if invocation.consumed:
            raise InteropError("unknown_invocation")
        if invocation.waiting:
            raise InteropError("already_waiting")
        invocation.waiting = True
        try:
            await asyncio.shield(invocation.future)
            self._recheck(invocation)
            return invocation.future.result()
        except asyncio.CancelledError:
            self._fail(invocation, "cancelled")
            raise
        finally:
            invocation.consumed = True
            if invocation.task is None and not invocation.frontend_running:
                self._drop(invocation)

    def poll_result(self, caller_lease: str, invocation_id: str) -> dict:
        """Nonblocking host wire: never occupy an IPC worker awaiting a handler."""
        invocation = self._get(invocation_id)
        if self._lease(caller_lease, "caller") != invocation.caller:
            raise InteropError("wrong_owner")
        if invocation.consumed:
            raise InteropError("unknown_invocation")
        if invocation.waiting:
            raise InteropError("already_waiting")
        try:
            self._recheck(invocation)
            if not invocation.future.done():
                return {"state": "pending", "retryAfterMs": 50}
            invocation.consumed = True
            return {"state": "completed", "value": invocation.future.result()}
        except InteropError:
            invocation.consumed = True
            raise
        finally:
            if invocation.consumed and invocation.task is None and not invocation.frontend_running:
                self._drop(invocation)

    async def invoke(self, caller_lease: str, request: dict) -> Any:
        return await self.result(caller_lease, self.begin(caller_lease, request))

    def cancel(self, caller_lease: str, invocation_id: str) -> None:
        invocation = self._get(invocation_id)
        if self._lease(caller_lease, "caller") != invocation.caller:
            raise InteropError("wrong_owner")
        self._fail(invocation, "cancelled")

    def status(self, owner_lease: str, invocation_id: str) -> dict:
        invocation = self._get(invocation_id)
        self._owner(owner_lease, invocation)
        return {"cancelled": invocation.context.cancelled.is_set()}

    def _fail(self, invocation: _Invocation, code: str) -> None:
        if invocation.error is None:
            invocation.error = InteropError(code, outcome_unknown=invocation.dispatched)
        invocation.context.cancelled.set()
        if not invocation.future.done():
            # Store error as data, not Future exception: no unobserved errors
            # when a renderer disappears without asking for its result.
            invocation.future.set_result(None)

    def _expire(self, invocation: _Invocation) -> None:
        self._fail(invocation, "timeout")
        # Existing result waiters retain the record itself. New late lookups fail.
        if invocation.task is None and not invocation.frontend_running:
            self._drop(invocation)

    def _drop(self, invocation: _Invocation) -> None:
        if invocation.timer:
            invocation.timer.cancel()
        self.invocations.pop(invocation.id, None)

    def close(self) -> None:
        for invocation in list(self.invocations.values()):
            self._fail(invocation, "retired")
            if invocation.timer:
                invocation.timer.cancel()
        self.store.close()
