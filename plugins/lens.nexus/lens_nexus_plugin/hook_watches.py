"""Lens hook watch lifetime and volatile reply routing, scoped to an authenticated lane."""
import asyncio
import logging
import threading
import time
from collections import OrderedDict
from concurrent.futures import Future
from dataclasses import dataclass, field
from typing import Callable

from lens_nexus.models.hook_requests import Digest, HookArgs, HookReceipt, HookReply, Identity, Text, OPEN, PERMISSION, SETTLED, SNAPSHOT
from lens_nexus.transport.hook_requests import HookStream
from lens_nexus.transport.websocket import SessionTarget
from .approval_rules import RuleSelector, RuleUse

logger = logging.getLogger(__name__)

# An untimed request (no-timer fix) has no deadline, but a rule use still needs a bounded claim
# window: the one-shot receipt and the in-memory attempt both expire by it. It is anchored to the
# request's own createdAtMs, so every re-offer of the same request gets the same window and the
# receipt-pruning floor keeps holding. A rule answers at offer time; once the window has passed,
# the request is answered by hand.
UNTIMED_RULE_USE_MS = 10 * 60 * 1000


def _rule_use_deadline(item):
    deadline = item.get("deadlineAtMs")
    if deadline is not None:
        return deadline
    return item["createdAtMs"] + UNTIMED_RULE_USE_MS


class LensRuleContext(HookArgs):
    """Internal projection from a trusted adapter. Never decode this off the ACP wire."""
    project_id: Identity
    tool_id: Identity
    action_digest: Digest
    command_label: Text | None = None


@dataclass(frozen=True)
class RuleOffer:
    selector: RuleSelector
    use: RuleUse
    option_id: str
    incarnation: str
    sequence: int


@dataclass(frozen=True)
class _Offer:
    method: str
    options: dict[str, str]
    rule: RuleOffer | None
    runtime_id: str
    stream_incarnation: str
    offer_seq: int


def _matches_offer(offer: _Offer | None, body) -> bool:
    return (
        offer is not None
        and offer.runtime_id == body.runtime_id
        and offer.stream_incarnation == body.stream_incarnation
        and offer.offer_seq == body.offer_seq
    )


@dataclass
class _Watch:
    stream: HookStream
    emit: Callable
    binding: dict
    runtime: str | None = None
    incarnation: str | None = None
    # Retain only minimal routing/option IDs; never retain tool input or form content.
    offers: dict = field(default_factory=dict)

    # A late click on a just-settled prompt returns the same terminal evidence.
    receipts: OrderedDict = field(default_factory=OrderedDict)
    future: Future | None = None
    stopped: bool = False
    # T-1170 B2: the asks ledger (table + lens.nexus/asks). Optional, and never
    # allowed to stop the renderer getting its frame.
    asks: object | None = None

    def publish(self, event):
        if event["kind"] == "frame" and self.asks is not None:
            try:
                self.asks.record_frame(self.binding, event["frame"], dict(self.offers))
            except Exception:
                logger.exception("asks ledger could not record %s for %s", event["frame"].get("t"), self.binding.get("sessionId"))
        if event["kind"] == "frame":
            frame = event["frame"]
            if frame["t"] == SNAPSHOT:
                self.offers.clear()
                self.receipts.clear()
                self.runtime = frame["runtimeId"]
                self.incarnation = frame["streamIncarnation"]
                for item in frame["items"]:
                    self.add_offer(item, frame)
            elif frame["t"] == OPEN:
                self.add_offer(frame, frame)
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
            self.incarnation = None
        self.emit({**self.binding, **event})

    def add_offer(self, item, frame):
        if len(self.offers) >= 512 and item["requestId"] not in self.offers:
            raise ValueError("hook watch exceeds pending capacity")
        options = item["params"].get("options", ())
        try:
            ctx = LensRuleContext.model_validate(item["lensRuleContext"]) if "lensRuleContext" in item else None
        except ValueError:
            ctx = None
        once = [option["optionId"] for option in options if option["kind"] == "allow_once"]
        rule = None
        if ctx and item["method"] == PERMISSION and len(once) == 1:
            rule = RuleOffer(
                RuleSelector(item["agentId"], item["harness"], ctx.project_id, ctx.tool_id, ctx.action_digest),
                RuleUse(item["sessionId"], item["runtimeId"], item["requestId"], _rule_use_deadline(item)),
                once[0], frame["streamIncarnation"], frame["seq"],
            )
        self.receipts.pop(item["requestId"], None)
        self.offers[item["requestId"]] = _Offer(
            item["method"],
            {o["optionId"]: o["kind"] for o in options},
            rule,
            item["runtimeId"],
            frame["streamIncarnation"],
            frame["seq"],
        )


