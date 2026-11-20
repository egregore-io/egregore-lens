"""Lens watch lifetime over the portable canonical runtime reader."""
import asyncio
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

class RuntimeWatchRegistry:
    """Per-plugin bounded watches, independent of ephemeral IPC event loops.

    The registry lock serializes callback publication against stop/replacement.
    Authentication changes revoke all entries, never mutate a running reader.
    """
    def __init__(self):
        self._lock = threading.RLock()
        self._watches: dict[str, _Watch] = {}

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
            def run():
                try:
                    asyncio.run(watch.stream.run(publish))
                except (Exception, asyncio.CancelledError):
                    # Public stream state contains no exception text/authentication details.
                    pass
                finally:
                    with self._lock:
                        if self._watches.get(watch_id) is watch:
                            self._watches.pop(watch_id)
                            emit({"watchId": watch_id, "gatewayUrl": gateway, "agentId": agent_id, "kind": "closed"})
            try:
                threading.Thread(target=run, name="nexus-runtime-watch", daemon=True).start()
            except Exception:
                self._watches.pop(watch_id, None)
                watch.stream.invalidate()
                raise

    def stop(self, watch_id: str) -> None:
        with self._lock:
            watch = self._watches.pop(watch_id, None)
            if watch is not None:
                watch.stream.invalidate()

    def invalidate_all(self) -> None:
        with self._lock:
            watches, self._watches = self._watches, {}
            for watch in watches.values():
                watch.stream.invalidate()
            for watch_id, watch in watches.items():
                try:
                    watch.emit({"watchId": watch_id, "gatewayUrl": watch.gateway, "agentId": watch.agent_id, "kind": "closed"})
                except Exception:
                    # A disposed UI must not prevent revoking any reader or other observers.
                    pass
