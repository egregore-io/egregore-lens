"""Lens watch lifetime over the portable canonical runtime reader."""
import asyncio
from concurrent.futures import Future
import threading
from dataclasses import dataclass
from typing import Any, Callable

from lens_nexus.config import NexusAuth
from lens_nexus.transport.runtime_snapshots import RuntimeSnapshotStream
from lens_nexus.models.runtime_telemetry import Identity, Source, TelemetryWire

RUNTIME_EVENT = "lens:runtime-snapshot"

class RuntimeWatchArgs(TelemetryWire):
    watch_id: Source
    gateway_url: str
    agent_id: Identity

class RuntimeUnwatchArgs(TelemetryWire):
    watch_id: Source

@dataclass
class _Watch:
    stream: RuntimeSnapshotStream
    gateway: str
    agent_id: str
    emit: Callable[[dict[str, Any]], None]
    future: Future | None = None

class RuntimeWatchRegistry:
    """Per-plugin bounded watches, independent of ephemeral IPC event loops.

    The registry lock serializes callback publication against stop/replacement.
    Authentication changes revoke all entries, never mutate a running reader.
    Multiplexes all watches onto one lazy daemon event-loop thread (T-610).
    """
    def __init__(self):
        self._lock = threading.RLock()
        self._watches: dict[str, _Watch] = {}
        self._loop_lock = threading.Lock()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._loop_thread: threading.Thread | None = None
        self._loop_ready = threading.Event()

    def _ensure_loop(self) -> asyncio.AbstractEventLoop | None:
        with self._loop_lock:
            if (
                self._loop is not None
                and self._loop_thread is not None
                and self._loop_thread.is_alive()
            ):
                return self._loop
            self._loop_ready.clear()
            loop = asyncio.new_event_loop()
            self._loop = loop

            def serve() -> None:
                asyncio.set_event_loop(loop)
                self._loop_ready.set()
                loop.run_forever()

            thread = threading.Thread(target=serve, name="nexus-runtime-watch", daemon=True)
            self._loop_thread = thread
            try:
                thread.start()
            except Exception:
                self._loop = None
                self._loop_thread = None
                loop.close()
                raise
            if not thread.is_alive():
                self._loop = None
                self._loop_thread = None
                loop.close()
                return None
            self._loop_ready.wait(timeout=5.0)
            return loop

    def start(self, watch_id: str, gateway: str, agent_id: str, auth: NexusAuth, emit) -> None:
        with self._lock:
            if watch_id in self._watches or len(self._watches) >= 64:
                raise ValueError("duplicate runtime watch or watch capacity reached")
            watch = _Watch(RuntimeSnapshotStream(gateway, agent_id, auth=auth), gateway, agent_id, emit)
            self._watches[watch_id] = watch
            def publish(event):
                with self._lock:
                    if self._watches.get(watch_id) is watch:
                        emit({**event, "watchId": watch_id, "gatewayUrl": gateway, "agentId": agent_id})
            async def run_watch():
                try:
                    await watch.stream.run(publish)
                except (Exception, asyncio.CancelledError):
                    # Public stream state contains no exception text/authentication details.
                    pass
                finally:
                    with self._lock:
                        if self._watches.get(watch_id) is watch:
                            self._watches.pop(watch_id)
                            emit({"watchId": watch_id, "gatewayUrl": gateway, "agentId": agent_id, "kind": "closed"})
            try:
                loop = self._ensure_loop()
                if loop is not None:
                    coro = run_watch()
                    try:
                        watch.future = asyncio.run_coroutine_threadsafe(coro, loop)
                    except Exception:
                        coro.close()
                        raise
            except Exception:
                self._watches.pop(watch_id, None)
                watch.stream.invalidate()
                raise

    def _defer_cancel(self, future: Future | None) -> None:
        if future is None or future.done():
            return
        loop = self._loop
        if loop is None or loop.is_closed():
            future.cancel()
            return

        def _hop2() -> None:
            if not future.done():
                future.cancel()

        def _hop1() -> None:
            if not future.done() and not loop.is_closed():
                loop.call_soon(_hop2)

        try:
            loop.call_soon_threadsafe(_hop1)
        except RuntimeError:
            future.cancel()

    def stop(self, watch_id: str) -> None:
        with self._lock:
            watch = self._watches.pop(watch_id, None)
            if watch is not None:
                watch.stream.invalidate()
                self._defer_cancel(watch.future)

    def invalidate_all(self) -> None:
        with self._lock:
            watches, self._watches = self._watches, {}
            for watch in watches.values():
                watch.stream.invalidate()
                self._defer_cancel(watch.future)
            for watch_id, watch in watches.items():
                try:
                    watch.emit({"watchId": watch_id, "gatewayUrl": watch.gateway, "agentId": watch.agent_id, "kind": "closed"})
                except Exception:
                    # A disposed UI must not prevent revoking any reader or other observers.
                    pass
