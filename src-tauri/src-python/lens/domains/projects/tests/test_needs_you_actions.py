"""regression tests: verify Done on Needs-you action items and notify requesting agent over Nexus."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any

import pytest

from lens.bus import LaneBus
from lens.domains.projects.needs_you import (
    needs_you_list_sync,
    needs_you_request_sync,
    needs_you_resolve_impl,
    register_needs_you_action_verifier,
)
from lens.schemas import (
    NeedsYouItem,
    NeedsYouListArgs,
    NeedsYouRequestArgs,
    NeedsYouResolveArgs,
    NeedsYouVerificationResult,
)


class _FakeClock:
    def __init__(self, start: float = 1_700_000_000.0) -> None:
        self.t = start

    def __call__(self) -> float:
        return self.t

    def advance(self, seconds: float) -> float:
        self.t += seconds
        return self.t


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    os.chmod(tmp_path, 0o700)
    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    import lens.appspace as appspace_mod
    import lens.bus as bus_mod
    import lens.domains.comments.authority as authority_mod
    import lens.domains.projects._helpers as helpers_mod
    import lens.stores.scaffold_cache as sc_mod

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(appspace_mod, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(helpers_mod, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(authority_mod, "_data_home", lambda: str(tmp_path))

    bus = LaneBus(tmp_path, deliver="sync")
    monkeypatch.setattr(bus_mod, "default_bus", lambda: bus)
    return {"tmp_path": tmp_path, "db_path": db_path, "clock": _FakeClock()}


def test_action_done_verified_clears_persists_and_notifies_agent(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    clock: _FakeClock = env["clock"]
    delivered: list[dict[str, Any]] = []

    async def _fake_deliver(
        app_handle: Any,
        recipient_id: str,
        body: str,
        *,
        priority: str = "normal",
        idempotency_key: str,
        gateway_url: str | None = None,
    ) -> str:
        delivered.append(
            {
                "recipient": recipient_id,
                "body": body,
                "idempotency_key": idempotency_key,
                "gateway_url": gateway_url,
            }
        )
        return "msg_ok_1"

    from lens.domains.board import delivery as board_delivery

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _fake_deliver)

    def _verifier(item: NeedsYouItem) -> NeedsYouVerificationResult | None:
        if item.dedupe_key == "pending_install:pact-memory-mcp":
            return NeedsYouVerificationResult(
                status="verified",
                detail="Confirmed pact-memory-mcp is up to date (a3230072).",
                checker="pending-installs",
                checked_at=int(clock.t * 1000),
            )
        return None

    unreg = register_needs_you_action_verifier(_verifier)
    try:
        created = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="Install pact-memory-mcp a3230072",
                agent_id="a_validator",
                agent_name="validator",
                action_kind="command",
                command="bash ~/Builds/install-pact-memory-mcp-a3230072.sh",
                dedupe_key="pending_install:pact-memory-mcp",
                version_key="a3230072",
                gateway_url="http://127.0.0.1:4551",
            ),
            now_fn=clock,
        )

        res = _run(
            needs_you_resolve_impl(
                NeedsYouResolveArgs(id=created.item.id),
                None,  # type: ignore[arg-type]
                now_fn=clock,
            )
        )
        assert res.cleared is True
        assert res.verification is not None
        assert res.verification.status == "verified"
        assert "a3230072" in res.verification.detail
        assert res.item is not None
        assert res.item.action is not None
        assert res.item.action.verification_status == "verified"
        assert res.agent_notified is True
        assert res.agent_notify_error is None
        assert len(delivered) == 1
        assert delivered[0]["recipient"] == "a_validator"
        assert delivered[0]["gateway_url"] == "http://127.0.0.1:4551"
        assert "verified" in delivered[0]["body"]
    finally:
        unreg()


def test_action_done_failed_verification_blocks_until_forced(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    clock: _FakeClock = env["clock"]
    delivered: list[dict[str, Any]] = []

    async def _fake_deliver(*args: Any, **kwargs: Any) -> str:
        delivered.append({"args": args, "kwargs": kwargs})
        return "msg_ok_2"

    from lens.domains.board import delivery as board_delivery

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _fake_deliver)

    def _failing_verifier(item: NeedsYouItem) -> NeedsYouVerificationResult | None:
        if item.dedupe_key == "pending_install:nexus":
            return NeedsYouVerificationResult(
                status="failed",
                detail="nexus is still pending (installed: 3741134f, target: 8fc200a3).",
                checker="pending-installs",
                checked_at=int(clock.t * 1000),
            )
        return None

    unreg = register_needs_you_action_verifier(_failing_verifier)
    try:
        created = needs_you_request_sync(
            NeedsYouRequestArgs(
                type="action",
                reason="Install Nexus 8.3.38",
                agent_id="a_triager",
                agent_name="triager",
                action_kind="command",
                command="bash ~/Builds/install-desktop-8338.sh",
                dedupe_key="pending_install:nexus",
            ),
            now_fn=clock,
        )

        # Normal Done stays open when verifier proves it is still pending
        blocked = _run(
            needs_you_resolve_impl(
                NeedsYouResolveArgs(id=created.item.id),
                None,  # type: ignore[arg-type]
                now_fn=clock,
            )
        )
        assert blocked.cleared is False
        assert blocked.verification is not None
        assert blocked.verification.status == "failed"
        assert blocked.agent_notified is False
        assert delivered == []
        assert needs_you_list_sync(NeedsYouListArgs()).counts.action == 1

        # Forced Done clears, marks unverified (never lies), and notifies agent
        forced = _run(
            needs_you_resolve_impl(
                NeedsYouResolveArgs(id=created.item.id, force=True),
                None,  # type: ignore[arg-type]
                now_fn=clock,
            )
        )
        assert forced.cleared is True
        assert forced.verification is not None
        assert forced.verification.status == "unverified"
        assert "failed check" in forced.verification.detail
        assert forced.item is not None and forced.item.action is not None
        assert forced.item.action.verification_status == "unverified"
        assert forced.agent_notified is True
        assert len(delivered) == 1
        assert "unverified" in delivered[0]["args"][2]
    finally:
        unreg()


def test_action_done_without_verifier_marks_unverified_and_handles_offline_nexus(
    env: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    clock: _FakeClock = env["clock"]

    async def _offline_deliver(*args: Any, **kwargs: Any) -> str:
        raise RuntimeError("gateway offline")

    from lens.domains.board import delivery as board_delivery

    monkeypatch.setattr(board_delivery, "deliver_via_lens_nexus_async", _offline_deliver)

    # Arbitrary command with no verifier -> resolves as unverified, notification failure never breaks Done
    created = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            reason="Sign in to GitHub CLI",
            agent_id="a_engineer",
            agent_name="engineer",
            action_kind="command",
            command="gh auth login",
        ),
        now_fn=clock,
    )
    res = _run(
        needs_you_resolve_impl(
            NeedsYouResolveArgs(id=created.item.id),
            None,  # type: ignore[arg-type]
            now_fn=clock,
        )
    )
    assert res.cleared is True
    assert res.verification is not None
    assert res.verification.status == "unverified"
    assert res.agent_notified is False
    assert res.agent_notify_error is not None and "gateway offline" in res.agent_notify_error

    # Synthetic job:* sender is not notified as a Nexus agent; self-resolve skips verification/notify
    job_item = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            reason="Install Lens",
            agent_id="job:pending-installs",
            action_kind="command",
            command="bash install-lens.sh",
            dedupe_key="pending_install:lens",
        ),
        now_fn=clock,
    )
    job_done = _run(
        needs_you_resolve_impl(
            NeedsYouResolveArgs(id=job_item.item.id, resolved_by="user"),
            None,  # type: ignore[arg-type]
            now_fn=clock,
        )
    )
    assert job_done.cleared is True
    assert job_done.agent_notified is False
    assert job_done.agent_notify_error is None

    # Dismiss skips verification and does not notify agent
    dismissed_item = needs_you_request_sync(
        NeedsYouRequestArgs(
            type="action",
            reason="Optional cleanup",
            agent_id="a_validator",
            action_kind="general",
        ),
        now_fn=clock,
    )
    dismissed = _run(
        needs_you_resolve_impl(
            NeedsYouResolveArgs(id=dismissed_item.item.id, dismiss=True),
            None,  # type: ignore[arg-type]
            now_fn=clock,
        )
    )
    assert dismissed.cleared is True
    assert dismissed.verification is None
    assert dismissed.agent_notified is False