class HookWatchRegistry:
    def __init__(self, asks=None):
        self._lock = threading.RLock()
        self.asks = asks
        self._watches = {}
        self._rule_attempts = {}
        self._auto_approve = set()
        self._auto_revision = 0
        self._auto_attempts = OrderedDict()
        self._in_flight_replies: set[tuple[str, str, str, str, int]] = set()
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

            thread = threading.Thread(target=serve, name="nexus-hook-watch", daemon=True)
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

    @staticmethod
    def _auto_key(target, auth):
        return target.gateway, target.agent_id, target.node, auth

    def auto_approve_enabled(self, target, auth):
        with self._lock:
            return self._auto_key(target, auth) in self._auto_approve

    def auto_approve_state(self, target, auth):
        with self._lock:
            return self._auto_key(target, auth) in self._auto_approve, self._auto_revision

    def set_auto_approve(self, target, auth, enabled):
        key = self._auto_key(target, auth)
        with self._lock:
            if enabled:
                self._auto_approve.add(key)
            else:
                self._auto_approve.discard(key)
        return enabled

    def update_auto_approve(self, target, auth, enabled, *, revision):
        with self._lock:
            if revision != self._auto_revision:
                raise ValueError("Auto-approve authority changed")
            return self.set_auto_approve(target, auth, enabled), self._auto_revision

    def _auto_offers(self, watch, event, auto_reply):
        target, auth = watch.stream.target, watch.stream.auth
        if auto_reply is None or event["kind"] != "frame" or not self.auto_approve_enabled(target, auth):
            return
        frame = event["frame"]
        items = frame["items"] if frame["t"] == SNAPSHOT else [frame] if frame["t"] == OPEN else ()
        now = time.time_ns() // 1_000_000
        while self._auto_attempts and next(iter(self._auto_attempts.values())) <= now:
            self._auto_attempts.popitem(last=False)
        for item in items:
            # Bound untimed offers to their original age, including reconnect
            # replays. Never retry a send with an unknown delivery result.
            if item["method"] != PERMISSION or _rule_use_deadline(item) <= now:
                continue
            request_id = item["requestId"]
            offer = watch.offers[request_id]
            once = [option for option, kind in offer.options.items() if kind == "allow_once"]
            if len(once) != 1:
                continue
            key = (self._auto_key(target, auth), target.session_id, offer.runtime_id, request_id)
            if key in self._auto_attempts or len(self._auto_attempts) >= 4096:
                continue
            self._auto_attempts[key] = now + UNTIMED_RULE_USE_MS
            reply = HookReply(
                watch_id=watch.binding["watchId"], gateway_url=target.gateway,
                agent_id=target.agent_id, session_id=target.session_id, node=target.node,
                runtime_id=offer.runtime_id, stream_incarnation=offer.stream_incarnation,
                offer_seq=offer.offer_seq, request_id=request_id, method=PERMISSION,
                outcome={"outcome": "selected", "optionId": once[0]},
            )

            async def dispatch(body=reply):
                if self.auto_approve_enabled(target, auth):
                    await auto_reply(body)

            asyncio.run_coroutine_threadsafe(dispatch(), self._loop)

    def start(self, body, gateway, auth, emit, *, auto_reply=None):
        target = SessionTarget(gateway, body.agent_id, body.session_id, node=getattr(body, "node", None))
        watch = _Watch(HookStream(target, auth), emit, {**body.model_dump(by_alias=True), "gatewayUrl": gateway},
                       asks=self.asks)
        with self._lock:
            if body.watch_id in self._watches or len(self._watches) >= 64:
                if len(self._watches) >= 64:
                    logger.warning("hook watch refused at the 64-watch cap: agent=%s session=%s", body.agent_id, body.session_id)
                raise ValueError("duplicate hook watch or capacity reached")
            self._watches[body.watch_id] = watch

            def publish(event):
                with self._lock:
                    if self._watches.get(body.watch_id) is watch:
                        watch.publish(event)
                        self._auto_offers(watch, event, auto_reply)

            async def run_watch():
                try:
                    with self._lock:
                        if watch.stopped:
                            return
                    await watch.stream.run(publish)
                except (Exception, asyncio.CancelledError):
                    pass
                finally:
                    with self._lock:
                        if self._watches.get(body.watch_id) is watch:
                            del self._watches[body.watch_id]
                            watch.publish({"kind": "closed"})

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
                del self._watches[body.watch_id]
                watch.stopped = True
                watch.stream.invalidate()
                raise

    def _offer(self, body, gateway, auth):
        watch = self._watches.get(body.watch_id)
        if (watch is None or watch.stream.auth != auth or watch.runtime != body.runtime_id
                or watch.incarnation != body.stream_incarnation
                or watch.stream.target != SessionTarget(gateway, body.agent_id, body.session_id, node=getattr(body, "node", None))):
            raise ValueError("hook watch binding is no longer current")
        entry = watch.receipts.get(body.request_id)
        if entry is not None:
            return entry if _matches_offer(entry[0], body) else (None, None)
        offer = watch.offers.get(body.request_id)
        return (offer, None) if _matches_offer(offer, body) else (None, None)

    def require_offer(self, body, gateway, auth):
        with self._lock:
            offer, receipt = self._offer(body, gateway, auth)
            if offer is None or offer.method != body.method:
                raise ValueError("hook request is no longer open")
            if body.method == PERMISSION and body.outcome.outcome == "selected":
                kind = offer.options.get(body.outcome.option_id)
                if kind is None:
                    raise ValueError("option was not offered")
                if kind == "allow_always":
                    raise ValueError("Always allow requires a scoped Lens approval rule")
            return receipt

    def claim_reply(self, body, gateway, auth):
        with self._lock:
            receipt = self.require_offer(body, gateway, auth)
            if receipt is not None:
                return receipt, None
            key = (body.watch_id, body.runtime_id, body.stream_incarnation, body.request_id, body.offer_seq)
            if key in self._in_flight_replies:
                raise ValueError("hook reply already in flight")
            self._in_flight_replies.add(key)
            return None, key

    def release_reply(self, claim):
        if claim is None:
            return
        with self._lock:
            self._in_flight_replies.discard(claim)

    def record_receipt(self, body, gateway, auth, receipt):
        """Retire a single offer locally on a terminal/detached HTTP receipt without touching other offers."""
        with self._lock:
            watch = self._watches.get(body.watch_id)
            if (watch is None or watch.stream.auth != auth or watch.runtime != body.runtime_id
                    or watch.incarnation != body.stream_incarnation
                    or watch.stream.target != SessionTarget(gateway, body.agent_id, body.session_id, node=getattr(body, "node", None))):
                return
            offer = watch.offers.get(body.request_id)
            if not _matches_offer(offer, body):
                return
            del watch.offers[body.request_id]
            watch.receipts[body.request_id] = (offer, receipt)
            if len(watch.receipts) > 128:
                watch.receipts.popitem(last=False)
        self.note_settled(body, gateway, receipt, offer=offer)

    def note_settled(self, body, gateway, receipt, *, offer=None, approval_rule_id=None, outcome=None):
        """T-1170 B2: record a terminal HTTP or rule receipt in the asks ledger."""
        if self.asks is None:
            return
        data = receipt.model_dump(by_alias=True, exclude_none=True) if hasattr(receipt, "model_dump") else dict(receipt)
        option = data.get("selectedOptionId") or getattr(getattr(body, "outcome", None), "option_id", None)
        if outcome is None:
            outcome = offer.options.get(option) if offer is not None and option else None
        binding = {"gatewayUrl": gateway, "agentId": body.agent_id, "sessionId": body.session_id}
        try:
            self.asks.record_receipt(binding, body.request_id, data, outcome=outcome, approval_rule_id=approval_rule_id)
        except Exception:
            logger.exception("asks ledger could not record a receipt for %s", body.request_id)

    def rule_offer(self, body, gateway, auth):
        with self._lock:
            try:
                offer, receipt = self._offer(body, gateway, auth)
            except ValueError:
                return None, None
            rule = offer.rule if offer else None
            if (not rule or rule.selector.action_digest != body.action_digest or rule.incarnation != body.stream_incarnation
                    or rule.sequence != body.offer_seq or rule.use.deadline_at_ms <= time.time_ns() // 1_000_000):
                return None, None
            return rule, receipt

    def claim_rule_attempt(self, viewer, rule):
        # Multiple open windows may independently report the same offer. Expired
        # requests cannot dispatch, so only those claims are safe to evict.
        key = viewer, rule.use.key(rule.selector.agent_id)
        now = time.time_ns() // 1_000_000
        with self._lock:
            self._rule_attempts = {k: end for k, end in self._rule_attempts.items() if end > now}
            if key in self._rule_attempts or len(self._rule_attempts) >= 4096:
                return None
            self._rule_attempts[key] = rule.use.deadline_at_ms
            return key

    def release_rule_attempt(self, key):
        with self._lock:
            self._rule_attempts.pop(key, None)

    def stop(self, watch_id):
        with self._lock:
            watch = self._watches.pop(watch_id, None)
            if watch is not None:
                watch.stopped = True
                watch.stream.invalidate()

    def invalidate_all(self, *, renewal=None):
        with self._lock:
            watches, self._watches = self._watches, {}
            if renewal is None:
                self._auto_revision += 1
                self._auto_approve.clear()
                self._auto_attempts.clear()
            else:
                old, new = renewal
                self._auto_approve = {
                    (gateway, agent, node, new)
                    for gateway, agent, node, auth in self._auto_approve
                    if auth == old and old.applies_to(gateway)
                }
                self._auto_attempts = OrderedDict(
                    (((gateway, agent, node, new), session, runtime, request), expiry)
                    for ((gateway, agent, node, auth), session, runtime, request), expiry in self._auto_attempts.items()
                    if auth == old and old.applies_to(gateway)
                )
            for watch in watches.values():
                watch.stopped = True
                watch.stream.invalidate()
                try:
                    watch.publish({"kind": "closed"})
                except Exception:
                    pass
            return self._auto_revision if renewal is None else None
