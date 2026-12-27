"""A comment thread's message carries the least it can (Operator, TH-5): the entry
and a one-line pointer, inside a byte budget; the rest comes from history."""
from __future__ import annotations

import json
from pathlib import Path

from lens.domains.comments.delivery import _parse_reply
from lens.domains.comments.lens_thread import encode_message

#: Everything in a message except its content, in UTF-8 bytes.
FIRST_MESSAGE_BUDGET = 1024
LATER_MESSAGE_BUDGET = 640

HOME = Path("/home/someone/.local/share/egregore-lens-profiles/a-rather-long-profile-name")
LOCATION = {
    "path": "/home/someone/Projects/some-organisation/a-long-repository-name/docs/specs/2026-11/feature.md",
    "start_line": 1204, "end_line": 1219, "block": "paragraph",
    "anchor": "x" * 900, "quote": "the selected words " * 10, "drifted": True,
}


def overhead(message: str, content: str) -> int:
    return len(message.encode("utf-8")) - len(json.dumps(content, ensure_ascii=False).encode("utf-8")) + 2


def test_a_file_comment_message_is_its_entry_and_a_pointer_inside_the_budget():
    first = json.loads(encode_message("TH-7", "file", 0, "Is this still true?", home=HOME, location=LOCATION))
    assert list(first) == ["type", "source", "payload"]
    assert set(first["payload"]) == {"id", "type", "seq", "content", "at", "reply", "history"}
    assert first["payload"]["at"] == LOCATION["path"] + ":1204-1219 (drifted)"
    later = encode_message("TH-7", "file", 3, "And now?", home=HOME, location=LOCATION)
    assert set(json.loads(later)["payload"]) == {"id", "type", "seq", "content", "at", "history"}
    assert overhead(encode_message("TH-7", "file", 0, "c", home=HOME, location=LOCATION), "c") <= FIRST_MESSAGE_BUDGET
    assert overhead(later, "And now?") <= LATER_MESSAGE_BUDGET


def test_a_task_comment_message_is_inside_the_budget_too():
    first = encode_message("T-63/TH-1", "task", 0, "c", home=HOME)
    later = encode_message("T-63/TH-1", "task", 1, "c", home=HOME)
    assert overhead(first, "c") <= FIRST_MESSAGE_BUDGET
    assert overhead(later, "c") <= LATER_MESSAGE_BUDGET
    assert "reply" not in json.loads(later)["payload"] and "history" in json.loads(later)["payload"]


def test_a_reply_may_echo_the_pointer_or_the_old_location_fields():
    today = {"type": "message-thread", "source": "file-reader",
             "payload": {"id": "TH-7", "type": "file", "content": "Yes.", "at": "/x.md:3"}}
    before = {"type": "message-thread", "source": "file-reader",
              "payload": {"id": "TH-7", "type": "file", "content": "Yes.", "path": "/x.md", "anchor": "a"}}
    assert _parse_reply(json.dumps(today)) == ("TH-7", "file", "Yes.")
    assert _parse_reply(json.dumps(before)) == ("TH-7", "file", "Yes.")


def test_notification_commands_use_lens_cmd_and_never_python_or_script(monkeypatch, tmp_path):
    default_home = tmp_path / "egregore-lens"
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path))
    msg = json.loads(encode_message("TH-628", "file", 0, "Check line 42", home=default_home, location=LOCATION))
    assert msg["payload"]["reply"] == 'lens-cmd thread reply TH-628 "<your reply>"'
    assert msg["payload"]["history"] == "lens-cmd thread history TH-628"
    assert "python3" not in msg["payload"]["reply"] and "lens_thread.py" not in msg["payload"]["reply"]
    assert "python3" not in msg["payload"]["history"] and "lens_thread.py" not in msg["payload"]["history"]
