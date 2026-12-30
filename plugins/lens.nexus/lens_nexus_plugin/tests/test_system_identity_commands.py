"""Script system identity controls: Gateway revoke/restore routes and confirmations."""
from __future__ import annotations

import pytest

from lens_nexus.errors import NexusUpstreamError
from lens_nexus_plugin.system_identity_commands import SystemIdentityArgs, SystemIdentityCommands


class _Transport:
    def __init__(self, reply=None, status: int | None = None) -> None:
        self.reply, self.status, self.calls = reply, status, []

    async def post(self, path: str, payload, **_):
        self.calls.append(("POST", path, payload))
        if self.status is not None:
            raise NexusUpstreamError("refused", status_code=self.status, path=path)
        return self.reply


def _commands(transport: _Transport) -> SystemIdentityCommands:
    class _Nexus:
        async def _transport(self):
            return transport

    async def get_nexus():
        return _Nexus()

    return SystemIdentityCommands(get_nexus)


@pytest.mark.asyncio
async def test_revoke_and_restore_post_to_the_gateway_and_report_the_new_state():
    transport = _Transport({"agentId": "a_pm", "name": "pm-notice", "state": "revoked", "revokedCredentials": 1})
    got = await _commands(transport).system_identity_revoke(SystemIdentityArgs(name="pm-notice"))
    assert transport.calls == [("POST", "/api/v1/system-identities/pm-notice/revoke", {})]
    assert got == {"name": "pm-notice", "state": "revoked"}
    transport = _Transport({"agentId": "a_pm", "name": "pm-notice", "state": "active"})
    assert (await _commands(transport).system_identity_restore(SystemIdentityArgs(name="pm-notice")))["state"] == "active"
    assert transport.calls == [("POST", "/api/v1/system-identities/pm-notice/restore", {})]
    with pytest.raises(NexusUpstreamError):
        await _commands(_Transport(status=403)).system_identity_revoke(SystemIdentityArgs(name="pm-notice"))
    with pytest.raises(NexusUpstreamError):
        await _commands(_Transport({})).system_identity_restore(SystemIdentityArgs(name="pm-notice"))


@pytest.mark.asyncio
async def test_revoke_and_restore_fence_mutations_through_source_client():
    transport = _Transport({"agentId": "a_pm", "name": "pm-notice", "state": "revoked"})
    scoped_calls: list[tuple[str | None, str | None]] = []

    class _Nexus:
        async def _transport(self):
            return transport

    async def get_nexus():
        raise AssertionError("ambient nexus client must not be used when scope is pinned")

    async def get_source_client(expected_gateway_url, *, expected_source_generation=None):
        scoped_calls.append((expected_gateway_url, expected_source_generation))
        if expected_gateway_url != "http://127.0.0.1:4100":
            raise RuntimeError("Gateway link scope changed before dispatch")
        return _Nexus()

    commands = SystemIdentityCommands(get_nexus, get_source_client=get_source_client)
    got = await commands.system_identity_revoke(
        SystemIdentityArgs(
            name="pm-notice",
            expectedGatewayUrl="http://127.0.0.1:4100",
            expectedSourceGeneration="gen-1",
        )
    )
    assert got == {"name": "pm-notice", "state": "revoked"}
    assert scoped_calls == [("http://127.0.0.1:4100", "gen-1")]
    assert len(transport.calls) == 1

    with pytest.raises(RuntimeError, match="scope changed"):
        await commands.system_identity_restore(
            SystemIdentityArgs(
                name="pm-notice",
                expectedGatewayUrl="http://127.0.0.1:4200",
                expectedSourceGeneration="gen-2",
            )
        )
    assert len(transport.calls) == 1
