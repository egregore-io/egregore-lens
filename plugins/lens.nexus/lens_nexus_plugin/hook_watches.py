"""Lens hook watch lifetime and volatile reply routing, scoped to an authenticated lane."""
import asyncio
import threading
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Callable

from lens_nexus.models.hook_requests import HookReceipt, OPEN, PERMISSION, SETTLED, SNAPSHOT
from lens_nexus.transport.hook_requests import HookStream
from lens_nexus.transport.websocket import SessionTarget


@dataclass
class _Watch:
    stream: HookStream
    emit: Callable
    binding: dict
    runtime: str | None = None
    # Retain only minimal routing/option IDs; never retain tool input or form content.
    offers: dict = field(default_factory=dict)

    # A late click on a just-settled prompt returns the same terminal evidence.
    receipts: OrderedDict = field(default_factory=OrderedDict)

    def publish(self, event):
        if event["kind"] == "frame":
            frame = event["frame"]
            if frame["t"] == SNAPSHOT:
                self.offers.clear()
                self.receipts.clear()
                self.runtime = frame["runtimeId"]
                for item in frame["items"]:
                    self.add_offer(item)
            elif frame["t"] == OPEN:
                self.add_offer(frame)
            elif frame["t"] == SETTLED:
                request_id = frame["requestId"]
                offer = self.offers.pop(request_id, None)
                if offer is not None:
                    self.receipts[request_id] = (offer, HookReceipt.model_validate(frame))
                    if len(self.receipts) > 128:
                        self.receipts.popitem(last=False)
        else:
            self.offers.clear()
            self.receipts.clear()
            self.runtime = None
        self.emit({**self.binding, **event})

    def add_offer(self, item):
        if len(self.offers) >= 512 and item["requestId"] not in self.offers:
            raise ValueError("hook watch exceeds pending capacity")
        options = frozenset(option["optionId"] for option in item["params"].get("options", ()))
        self.receipts.pop(item["requestId"], None)
        self.offers[item["requestId"]] = (item["method"], options)


class HookWatchRegistry:
    def __init__(self):
        self._lock = threading.RLock()
        self._watches = {}

    def start(self, body, gateway, auth, emit):
        target = SessionTarget(gateway, body.agent_id, body.session_id)
        watch = _Watch(HookStream(target, auth), emit, {**body.model_dump(by_alias=True), "gatewayUrl": gateway})
        with self._lock:
            if body.watch_id in self._watches or len(self._watches) >= 64:
                raise ValueError("duplicate hook watch or capacity reached")
            self._watches[body.watch_id] = watch

            def publish(event):
                with self._lock:
                    if self._watches.get(body.watch_id) is watch:
                        watch.publish(event)

            def run():
                try:
                    asyncio.run(watch.stream.run(publish))
                except (Exception, asyncio.CancelledError):
                    pass
                finally:
                    with self._lock:
                        if self._watches.get(body.watch_id) is watch:
                            del self._watches[body.watch_id]
                            watch.publish({"kind": "closed"})

            try:
                threading.Thread(target=run, name="nexus-hook-watch", daemon=True).start()
            except Exception:
                del self._watches[body.watch_id]
                raise

    def require_offer(self, body, gateway, auth):
        with self._lock:
            watch = self._watches.get(body.watch_id)
            if (watch is None or watch.stream.auth != auth or watch.runtime != body.runtime_id
                    or watch.stream.target != SessionTarget(gateway, body.agent_id, body.session_id)):
                raise ValueError("hook watch binding is no longer current")
            offer, receipt = watch.receipts.get(body.request_id, (watch.offers.get(body.request_id), None))
            if offer is None or offer[0] != body.method:
                raise ValueError("hook request is no longer open")
            if body.method == PERMISSION and body.outcome.outcome == "selected" and body.outcome.option_id not in offer[1]:
                raise ValueError("option was not offered")
            return receipt

    def stop(self, watch_id):
        with self._lock:
            watch = self._watches.pop(watch_id, None)
            if watch is not None:
                watch.stream.invalidate()

    def invalidate_all(self):
        with self._lock:
            watches, self._watches = self._watches, {}
            for watch in watches.values():
                watch.stream.invalidate()
                try:
                    watch.publish({"kind": "closed"})
                except Exception:
                    pass
