"""Ephemeral ACP hook envelopes. Only the documented fields cross into Lens."""
from __future__ import annotations

import json
from typing import Annotated, Literal

from pydantic import (
    AfterValidator, ConfigDict, Field, JsonValue, SerializationInfo, StrictBool, ValidationError,
    field_validator, model_serializer, model_validator,
)

from .runtime_telemetry import Counter, Identity, Source, TelemetryWire

PERMISSION = "session/request_permission"
ELICITATION = "elicitation/create"
SNAPSHOT = "acp.requests.snapshot"
OPEN = "acp.request"
SETTLED = "acp.request.settled"
HOOK_FRAMES = (SNAPSHOT, OPEN, SETTLED)
# The Gateway cannot read the open requests now. Its next snapshot says what is open.
UNAVAILABLE = "acp.requests.unavailable"
Method = Literal["session/request_permission", "elicitation/create"]
Text = Annotated[str, Field(strict=True, min_length=1, max_length=8192)]


def _segment(value: str) -> str:
    if value in (".", ".."):
        raise ValueError("invalid route identifier")
    return value


def _bounded_json(value):
    if len(json.dumps(value, ensure_ascii=False, allow_nan=False).encode()) > 32_768:
        raise ValueError("hook field exceeds size limit")
    return value


Segment = Annotated[Identity, AfterValidator(_segment)]
BoundedJson = Annotated[JsonValue, AfterValidator(_bounded_json)]
BoundedMap = Annotated[dict[str, JsonValue], AfterValidator(_bounded_json)]


class HookWire(TelemetryWire):
    model_config = ConfigDict(hide_input_in_errors=True)


class HookArgs(HookWire):
    model_config = ConfigDict(extra="forbid")


class HookScope(HookArgs):
    gateway_url: str
    agent_id: Identity
    session_id: Segment
    node: Identity | None = None


class HookWatch(HookScope):
    watch_id: Source


class HookUnwatch(HookArgs):
    watch_id: Source


class HookCappedLane(HookArgs):
    agent_id: Identity
    session_id: Segment
    node: Identity | None = None


class HookCapacity(HookArgs):
    """B2: the renderer reports lanes it left unwatched at the 64-watch cap."""
    gateway_url: str
    watched: int
    capped: list[HookCappedLane] = []


class AsksListArgs(HookArgs):
    after_seq: int = 0


class AsksListResult(HookWire):
    head_seq: int
    records: list[dict]
    tombstones: list[dict]
    full_reload: bool


class _Selected(HookArgs):
    outcome: Literal["selected"]
    option_id: Identity


class _Cancelled(HookArgs):
    outcome: Literal["cancelled"]


class HookReply(HookWatch):
    runtime_id: Identity
    request_id: Segment
    stream_incarnation: Identity
    offer_seq: Counter
    method: Method
    outcome: _Selected | _Cancelled | None = None
    action: Literal["accept", "decline", "cancel"] | None = None
    content: BoundedMap | None = None

    @model_validator(mode="after")
    def check_answer(self):
        if self.method == PERMISSION:
            valid = self.outcome is not None and self.action is None and self.content is None
        else:
            valid = self.outcome is None and self.action is not None and (self.action == "accept" or self.content is None)
        if not valid:
            raise ValueError("invalid hook response for this method")
        return self

    def payload(self):
        return self.model_dump(by_alias=True, exclude_none=True, include={"runtime_id", "method", "action", "content", "outcome"})


class _Option(HookWire):
    option_id: Identity
    name: Text
    kind: Literal["allow_once", "allow_always", "reject_once", "reject_always"]


class _Tool(HookWire):
    tool_call_id: Identity
    title: Text
    kind: Identity | None = None
    raw_input: BoundedJson | None = None
    content: BoundedJson | None = None

    @model_serializer(mode="plain")
    def _serialize_tool(self, info: SerializationInfo) -> dict[str, object]:
        by_alias = info.by_alias
        out: dict[str, object] = {
            ("toolCallId" if by_alias else "tool_call_id"): self.tool_call_id,
            "title": self.title,
        }
        if self.kind is not None:
            out["kind"] = self.kind
        if "raw_input" in self.model_fields_set:
            out["rawInput" if by_alias else "raw_input"] = self.raw_input
        if "content" in self.model_fields_set:
            out["content"] = self.content
        return out


class _Permission(HookWire):
    session_id: Segment
    tool_call: _Tool
    options: list[_Option] = Field(min_length=1, max_length=128)


class _Elicitation(HookWire):
    session_id: Segment | None = Field(default=None, exclude=True)
    mode: Literal["url", "form"]
    message: Text
    requested_schema: BoundedMap | None = None
    url: Text | None = None
    elicitation_id: Identity | None = None

    @model_validator(mode="before")
    @classmethod
    def check_explicit_session_id(cls, data):
        if isinstance(data, dict):
            has_camel = "sessionId" in data
            has_snake = "session_id" in data
            if has_camel and has_snake and data["sessionId"] != data["session_id"]:
                raise ValueError("conflicting inner session id")
            if (has_camel and data["sessionId"] is None) or (has_snake and data["session_id"] is None):
                raise ValueError("invalid inner session id")
        return data


class _Lane(HookWire):
    agent_id: Identity
    session_id: Segment
    runtime_id: Identity


Digest = Annotated[str, Field(strict=True, pattern=r"^[a-f0-9]{64}$")]


class RuleContext(HookArgs):
    """Optional Gateway-attested rule authority context (Stage 2)."""
    project_id: Identity
    tool_id: Identity
    mcp_server: Identity | None = None
    mcp_tool: Identity | None = None
    action_digest: Digest
    provenance: Literal["native_hook", "native_acp"]


