"""Exercise explicit and rule-based approval against a scoped fake Gateway."""
import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest

from lens_nexus.config import NexusAuth
from lens_nexus.models.hook_requests import HookRuleRequest, HookWatch, parse_frame
from lens_nexus.transport.hook_requests import HookStream
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.hook_watches import HookWatchRegistry
from .test_hook_requests import ITEM, LANE, SCOPE

URL = "http://127.0.0.1:1"
AUTH = NexusAuth(gateway=URL, bearer="scoped-fixture")
WATCH = {**LANE, "gatewayUrl": URL, "watchId": "w"}
DIGEST = "ab" * 32


@pytest.fixture
def dispatch(tmp_path, monkeypatch):
    value = NexusBackend.__new__(NexusBackend)
    value._host = SimpleNamespace(require_capability=Mock(), storage_dir=tmp_path)
    value._hook_watches = HookWatchRegistry()
    value._captured_source = AsyncMock(return_value=(None, URL, AUTH))
    value._read_viewer = Mock(return_value=("aa" * 32, "fixture"))
    value._check_captured_source = AsyncMock()
    value._portable_scope = (URL, AUTH.bearer, None, None)
    value._session_source_generation = "proof"
    value._require_portable_session_write_auth = Mock()
    wires, posts = [], []
    async def run(stream, emit):
        wires.append(emit)
        await asyncio.Event().wait()
    monkeypatch.setattr(HookStream, "run", run)
    value._hook_watches.start(HookWatch(**WATCH), URL, AUTH, lambda e: None)
    for _ in range(200):
        if wires:
            break
        time.sleep(0.005)
    assert wires
    stream = {"streamIncarnation": "test", "seq": 0, **SCOPE}
    opts = {"status": 200, "actor": "lens"}
    async def handler(req):
        import json
        body = json.loads(req.content)
        posts.append((req.url.path, body))
        if opts.get("after_send"):
            opts["after_send"]()
        if opts["status"] == 502:
            return httpx.Response(502)
        if opts["status"] == 503:
            return httpx.Response(503, json={"error": opts.get("error", "request_detached")})
        receipt = {"requestId": req.url.path.split("/")[-2], "state": "settled", "resolvedBy": opts["actor"],
                   "settledAtMs": 12345}
        if opts["status"] == 409:
            receipt["error"] = "already_settled"
        return httpx.Response(opts["status"], json=receipt)
    value._client = AsyncMock(side_effect=lambda: (httpx.AsyncClient(base_url=URL, headers=AUTH.headers_for(URL),
                                                    transport=httpx.MockTransport(handler)), URL))
    def opening(rid, *, ctx=None, extra_opts=()):
        item = {**ITEM, "requestId": rid, "deadlineAtMs": int(time.time() * 1000) + 60_000,
                "params": {**ITEM["params"], "options": [*ITEM["params"]["options"], *extra_opts]}}
        frame = parse_frame({"t": "acp.requests.snapshot", **stream, "items": [item]}, "a_test", "s_test")
        if ctx is not None:
            # Synthetic trusted adapter, after the production wire allowlist.
            frame["items"][0]["lensRuleContext"] = ctx
        wires[0]({"kind": "frame", "frame": frame})
        return HookRuleRequest(**WATCH, runtimeId="r_test", requestId=rid, actionDigest=DIGEST, streamIncarnation="test", offerSeq=0)
    fixture = SimpleNamespace(backend=value, opening=opening, opts=opts, posts=posts, emit=wires[0])
    yield fixture
    value._hook_watches.invalidate_all()


CONTEXT = {"projectId": "p1", "toolId": "Bash", "actionDigest": DIGEST, "commandLabel": "Fixture action"}


@pytest.mark.parametrize("context,extra", [
    (None, []), ({**CONTEXT, "version": 2}, []), ({**CONTEXT, "actionDigest": "invalid"}, []),
    (CONTEXT, [{"optionId": "other", "name": "Other allow", "kind": "allow_once"}]),
])
def test_untrusted_or_ambiguous_stays_manual(dispatch, context, extra):
    req = dispatch.opening("test", ctx=context, extra_opts=extra)
    result = asyncio.run(dispatch.backend.hook_request_always_allow(req, None))
    assert result.status == "unavailable" and not dispatch.posts


