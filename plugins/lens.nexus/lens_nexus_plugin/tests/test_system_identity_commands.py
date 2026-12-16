"""Script system identities (T-1661): Gateway routes, kept shape, refusals read as unavailable."""
from __future__ import annotations

import pytest

from lens_nexus.errors import NexusUpstreamError
from lens_nexus_plugin.system_identity_commands import SystemIdentityArgs, SystemIdentityCommands


class _Transport:
    def __init__(self, reply=None, status: int | None = None) -> None:
        self.reply, self.status, self.calls = reply, status, []

    async def get(self, path: str, *, params=None):
        self.calls.append(("GET", path))
        if self.status is not None:
            raise NexusUpstreamError("refused", status_code=self.status, path=path)
        return self.reply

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


ROW = {
    "agentId": "a_pm", "name": "pm-notice", "owner": "Owner", "state": "active",
    "fingerprint": {"path": "/home/e/bin/pm_notice.py", "sha256": "9c2e41d7aa"},
    "lastSeenAt": 1_797_400_000_000, "createdAt": 1_796_000_000_000,
}


@pytest.mark.asyncio
async def test_list_keeps_the_daemon_shape_and_drops_rows_it_cannot_read():
    transport = _Transport([ROW, {"name": "", "state": "active"}, {"name": "x", "state": "odd"}])
    got = await _commands(transport).system_identities_list()
    assert transport.calls == [("GET", "/api/v1/system-identities")]
    assert got == {"available": True, "identities": [ROW]}


@pytest.mark.asyncio
async def test_reads_refused_or_missing_are_unavailable_and_other_errors_raise():
    for status in (403, 404, 405, 501):
        assert await _commands(_Transport(status=status)).system_identities_list() == {"available": False}
    assert await _commands(_Transport({"not": "a list"})).system_identities_list() == {"available": False}
    with pytest.raises(NexusUpstreamError):
        await _commands(_Transport(status=500)).system_identities_list()


@pytest.mark.asyncio
async def test_show_returns_activity_with_the_previous_fingerprint_and_encodes_path_names():
    activity = [
        {"event": "created", "at": 1, "fingerprint": ROW["fingerprint"]},
        {"event": "fingerprint_changed", "at": 2, "from": {"path": "/p", "sha256": "a1f3"}, "to": ROW["fingerprint"]},
        {"event": "credential_minted", "at": 3, "credentialId": "secret-id"},
        {"bad": True},
    ]
    transport = _Transport({**ROW, "activity": activity})
    got = await _commands(transport).system_identity_show(SystemIdentityArgs(name="/home/e/bin/x.py"))
    assert transport.calls == [("GET", "/api/v1/system-identities/%2Fhome%2Fe%2Fbin%2Fx.py")]
    assert got["identity"]["activity"] == [
        {"event": "created", "at": 1},
        {"event": "fingerprint_changed", "at": 2, "from": {"path": "/p", "sha256": "a1f3"}},
        {"event": "credential_minted", "at": 3},
    ]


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