class HookRuleRequest(HookWatch):
    runtime_id: Identity
    request_id: Segment
    action_digest: Digest
    stream_incarnation: Identity
    offer_seq: Counter


class _PromptedBy(HookWire):
    peer_node: Identity
    caller_name: Identity
    caller_qualified: Identity
    at: Counter


class _Open(_Lane):
    request_id: Segment
    harness: Identity
    method: Method
    created_at_ms: Counter
    # Absent or null for an untimed request (no-timer fix): it waits until answered.
    deadline_at_ms: Counter | None = None
    deadline_ms: Counter | None = None
    params: _Permission | _Elicitation
    rule_context: RuleContext | None = None
    prompted_by: _PromptedBy | None = None
    # Unratified Gateway extras (such as policyContext or lensRuleContext)
    # remain discarded; only ratified top-level ruleContext crosses the wire.

    @model_validator(mode="before")
    @classmethod
    def strip_elicitation_rule_context(cls, data):
        if isinstance(data, dict) and data.get("method") == ELICITATION:
            return {k: v for k, v in data.items() if k not in ("ruleContext", "rule_context")}
        return data

    @model_validator(mode="after")
    def check_deadline_pair(self):
        # Timed requests carry both deadline fields; untimed carry neither. A one-sided pair is
        # refused rather than guessed at (the TS reader refuses the same rows).
        if (self.deadline_ms is None) != (self.deadline_at_ms is None):
            raise ValueError("deadlineMs and deadlineAtMs must both be present or both absent")
        return self

    @model_validator(mode="after")
    def check_params(self):
        if self.method == PERMISSION and isinstance(self.params, _Permission):
            ids = [option.option_id for option in self.params.options]
            if self.params.session_id == self.session_id and len(ids) == len(set(ids)):
                return self
        if self.method == ELICITATION and isinstance(self.params, _Elicitation):
            if self.params.session_id is not None and self.params.session_id != self.session_id:
                raise ValueError("foreign inner session id")
            if ((self.params.mode == "url" and self.params.url)
                    or (self.params.mode == "form" and self.params.requested_schema is not None)):
                return self
        raise ValueError("invalid parameters for scoped hook method")


class HookSnapshot(_Lane):
    items: list[_Open] = Field(max_length=512)


HookDeliveryError = Literal["persistence_failed", "request_detached"]


class _NativeEvidence(HookWire):
    tracker_continuous: StrictBool
    # The daemon omits unknown values; absent and null both mean unknown.
    key_input_after_ask: StrictBool | None = None
    empty_answers: StrictBool | None = None
    elapsed_ms: Annotated[float, Field(strict=True, ge=0, allow_inf_nan=False)]

    @model_serializer(mode="wrap")
    def _serialize_evidence(self, handler, info: SerializationInfo) -> dict[str, object]:
        result = handler(self)
        # Null is meaningful (evidence unavailable / answers unreported) and must survive exclude_none.
        for field, alias, value in (
            ("key_input_after_ask", "keyInputAfterAsk", self.key_input_after_ask),
            ("empty_answers", "emptyAnswers", self.empty_answers),
        ):
            if value is None:
                result[field if info.by_alias is False else alias] = None
        return result


class HookReceipt(HookWire):
    request_id: Segment
    state: Literal["settled", "dismissed", "expired", "delivery_unknown"]
    resolved_by: Identity
    settled_at_ms: Counter
    selected_option_id: Identity | None = None
    error: HookDeliveryError | None = None
    native_evidence: _NativeEvidence | None = Field(default=None, exclude_if=lambda value: value is None)

    @field_validator("native_evidence", mode="before")
    @classmethod
    def _read_native_evidence(cls, value):
        if value is None:
            return None
        try:
            return _NativeEvidence.model_validate(value)
        except ValidationError:
            return None


class HookReplyReceipt(HookReceipt):
    """Reply-command receipt carrying backend-attested first-winner provenance."""
    first_winner: StrictBool

    @classmethod
    def from_receipt(cls, receipt: HookReceipt, *, first_winner: bool) -> "HookReplyReceipt":
        return cls(
            request_id=receipt.request_id,
            state=receipt.state,
            resolved_by=receipt.resolved_by,
            settled_at_ms=receipt.settled_at_ms,
            selected_option_id=receipt.selected_option_id,
            error=receipt.error,
            native_evidence=receipt.native_evidence,
            first_winner=first_winner,
        )


class _Cursor(_Lane):
    stream_incarnation: Identity
    seq: Counter


def _dump(model):
    return model.model_dump(by_alias=True, exclude_none=True)


def parse_snapshot(value, *, agent_id: str, session_id: str):
    snapshot = HookSnapshot.model_validate(value)
    if (snapshot.agent_id, snapshot.session_id) != (agent_id, session_id):
        raise ValueError("foreign hook snapshot")
    ids = set()
    for item in snapshot.items:
        if ((item.agent_id, item.session_id, item.runtime_id) != (agent_id, session_id, snapshot.runtime_id)
                or item.request_id in ids):
            raise ValueError("foreign or duplicate hook in snapshot")
        ids.add(item.request_id)
    return _dump(snapshot)


def parse_frame(value, agent_id: str, session_id: str):
    kind = value.get("t")
    cursor = _Cursor.model_validate(value)
    if (cursor.agent_id, cursor.session_id) != (agent_id, session_id):
        raise ValueError("foreign hook stream")
    if kind == SNAPSHOT:
        payload = parse_snapshot(value, agent_id=agent_id, session_id=session_id)
    elif kind == OPEN:
        payload = _dump(_Open.model_validate(value))
    elif kind == SETTLED:
        payload = _dump(HookReceipt.model_validate(value))
    else:
        raise ValueError("unexpected hook frame")
    return {"t": kind, **_dump(cursor), **payload}