def test_only_winning_manual_reply_can_create_then_auto_use_once(dispatch):
    b = dispatch.backend
    req = dispatch.opening("first", ctx=CONTEXT)
    assert asyncio.run(b.hook_request_try_rule(req, None)).status == "no_match"
    result = asyncio.run(b.hook_request_always_allow(req, None))
    assert result.status == "answered" and result.rule_saved
    req2 = dispatch.opening("second", ctx=CONTEXT)
    auto = asyncio.run(b.hook_request_try_rule(req2, None))
    assert auto.status == "answered" and auto.rule_id == result.rule_id
    asyncio.run(b.hook_request_try_rule(req2, None))
    assert [path.split("/")[-2] for path, _ in dispatch.posts] == ["first", "second"]
    assert all(body == {"runtimeId": "r_test", "method": ITEM["method"],
                        "outcome": {"outcome": "selected", "optionId": "o1"}} for _, body in dispatch.posts)


@pytest.mark.parametrize("status,actor,outcome,error", [
    (409, "lens", "already_settled", None),
    (409, "tui", "already_settled", None),
    (502, "lens", "delivery_unknown", None),
    (503, "lens", "delivery_unknown", "request_detached"),
    (503, "lens", "delivery_unknown", "persistence_failed"),
])
def test_conflict_or_unconfirmed_never_saves(dispatch, status, actor, outcome, error):
    b = dispatch.backend
    dispatch.opts.update(status=status, actor=actor, error=error)
    result = asyncio.run(b.hook_request_always_allow(dispatch.opening("first", ctx=CONTEXT), None))
    assert result.status == outcome and not result.rule_saved
    assert asyncio.run(b.hook_request_try_rule(dispatch.opening("second", ctx=CONTEXT), None)).status == "no_match"
    assert len(dispatch.posts) == 1


def test_stale_viewer_after_send_does_not_save(dispatch):
    b = dispatch.backend
    dispatch.opts["after_send"] = lambda: setattr(b._read_viewer, "return_value", None)
    result = asyncio.run(b.hook_request_always_allow(dispatch.opening("first", ctx=CONTEXT), None))
    assert not result.rule_saved
    b._read_viewer.return_value = ("aa" * 32, "fixture")
    assert asyncio.run(b.hook_request_try_rule(dispatch.opening("second", ctx=CONTEXT), None)).status == "no_match"


@pytest.mark.parametrize("field", ["policyContext", "lensRuleContext"])
@pytest.mark.parametrize("snapshot", [True, False])
def test_unratified_gateway_fields_cannot_enable_rules(field, snapshot):
    item = {**ITEM, field: {**CONTEXT, **({"version": 1, "command": "fixture"} if field == "policyContext" else {})}}
    cursor = {**SCOPE, "streamIncarnation": "test"}
    raw = ({"t": "acp.requests.snapshot", **cursor, "seq": 0, "items": [item]} if snapshot else
           {"t": "acp.request", **cursor, "seq": 1, **item})
    frame = parse_frame(raw, "a_test", "s_test")
    projected = frame["items"][0] if snapshot else frame
    assert "policyContext" not in projected and "lensRuleContext" not in projected


def test_stale_stream_witness_or_mismatched_digest_never_dispatch(dispatch):
    b = dispatch.backend
    offer = dispatch.opening("known", ctx=CONTEXT)
    for updates in ({"offer_seq": 1}, {"stream_incarnation": "old"}, {"runtime_id": "other"},
                    {"agent_id": "other"}, {"action_digest": "cd" * 32}, {"watch_id": "old"}):
        stale = offer.model_copy(update=updates)
        assert asyncio.run(b.hook_request_always_allow(stale, None)).status == "unavailable"
    assert not dispatch.posts


