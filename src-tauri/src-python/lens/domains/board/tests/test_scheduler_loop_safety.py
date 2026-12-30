"""Regression tests for board scheduler host-loop routing, HTTP pool loop safety, and ScopedAuth isolation."""

from __future__ import annotations

import asyncio
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import httpx

from lens.domains.board import delivery as board_delivery
from lens.domains.board import scheduler as board_scheduler
from lens.domains.board import service as board_service
from lens.stores import scaffold_cache as sc


def _ensure_nexus_plugin_on_path() -> None:
    plugin_root = Path(__file__).resolve().parents[6] / "plugins" / "lens.nexus"
    if str(plugin_root) not in sys.path:
        sys.path.insert(0, str(plugin_root))


def test_board_scheduler_and_delivery_route_onto_host_loop(tmp_path: Path, monkeypatch):
    """BoardScheduler.run_once() and make_nexus_sender() must execute Nexus coroutines on the
    registered host asyncio loop instead of spawning ephemeral asyncio.run() loops."""
    sc.UI_CACHE_DB_PATH = tmp_path / "ui-cache.sqlite3"
    seen_loops: list[asyncio.AbstractEventLoop] = []

    host_loop = asyncio.new_event_loop()
    ready = threading.Event()

    def _run_host() -> None:
        asyncio.set_event_loop(host_loop)
        host_loop.call_soon(ready.set)
        host_loop.run_forever()

    host_thread = threading.Thread(target=_run_host, daemon=True)
    host_thread.start()
    assert ready.wait(2.0)

    async def fake_dispatch(command: str, args: dict, app_handle):
        seen_loops.append(asyncio.get_running_loop())
        if command == "nexus.members":
            return {"members": [{"agentId": "a_worker", "name": "worker", "presence": "online"}]}
        raise AssertionError(f"unexpected command: {command}")

    class FakeAppHandle:
        async def board_notice(self, action: str, args: dict):
            seen_loops.append(asyncio.get_running_loop())
            assert action == "deliverNotice"
            return {"status": "accepted", "messageId": "m_ok"}

    monkeypatch.setattr("lens.runtime.command.dispatch", fake_dispatch)
    board_delivery.set_host_async_loop(host_loop)
    try:
        sched = board_scheduler.BoardScheduler(lock_path=tmp_path / "sched.lock")
        sched.run_once(now_ms=int(time.time() * 1000))

        sender = board_delivery.make_nexus_sender(FakeAppHandle())
        msg_id = sender("a_worker", "Hello", priority="normal", idempotency_key="k1")
        assert msg_id == "m_ok"
    finally:
        board_delivery.set_host_async_loop(None)
        host_loop.call_soon_threadsafe(host_loop.stop)
        host_thread.join(2.0)
        host_loop.close()

    assert len(seen_loops) >= 2
    assert all(loop is host_loop for loop in seen_loops)


def test_board_service_hook_flush_offloads_and_reuses_host_loop(tmp_path: Path, monkeypatch):
    """BoardService async handlers offload sync hook execution via run_blocking so sender()
    hops back onto the host loop without deadlocking or spawning a new event loop."""
    sc.UI_CACHE_DB_PATH = tmp_path / "ui-cache.sqlite3"
    seen_loops: list[asyncio.AbstractEventLoop] = []

    class FakeAppHandle:
        async def board_notice(self, action: str, args: dict):
            seen_loops.append(asyncio.get_running_loop())
            assert action == "deliverNotice"
            return {"status": "accepted", "messageId": "m_svc"}

    def fake_flush(*, sender, now_ms=None):
        mid = sender("a_worker", "Ping", priority="normal", idempotency_key="k_svc")
        return [{"messageId": mid}]

    monkeypatch.setattr("lens.domains.board.hooks.flush_due_intents", fake_flush)

    async def scenario():
        loop = asyncio.get_running_loop()
        board_delivery.set_host_async_loop(loop)
        try:
            svc = board_service.BoardService()
            body = SimpleNamespace(model_dump=lambda: {})
            res = await svc.hook_flush(body, FakeAppHandle())
            assert res == {"delivered": [{"messageId": "m_svc"}]}
            assert seen_loops == [loop]
        finally:
            board_delivery.set_host_async_loop(None)

    asyncio.run(scenario())


