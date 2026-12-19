"""Approve the exact displayed Gateway offer with a proved viewer's local rule."""
import logging
import sqlite3
from typing import Literal

from pydantic import StrictBool

from lens.plugin import PluginCommandError
from lens_nexus.errors import NexusProtocolError
from lens_nexus.models.hook_requests import HookArgs, HookReceipt, HookReply, HookRuleRequest, HookWire, Identity, PERMISSION
from lens_nexus.transport.hook_requests import HookResponseRefused, send_hook_reply
from .approval_rules import ApprovalRuleStore


class RuleGateway(HookArgs):
    expected_gateway_url: str


class RuleId(RuleGateway):
    rule_id: Identity


class RuleToggle(RuleId):
    enabled: StrictBool


class RuleList(HookWire):
    available: bool
    rules: list[dict]
    receipts: list[dict]


class RuleResult(HookWire):
    status: Literal["no_match", "busy", "unavailable", "answered", "already_settled", "delivery_unknown"]
    receipt: HookReceipt | None = None
    rule_id: str | None = None
    rule_saved: bool = False


async def apply_offer(backend, body: HookRuleRequest, *, always: bool):
    gateway, auth = await backend._hook_source(body)
    proved = backend._read_viewer(gateway)
    if proved is None:
        return RuleResult(status="unavailable")
    current = backend._rail_current(gateway, auth, backend._session_source_generation, proved)
    viewer = proved[0]
    watches = backend._hook_watches
    client, url = await backend._client()
    async with client:
        backend._check_captured_http_auth(client, url, (gateway, auth))
        backend._require_portable_session_write_auth(gateway)
        offer, receipt = watches.rule_offer(body, gateway, auth)
        if offer is None or not current():
            return RuleResult(status="unavailable")
        if receipt is not None:
            return RuleResult(status="already_settled", receipt=receipt)
        reply = HookReply(
            watch_id=body.watch_id, gateway_url=gateway, agent_id=offer.selector.agent_id,
            session_id=offer.use.session_id, runtime_id=offer.use.runtime_id, request_id=offer.use.request_id,
            stream_incarnation=offer.incarnation, offer_seq=offer.sequence,
            method=PERMISSION, outcome={"outcome": "selected", "optionId": offer.option_id},
        )
        store = ApprovalRuleStore(backend._host.storage_dir, host_data=getattr(backend._host, "data", None))
        claim = watches.claim_rule_attempt(viewer, offer)
        if claim is None:
            return RuleResult(status="busy")
        token = rule_id = None
        sent = False
        outcome = "failed"
        try:
            if not always:
                token = store.reserve(viewer, offer.selector, offer.use)
                if not token:
                    return RuleResult(status="no_match")
            if not current() or watches.rule_offer(body, gateway, auth) != (offer, None):
                return RuleResult(status="unavailable")
            if token:
                rule_id = store.dispatchable(viewer, token)
                if rule_id is None:
                    return RuleResult(status="no_match")
            sent = True
            outcome = "delivery_unknown"
            evidence = await send_hook_reply(client, reply)
            receipt = evidence.receipt
            if receipt.state == "delivery_unknown":
                watches.record_receipt(reply, gateway, auth, receipt)
                return RuleResult(status="delivery_unknown", receipt=receipt, rule_id=rule_id)
            if not evidence.first_winner or receipt.state in ("dismissed", "expired"):
                outcome = "already_settled"
                return RuleResult(status=outcome, receipt=receipt, rule_id=rule_id)
            if receipt.state != "settled" or receipt.selected_option_id not in (None, offer.option_id):
                return RuleResult(status="delivery_unknown", rule_id=rule_id)
            outcome = "applied"
            rule = None
            if always:
                # Receipt arrival can follow the WS settlement. The same original
                # offer must still belong to this watch and this proved source.
                await backend._check_captured_source(gateway, auth)
                observed, terminal = watches.rule_offer(body, gateway, auth)
                corroborated = terminal is None or (
                    terminal.state == receipt.state and terminal.resolved_by == receipt.resolved_by
                    and terminal.settled_at_ms == receipt.settled_at_ms
                    and terminal.selected_option_id in (None, offer.option_id)
                )
                if current() and observed == offer and corroborated:
                    rule = store.create_confirmed(viewer, offer.selector, offer.use, offer.option_id,
                                                  receipt.model_dump(by_alias=True, exclude_none=True), first_winner=True)
            answered_by = rule["id"] if rule else rule_id
            # T-1170 B2: the asks ledger records which Lens rule answered.
            note_settled = getattr(watches, "note_settled", None)
            if note_settled is not None:
                note_settled(reply, gateway, receipt, approval_rule_id=answered_by, outcome="allow_once")
            return RuleResult(status="answered", receipt=receipt, rule_saved=bool(rule and rule["enabled"]),
                              rule_id=answered_by)
        except HookResponseRefused:
            outcome = "failed"
            return RuleResult(status="unavailable", rule_id=rule_id)
        except PluginCommandError:
            return RuleResult(status="unavailable")
        except (NexusProtocolError, sqlite3.Error, OSError):
            if outcome == "applied":
                return RuleResult(status="answered", receipt=receipt, rule_id=rule_id)
            return RuleResult(status="delivery_unknown" if sent else "unavailable", rule_id=rule_id)
        finally:
            if not sent:
                watches.release_rule_attempt(claim)
            if token:
                try:
                    store.finish(viewer, token, outcome)
                except (sqlite3.Error, OSError):
                    # The durable reservation still precludes replay.
                    logging.getLogger(__name__).warning("Could not finalize an approval-rule use receipt")


async def management_scope(backend, body):
    backend._host.require_capability("events:hook-requests")
    _, gateway, auth = await backend._captured_source(body.expected_gateway_url, mismatch="Rules Gateway changed")
    proved = backend._read_viewer(gateway)
    if proved and backend._rail_current(gateway, auth, backend._session_source_generation, proved)():
        return ApprovalRuleStore(backend._host.storage_dir, host_data=getattr(backend._host, "data", None)), proved[0]
    return None, None