def test_management_survives_watch_close_and_never_uses_renderer_viewer(dispatch):
    from lens_nexus_plugin.hook_rule_commands import RuleGateway, RuleId, RuleToggle
    b = dispatch.backend
    req = dispatch.opening("first", ctx=CONTEXT)
    saved = asyncio.run(b.hook_request_always_allow(req, None))
    b._hook_watches.stop("w")
    args = RuleGateway(expectedGatewayUrl=URL)
    assert asyncio.run(b.approval_rules_list(args, None)).rules[0]["id"] == saved.rule_id
    toggle = RuleToggle(expectedGatewayUrl=URL, ruleId=saved.rule_id, enabled=False)
    asyncio.run(b.approval_rule_set_enabled(toggle, None))
    assert not asyncio.run(b.approval_rules_list(args, None)).rules[0]["enabled"]
    with pytest.raises(ValueError):
        RuleGateway(expectedGatewayUrl=URL, viewer="other")
    b._read_viewer.return_value = None
    assert not asyncio.run(b.approval_rules_list(args, None)).available
    with pytest.raises(Exception):
        asyncio.run(b.approval_rule_delete(RuleId(expectedGatewayUrl=URL, ruleId=saved.rule_id), None))
    b._read_viewer.return_value = ("aa" * 32, "fixture")
    asyncio.run(b.approval_rule_delete(RuleId(expectedGatewayUrl=URL, ruleId=saved.rule_id), None))
    assert not asyncio.run(b.approval_rules_list(args, None)).rules


def test_revoked_between_reservation_and_dispatch_does_not_post(dispatch, monkeypatch):
    from lens_nexus_plugin.approval_rules import ApprovalRuleStore
    b = dispatch.backend
    saved = asyncio.run(b.hook_request_always_allow(dispatch.opening("first", ctx=CONTEXT), None))
    dispatchable = ApprovalRuleStore.dispatchable
    def revoke_then_dispatch(store, viewer, token):
        assert store.set_enabled(viewer, saved.rule_id, False)
        return dispatchable(store, viewer, token)
    monkeypatch.setattr(ApprovalRuleStore, "dispatchable", revoke_then_dispatch)
    assert asyncio.run(b.hook_request_try_rule(dispatch.opening("second", ctx=CONTEXT), None)).status == "no_match"
    assert len(dispatch.posts) == 1


def test_simultaneous_explicit_rule_creation_dispatches_only_once(dispatch, monkeypatch):
    from lens_nexus_plugin import hook_rule_commands
    async def scenario():
        started, finish = asyncio.Event(), asyncio.Event()
        original = hook_rule_commands.send_hook_reply
        async def hold(client, reply):
            started.set()
            await finish.wait()
            return await original(client, reply)
        monkeypatch.setattr(hook_rule_commands, "send_hook_reply", hold)
        b = dispatch.backend
        req = dispatch.opening("first", ctx=CONTEXT)
        one = asyncio.create_task(b.hook_request_always_allow(req, None))
        await asyncio.wait_for(started.wait(), 1)
        assert (await b.hook_request_always_allow(req, None)).status == "busy"
        finish.set()
        assert (await one).rule_saved
        assert len(dispatch.posts) == 1
    asyncio.run(scenario())


@pytest.mark.parametrize("changed", ["projectId", "toolId", "actionDigest"])
def test_different_scope_or_action_does_not_match(dispatch, changed):
    b = dispatch.backend
    assert asyncio.run(b.hook_request_always_allow(dispatch.opening("first", ctx=CONTEXT), None)).rule_saved
    ctx = {**CONTEXT, changed: "ef" * 32}
    req = dispatch.opening("second", ctx=ctx).model_copy(update={"action_digest": ctx["actionDigest"]})
    assert asyncio.run(b.hook_request_try_rule(req, None)).status == "no_match"
    assert len(dispatch.posts) == 1

def test_settlement_preceding_200_can_echo_selected_option(dispatch):
    b = dispatch.backend
    req = dispatch.opening("first", ctx=CONTEXT)
    def settle():
        dispatch.emit({"kind": "frame", "frame": {
            **SCOPE, "t": "acp.request.settled", "seq": 1, "streamIncarnation": "test",
            "requestId": "first", "state": "settled", "resolvedBy": "lens", "settledAtMs": 12345, "selectedOptionId": "o1",
        }})
    dispatch.opts["after_send"] = settle
    result = asyncio.run(b.hook_request_always_allow(req, None))
    assert result.status == "answered" and result.rule_saved