def test_nexus_backend_http_pool_prunes_dead_loops_without_event_loop_closed_errors():
    """Evicting or clearing pooled httpx.AsyncClients whose owning event loop has closed
    must never schedule client.aclose() on a different/current loop."""
    _ensure_nexus_plugin_on_path()
    from lens_nexus_plugin.backend import NexusBackend

    backend = NexusBackend.__new__(NexusBackend)
    backend._http_pool = {}
    backend._http_pool_loops = {}
    backend._http_pool_loop_ids = {}
    backend._http_pool_inflight = {}
    backend._http_pool_retired = set()
    backend._session_source_generation = "g1"
    backend._control_scope = None

    async def _seed_dead_loop_client(idx: int) -> None:
        loop = asyncio.get_running_loop()
        client = httpx.AsyncClient(base_url="http://127.0.0.1:4100")
        orig_aclose = client.aclose

        async def _strict_aclose() -> None:
            loop._check_closed()
            await orig_aclose()

        client.aclose = _strict_aclose  # type: ignore[method-assign]
        import weakref

        key = (id(loop), f"g{idx}", "http://127.0.0.1:4100", (), None)
        backend._http_pool[key] = client
        backend._http_pool_loops[id(client)] = weakref.ref(loop)
        backend._http_pool_loop_ids[id(client)] = id(loop)

    for idx in range(10):
        asyncio.run(_seed_dead_loop_client(idx))

    assert len(backend._http_pool) == 10
    unhandled: list[BaseException] = []

    async def _verify_on_live_loop() -> None:
        loop = asyncio.get_running_loop()
        loop.set_exception_handler(
            lambda _l, ctx: unhandled.append(ctx["exception"]) if ctx.get("exception") else None
        )
        backend._prune_dead_loop_clients()
        assert backend._http_pool == {}

        # Also test direct _clear_http_pool when an entry from another loop has no weakref recorded.
        client_foreign = httpx.AsyncClient(base_url="http://127.0.0.1:4100")
        closed_foreign = False

        async def _must_not_close_on_wrong_loop() -> None:
            nonlocal closed_foreign
            closed_foreign = True
            raise RuntimeError("Event loop is closed")

        client_foreign.aclose = _must_not_close_on_wrong_loop  # type: ignore[method-assign]
        backend._http_pool[(id(loop) + 99999, "gX", "http://127.0.0.1:4100", (), None)] = client_foreign
        backend._clear_http_pool()
        await asyncio.sleep(0.05)
        assert not closed_foreign

    asyncio.run(_verify_on_live_loop())
    assert unhandled == []


def test_scoped_auth_pending_is_isolated_per_event_loop():
    """Concurrent ScopedAuth.acquire() calls across two different event loops must never await
    another loop's asyncio.Task (previously raised RuntimeError: await wasn't used with future)."""
    _ensure_nexus_plugin_on_path()
    from lens_nexus_plugin.recording_auth import RecordingAuthScope, RecordingCredential, ScopedAuth

    worker_started = threading.Event()
    release_worker = threading.Event()
    now_ms = int(time.time() * 1000)

    class _TwoLoopAuth(ScopedAuth):
        async def _acquire(self, scope, epoch, is_current):
            if not worker_started.is_set():
                worker_started.set()
                while not release_worker.is_set():
                    await asyncio.sleep(0.01)
            cred = RecordingCredential(
                token_id="tok_1",
                family_id="fam_1",
                access_token="acc_1",
                refresh_token="ref_1",
                expires_at=now_ms + 600_000,
                refresh_expires_at=now_ms + 3_600_000,
            )
            with self._lock:
                self._cache[scope] = cred
            return cred

    auth = _TwoLoopAuth(now_ms=lambda: now_ms)
    scope = RecordingAuthScope(
        gateway="http://127.0.0.1:4100",
        source="discovery",
        generation="g1",
        bearer="tok",
    )

    async def is_curr() -> bool:
        return True

    worker_results: list[object] = []

    def _worker() -> None:
        try:
            worker_results.append(asyncio.run(auth.acquire(scope, is_curr)))
        except BaseException as exc:  # noqa: BLE001
            worker_results.append(exc)

    thread = threading.Thread(target=_worker, daemon=True)
    thread.start()
    assert worker_started.wait(2.0)

    try:
        main_cred = asyncio.run(auth.acquire(scope, is_curr))
        assert isinstance(main_cred, RecordingCredential)
        assert main_cred.access_token == "acc_1"
    finally:
        release_worker.set()
        thread.join(2.0)

    assert len(worker_results) == 1
    assert isinstance(worker_results[0], RecordingCredential)


def test_scheduler_requires_an_exclusive_lock_without_fcntl(tmp_path, monkeypatch):
    import os

    held = set()

    def locking(fd, mode, length):
        assert os.lseek(fd, 0, os.SEEK_CUR) == 0 and length == 1
        if mode == 0:
            held.remove(fd)
        elif held:
            raise PermissionError("locked")
        else:
            held.add(fd)

    monkeypatch.setitem(sys.modules, "fcntl", None)
    monkeypatch.setitem(sys.modules, "msvcrt", None)
    path = tmp_path / "scheduler.lock"
    one = board_scheduler.BoardScheduler(lock_path=path)
    two = board_scheduler.BoardScheduler(lock_path=path)
    assert not one._acquire_process_lock()
    monkeypatch.setitem(sys.modules, "msvcrt", SimpleNamespace(LK_NBLCK=1, LK_UNLCK=0, locking=locking))
    try:
        assert one._acquire_process_lock()
        assert not two._acquire_process_lock()
        one._release_process_lock()
        assert two._acquire_process_lock()
    finally:
        one._release_process_lock()
        two._release_process_lock()
    assert not held


def test_jira_private_write_without_fchmod(tmp_path, monkeypatch):
    import os
    from lens.domains.board import jira_sync

    monkeypatch.delattr(os, "fchmod", raising=False)
    monkeypatch.setattr(jira_sync, "_secrets_file_path", lambda: tmp_path / "settings.json")
    jira_sync._write_secrets_map({"account": "dummy"})
    assert jira_sync._read_secrets_map() == {"account": "dummy"}
