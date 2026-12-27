"""Stable identity for one text/tool occurrence in an exact retained source."""
import hashlib
import json
def generated_message_identity(source, identity, channel, origin):
    """Return explicit generated provenance only when its source is proved."""
    if (isinstance(source, tuple) and len(source) == 3 and identity is not None
            and isinstance(origin, dict) and origin.get("kind") == "generated"
            and origin.get("sessionId") == source[2]
            and type(origin.get("sourceEventId")) is int
            and 0 < origin["sourceEventId"] <= identity[1]
            and origin.get("channel") in ("text", "reasoning", "user")
            and origin["channel"] == (channel or "text")
            and ("materializedBlock" not in origin or
                 isinstance(origin["materializedBlock"], str) and 0 < len(origin["materializedBlock"]) <= 4096)):
        return json.dumps(["gateway-generated", origin.get("materializedBlock")], separators=(",", ":")), (identity[0], origin["sourceEventId"])
    return None


def item_aliases(event):
    """The other ids Nexus names for the item of this event: what another source calls it."""
    aliases = event.get("aliases")
    if not isinstance(aliases, list):
        return []
    return [alias for alias in aliases if isinstance(alias, str) and 0 < len(alias) <= 512][:16]


def text_occurrence_id(source, native_id, identity, *, channel=None, origin=None, origin_channel=None):
    """No receive time, content, or mutable completion cursor enters this key.

    Only explicit Gateway provenance can replace a generated bracket ID.
    Native IDs that look like a fallback remain native provenance.
    """
    generated = generated_message_identity(source, identity, origin_channel or channel, origin)
    if generated is not None:
        native_id, identity = generated
        channel = origin["channel"]
    return _source_occurrence_id(source, native_id, identity, "text", channel)


def tool_occurrence_id(source, native_id, identity):
    return _source_occurrence_id(source, native_id, identity, "tool", None)


def _source_occurrence_id(source, native_id, identity, kind, channel):
    if (not isinstance(source, tuple) or len(source) != 3
            or not all(isinstance(part, str) and part for part in source)
            or identity is None):
        return None
    boot, anchor = identity
    value = [f"nexus.{kind}.occurrence.v1", *source, boot, kind,
             channel if isinstance(channel, str) else None, native_id, anchor]
    digest = hashlib.sha256(json.dumps(value, ensure_ascii=True,
                                      separators=(",", ":")).encode()).hexdigest()
    return f"nexus-occurrence:v1:{digest}"
