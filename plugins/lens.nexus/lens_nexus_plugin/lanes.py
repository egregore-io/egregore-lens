"""The Nexus plugin's lanes on the Lens event bus (B1).

The plugin is a Nexus client. What it learns from the Gateway it publishes into
its own declared lanes (lens-plugin.json#lanes); Lens's bus delivers them. The
renderer subscribes per lane instead of the old ``nexus:fleet`` channel and the
``transcript_updated`` session-stream op.

* ``lens.nexus/agents`` (now): fleet status and lifecycle frames, keyed by
  ``<gateway>|<agent>``; also ``loops.changed``.
* ``lens.nexus/messages`` (event): message notices, ids and state only, never
  the text (plan §12).
* ``lens.nexus/link`` (now): the plugin's own connection to the Gateway.
* ``lens.nexus/transcripts`` (now): per-session "new turns exist" heads.
"""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)

LANE_AGENTS = "lens.nexus/agents"
LANE_MESSAGES = "lens.nexus/messages"
LANE_LINK = "lens.nexus/link"
LANE_TRANSCRIPTS = "lens.nexus/transcripts"

#: message fields that are identity and state; anything else (text, bodies,
#: attachments) stays in Nexus and is read through the plugin's own calls.
_MESSAGE_FIELDS = (
    "kind", "topic", "thread", "dm", "from", "to", "messageId", "id", "seq",
    "ts", "at", "gatewayUrl", "scope", "target", "sessionId", "agentId",
)


def message_notice(event: dict[str, Any], gateway: str) -> dict[str, Any]:
    notice = {name: event[name] for name in _MESSAGE_FIELDS if name in event}
    if gateway and "gatewayUrl" not in notice:
        notice["gatewayUrl"] = gateway
    return notice


def _agent_key(gateway: str, event: dict[str, Any]) -> str:
    data = event.get("data") if isinstance(event.get("data"), dict) else {}
    who = (event.get("agentId") or data.get("agentId") or event.get("sessionId")
           or data.get("sessionId") or event.get("lifecycle") or event.get("topic") or "fleet")
    return f"{gateway}|{who}"


def route_fleet_event(lanes: Any, gateway: str, event: dict[str, Any]) -> None:
    """Publish one event the fleet reader received (or a local synthetic one)."""
    if lanes is None:
        return
    kind = event.get("kind")
    try:
        if kind == "harness.installation" or event.get("topic") == "sys.harness.installation":
            from .bridge_models import NexusHarnessInstallJob

            raw = event.get("job", event.get("data", event))
            if not isinstance(raw, dict):
                return
            # This lane is mirrored to phones. Never include sign-in URLs, codes,
            # diagnostics, or arbitrary fields even if the server returns them.
            fields = ("jobId", "kind", "revision", "state", "doneBytes", "totalBytes")
            try:
                job = NexusHarnessInstallJob.model_validate({k: raw[k] for k in fields if k in raw})
            except ValueError:
                return
            lanes.set_now(LANE_AGENTS, "fleet.event", f"install|{gateway}|{job.kind}", {
                "kind": "harness.installation", "gatewayUrl": gateway,
                "job": job.model_dump(by_alias=True, exclude_none=False, exclude={"sign_in", "details", "reason"}),
            })
        elif kind == "loops_changed":
            lanes.set_now(LANE_AGENTS, "loops.changed", "loops", event)
        elif kind == "roster_changed":
            # audit B7: the Gateway's members/events stream.
            where = event.get("gatewayUrl") or gateway
            keys = event.get("keys") or ()
            if "permissions" in keys:
                # Independent last-write-wins slots: a fleet update must not
                # evict an unread approval, nor vice versa.
                lanes.set_now(LANE_AGENTS, "roster.changed", f"permissions|{where}",
                              {**event, "keys": ["permissions"]})
                remaining = [key for key in keys if key != "permissions"]
                if not remaining:
                    return
                event = {**event, "keys": remaining}
            lanes.set_now(LANE_AGENTS, "roster.changed", f"roster|{where}", event)
            if "peer-links" in (event.get("keys") or ()):
                lanes.set_now(LANE_LINK, "peer-links.changed", f"peer-links|{where}", event)
        elif kind == "gateway_connection":
            lanes.set_now(LANE_LINK, "gateway.connection", f"connection|{event.get('gatewayUrl') or gateway}", event)
        elif kind == "gateway_push_capability":
            lanes.set_now(LANE_LINK, "gateway.push-capability", f"push-capability|{event.get('gatewayUrl') or gateway}", event)
        elif kind == "message":
            notice = message_notice(event, gateway)
            lanes.publish(LANE_MESSAGES, "message.notice", notice,
                          key=str(notice.get("messageId") or notice.get("id") or "") or None,
                          src={"system": "nexus", "ref": str(event.get("topic") or "message")})
        else:
            if event.get("topic") == "sys.agent.lifecycle" and gateway and not event.get("gatewayUrl"):
                event = {**event, "gatewayUrl": gateway}
            lanes.set_now(LANE_AGENTS, "fleet.event", _agent_key(gateway, event), event)
    except Exception:  # a refused or failed publish never takes the reader down
        logger.exception("lens.nexus lane publish failed for kind=%s topic=%s", kind, event.get("topic"))


def route_session_mutation(lanes: Any, payload: dict[str, Any]) -> bool:
    """``transcript_updated`` goes to its lane; returns False for every other op."""
    if lanes is None or payload.get("op") != "transcript_updated":
        return False
    try:
        lanes.set_now(LANE_TRANSCRIPTS, "transcript.updated", str(payload.get("session") or ""), payload)
    except Exception:
        logger.exception("lens.nexus transcript lane publish failed for %s", payload.get("session"))
    return True