@pytest.mark.parametrize("ctx", [None, CONTEXT])
def test_native_allow_always_requires_a_lens_rule_but_offered_reject_still_works(dispatch, ctx):
    from lens_nexus.models.hook_requests import HookReply
    b = dispatch.backend
    dispatch.opening("manual", ctx=ctx, extra_opts=[
        {"optionId": "persistent", "kind": "allow_always", "name": "Allow always"},
        {"optionId": "deny", "kind": "reject_always", "name": "Deny always"},
    ])
    def choose(option):
        return HookReply(**WATCH, runtimeId="r_test", requestId="manual", streamIncarnation="test", offerSeq=0,
                         method=ITEM["method"], outcome={"outcome": "selected", "optionId": option})
    with pytest.raises(ValueError, match="scoped"):
        asyncio.run(b.hook_request_reply(choose("persistent"), None))
    assert not dispatch.posts
    assert asyncio.run(b.hook_request_reply(choose("deny"), None)).state == "settled"
    assert dispatch.posts[-1][1]["outcome"]["optionId"] == "deny"


def test_untimed_request_can_use_a_rule_exactly_once(dispatch):
    """No-timer fix: an untimed request still auto-allows through a saved rule, once."""
    b = dispatch.backend
    req = dispatch.opening("first", ctx=CONTEXT)
    assert asyncio.run(b.hook_request_always_allow(req, None)).rule_saved
    item = {k: v for k, v in ITEM.items() if k not in ("deadlineMs", "deadlineAtMs")}
    item = {**item, "requestId": "untimed", "createdAtMs": int(time.time() * 1000)}
    stream = {"streamIncarnation": "test", "seq": 0, **SCOPE}
    frame = parse_frame({"t": "acp.requests.snapshot", **stream, "items": [item]}, "a_test", "s_test")
    frame["items"][0]["lensRuleContext"] = CONTEXT
    dispatch.emit({"kind": "frame", "frame": frame})
    req2 = HookRuleRequest(**WATCH, runtimeId="r_test", requestId="untimed", actionDigest=DIGEST,
                           streamIncarnation="test", offerSeq=0)
    assert asyncio.run(b.hook_request_try_rule(req2, None)).status == "answered"
    asyncio.run(b.hook_request_try_rule(req2, None))
    assert [path.split("/")[-2] for path, _ in dispatch.posts] == ["first", "untimed"]


def test_untimed_request_older_than_the_rule_window_stays_manual(dispatch):
    b = dispatch.backend
    req = dispatch.opening("first", ctx=CONTEXT)
    assert asyncio.run(b.hook_request_always_allow(req, None)).rule_saved
    item = {k: v for k, v in ITEM.items() if k not in ("deadlineMs", "deadlineAtMs")}
    item = {**item, "requestId": "old", "createdAtMs": int(time.time() * 1000) - 11 * 60 * 1000}
    stream = {"streamIncarnation": "test", "seq": 0, **SCOPE}
    frame = parse_frame({"t": "acp.requests.snapshot", **stream, "items": [item]}, "a_test", "s_test")
    frame["items"][0]["lensRuleContext"] = CONTEXT
    dispatch.emit({"kind": "frame", "frame": frame})
    req2 = HookRuleRequest(**WATCH, runtimeId="r_test", requestId="old", actionDigest=DIGEST,
                           streamIncarnation="test", offerSeq=0)
    assert asyncio.run(b.hook_request_try_rule(req2, None)).status != "answered"
    assert [path.split("/")[-2] for path, _ in dispatch.posts] == ["first"]


def test_review_partial_duration_must_not_extend_auto_dispatch(dispatch):
    b = dispatch.backend
    req = dispatch.opening("first", ctx=CONTEXT)
    assert asyncio.run(b.hook_request_always_allow(req, None)).rule_saved
    item = {**ITEM, "deadlineAtMs": None, "deadlineMs": 1000,
            "requestId": "partial", "createdAtMs": int(time.time() * 1000) - 60_000}
    try:  # a one-sided deadline pair is refused at the wire, like other invalid items
        frame = parse_frame({"t": "acp.requests.snapshot", "streamIncarnation": "test",
                             "seq": 0, **SCOPE, "items": [item]}, "a_test", "s_test")
    except ValueError:
        frame = None
    if frame and frame.get("items"):
        frame["items"][0]["lensRuleContext"] = CONTEXT
        dispatch.emit({"kind": "frame", "frame": frame})
        partial = HookRuleRequest(**WATCH, runtimeId="r_test", requestId="partial",
                                  actionDigest=DIGEST, streamIncarnation="test", offerSeq=0)
        asyncio.run(b.hook_request_try_rule(partial, None))
    assert [path.split("/")[-2] for path, _ in dispatch.posts] == ["first"]
