"""Actual host command door; private kernel management vs scoped plugin calls.

Only bootstrap may return leases. Kernel retains its management lease and
constructs plugin-scoped closures with each caller lease. Plugins never receive
the raw bootstrap, management API, or another plugin's owner/caller lease.
The existing trusted in-process transport is not a hostile-code sandbox.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from lens.plugin.interop import InteropBroker, InteropError
from lens.plugin.interop_transport import is_exact_host_reply
from lens.runtime.command import CommandService, register_command


class Wire(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Management(Wire):
    managementLease: str = Field(max_length=128)


class Catalog(Management):
    cursor: str | None = Field(default=None, max_length=128)


class Discovery(Management):
    callerPluginId: str = Field(max_length=128)
    decision: Literal["allow", "deny", "revoke"]


class Pair(Management):
    callerPluginId: str = Field(max_length=128)
    pluginId: str = Field(max_length=128)


class PairPage(Pair):
    cursor: str | None = Field(default=None, max_length=128)


class Decision(Pair):
    contract: str = Field(max_length=128)
    version: int = Field(ge=1)
    operation: str | None = Field(default=None, max_length=128)
    decision: Literal["allow", "deny", "revoke"]


class Owner(Wire):
    ownerLease: str = Field(max_length=128)


class Deactivate(Owner):
    failed: bool = False


class Binding(Wire):
    contract: str = Field(max_length=128)
    version: int = Field(ge=1)
    operation: str = Field(max_length=128)


class Bind(Owner):
    operations: list[Binding] = Field(max_length=2048)


class Caller(Wire):
    callerLease: str = Field(max_length=128)


class ListPlugins(Caller):
    cursor: str | None = Field(default=None, max_length=128)


class InvokeRequest(Wire):
    pluginId: str = Field(max_length=128)
    contract: str = Field(max_length=128)
    version: int = Field(ge=1)
    operation: str = Field(max_length=128)
    args: Any


class Begin(Caller):
    request: InvokeRequest


class CallerInvocation(Caller):
    invocationId: str = Field(max_length=128)


class OwnerInvocation(Owner):
    invocationId: str = Field(max_length=128)


class Complete(OwnerInvocation):
    value: Any = None
    failed: bool = False


_DEFAULT: InteropBroker | None = None


def default_broker() -> InteropBroker:
    global _DEFAULT
    if _DEFAULT is None:
        root = Path(os.environ.get("LENS_DATA_HOME") or
                    str(Path(os.environ.get("XDG_DATA_HOME", str(Path.home() / ".local/share"))) / "egregore-lens")).expanduser()
        _DEFAULT = InteropBroker(root / "plugin-interop" / "authority.sqlite3")
    return _DEFAULT


def _ok(value: Any = None) -> dict:
    reply = {"ok": True, "value": value}
    if not is_exact_host_reply(reply):
        return _error(InteropError("transport_limit"))
    return reply


def _error(error: InteropError) -> dict:
    return {"ok": False, "error": {"code": error.code, "outcomeUnknown": error.outcome_unknown}}


class InteropService(CommandService):
    name = "plugins"

    def __init__(self, broker: InteropBroker):
        self.broker = broker

    def _call(self, fn, *args):
        try:
            return _ok(fn(*args))
        except InteropError as err:
            return _error(err)

    def _manage(self, body: Management, fn, *args):
        try:
            self.broker.require_management(body.managementLease)
            return _ok(fn(*args))
        except InteropError as err:
            return _error(err)

    @register_command
    async def interop_bootstrap(self) -> dict:
        return _ok(self.broker.bootstrap())

    @register_command
    async def interop_catalog(self, body: Catalog) -> dict:
        return self._manage(body, self.broker.catalog_page, body.cursor)

    @register_command
    async def interop_set_discovery(self, body: Discovery) -> dict:
        return self._manage(body, self.broker.set_discovery, body.callerPluginId, body.decision)

    @register_command
    async def interop_decisions(self, body: PairPage) -> dict:
        return self._manage(body, self.broker.decisions_page, body.callerPluginId, body.pluginId, body.cursor)

    @register_command
    async def interop_set_decision(self, body: Decision) -> dict:
        fn = self.broker.set_decision if body.operation is not None else self.broker.set_contract_decision
        args = [body.callerPluginId, body.pluginId, body.contract, body.version]
        if body.operation is not None:
            args.append(body.operation)
        return self._manage(body, fn, *args, body.decision)

    @register_command
    async def interop_bind_frontend(self, body: Bind) -> dict:
        try:
            plugin = self.broker._lease(body.ownerLease, "owner")
            self.broker.bind_frontend(plugin, [(op.contract, op.version, op.operation) for op in body.operations])
            return _ok()
        except InteropError as err:
            return _error(err)

    @register_command
    async def interop_activate(self, body: Owner) -> dict:
        try:
            self.broker.activate(self.broker._lease(body.ownerLease, "owner"))
            return _ok()
        except InteropError as err:
            return _error(err)

    @register_command
    async def interop_deactivate(self, body: Deactivate) -> dict:
        try:
            self.broker.deactivate_frontend(self.broker._lease(body.ownerLease, "owner"), failed=body.failed)
            return _ok()
        except InteropError as err:
            return _error(err)

    @register_command
    async def interop_list(self, body: ListPlugins) -> dict:
        try:
            self.broker.list_plugins(body.callerLease)
            return _ok(self.broker.catalog_page(body.cursor, public=True))
        except InteropError as err:
            return _error(err)

    @register_command
    async def interop_begin(self, body: Begin) -> dict:
        try:
            invocation = self.broker.begin(body.callerLease, body.request.model_dump())
            return _ok({"invocationId": invocation, "handler": self.broker._get(invocation).operation["handler"]})
        except InteropError as err:
            return _error(err)

    @register_command
    async def interop_dispatch(self, body: OwnerInvocation) -> dict:
        return self._call(self.broker.dispatch_frontend, body.ownerLease, body.invocationId)

    @register_command
    async def interop_complete(self, body: Complete) -> dict:
        return self._call(self.broker.complete_frontend, body.ownerLease, body.invocationId, body.value, body.failed)

    @register_command
    async def interop_result(self, body: CallerInvocation) -> dict:
        return self._call(self.broker.poll_result, body.callerLease, body.invocationId)

    @register_command
    async def interop_cancel(self, body: CallerInvocation) -> dict:
        return self._call(self.broker.cancel, body.callerLease, body.invocationId)

    @register_command
    async def interop_status(self, body: OwnerInvocation) -> dict:
        return self._call(self.broker.status, body.ownerLease, body.invocationId)
