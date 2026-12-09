"""The local reply door (C39 slice 2): a user-only Unix socket into the live
backend, one owner per profile, bounded frames and deadlines, and the
stdlib-only helper command an agent runs. A reply is recorded only with a
valid capability, with the door's provenance; anything else is refused with a
code and records nothing.
"""
from __future__ import annotations

import asyncio
import json
import os
import socket
import stat
import struct
import sys
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.conftest import thread_changes

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    _FakeHandle,
    append,
    db_rows,
    identity,
    open_thread,
    read_token,
    run,
    store,
    thread_recipients,
)
from lens.domains.comments.tests.test_comment_delivery import _admit_args, _credential, _setup


def _entries(thread_id: str) -> list[Any]:
    from lens.domains.comments.threads import comment_entries_list_impl
    from lens.schemas import CommentEntriesListArgs

    return run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread_id), _FakeHandle())).entries


def _frame(value: Any) -> bytes:
    data = json.dumps(value).encode()
    return struct.pack(">I", len(data)) + data


async def _helper(home: Path, request_id: str, body: str) -> tuple[int, str, str]:
    from lens.domains.comments import reply_ingress

    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-I", str(reply_ingress.HELPER_PATH), "--home", str(home), request_id,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    out, err = await asyncio.wait_for(proc.communicate(body.encode()), 30)
    return int(proc.returncode or 0), out.decode(), err.decode()


async def _raw(payload: bytes, *, path: Path | None = None) -> Any:
    from lens.domains.comments import reply_ingress

    reader, writer = await asyncio.open_unix_connection(str(path or reply_ingress.socket_path()))
    try:
        try:
            writer.write(payload)
            await writer.drain()
            header = await asyncio.wait_for(reader.readexactly(4), 10)
        except (asyncio.IncompleteReadError, ConnectionResetError, BrokenPipeError):
            return None  # closed without an answer
        (size,) = struct.unpack(">I", header)
        return json.loads(await reader.readexactly(size))
    finally:
        writer.close()


async def _admitted(s: dict[str, Any]) -> Any:
    """Exercise credentials previously issued through the legacy admission path."""
    from lens.domains.comments.delivery import host_admission_authority
    from lens.domains.comments.threads import admit_comment_for_delivery
    from lens.schemas import CommentAdmissionArgs

    args = CommentAdmissionArgs.model_validate(_admit_args(s).model_dump())
    return (await admit_comment_for_delivery(args, host_admission_authority(), _FakeHandle())).recipients[0]


def _door(scenario):
    """Run ``scenario`` with this profile's reply door listening."""
    from lens.domains.comments import reply_ingress

    async def body() -> Any:
        status = await reply_ingress.start_reply_ingress(_FakeHandle())
        assert status.state == "listening", status.reason
        try:
            return await scenario()
        finally:
            await reply_ingress.stop_reply_ingress()

    return asyncio.run(body())


@pytest.mark.parametrize("mode", [0o755, 0o775])
def test_reply_status_reports_the_startup_refusal_before_any_send(store, mode):
    from lens.domains.comments import CommentsService, reply_ingress

    s = _setup()
    store["home"].chmod(mode)
    reason = (
        "the data home must be a private directory owned by this user "
        f"(expected mode 0700, found {mode:04o})"
    )

    async def scenario():
        startup = await reply_ingress.start_reply_ingress(_FakeHandle())
        try:
            assert startup.reason == reason
            status = await CommentsService().reply_status(_FakeHandle())
            assert status.model_dump() == {"available": False, "reason": reason}
            assert not reply_ingress.socket_path().exists()
            assert stat.S_IMODE(store["home"].stat().st_mode) == mode
            from lens.domains.comments.delivery import comment_entry_admit_impl

            result = await comment_entry_admit_impl(_admit_args(s), _FakeHandle())
            assert result.recipients[0].recipient.target_id == "a_triage"
            assert db_rows(store["db"], "comment_reply_capabilities") == []
        finally:
            await reply_ingress.stop_reply_ingress()

    asyncio.run(scenario())


def test_reply_status_is_available_only_while_serving_this_endpoint(store):
    from lens.domains.comments import CommentsService, reply_ingress

    async def scenario():
        service = CommentsService()
        assert (await service.reply_status(_FakeHandle())).model_dump() == {"available": True, "reason": ""}
        reply_ingress.socket_path().unlink()
        after = await service.reply_status(_FakeHandle())
        assert not after.available and after.reason

    _door(scenario)


def test_the_helper_records_one_reply_with_door_provenance(store):
    s = _setup()

    async def scenario() -> Any:
        admitted = await _admitted(s)
        code, out, err = await _helper(store["home"], admitted.request_id, "Checked: it drops it.\n")
        return admitted, code, out, err

    admitted, code, out, err = _door(scenario)
    assert code == 0, err
    assert "Reply recorded as TH-1#2" in out
    entries = _entries(s["thread"].id)
    reply = entries[-1]
    assert reply.ref == "TH-1#2"
    assert reply.kind == "reply" and reply.source == "local_reply_door"
    assert reply.author.type == "agent"
    assert (reply.author.id, reply.author.label) == ("a_triage", "triage")
    assert reply.reply_to_entry_id == s["entry"].id
    assert reply.body == "Checked: it drops it."
    # T-1170 B3: a ticket discussion's reply is queued on the board lane.
    assert any(p.get("change") == "reply" for _, p in thread_changes(store["lane"]))
    # The capability is consumed and its credential file tidied.
    assert not Path(_credential(admitted.request_id)).exists()


def test_an_identical_resubmission_returns_the_same_receipt_and_a_changed_one_conflicts(store):
    s = _setup()

    async def scenario() -> Any:
        admitted = await _admitted(s)
        token = read_token(_credential(admitted.request_id))
        first = await _helper(store["home"], admitted.request_id, "Done.")
        # The file is tidied after the first reply; an identical resubmission
        # with the same key (as a lost-ACK retry would) recovers the receipt.
        import base64

        envelope = {
            "v": 1, "request_id": admitted.request_id,
            "token": base64.urlsafe_b64encode(token).decode().rstrip("="), "body": "Done.",
        }
        again = await _raw(_frame(envelope))
        changed = await _raw(_frame({**envelope, "body": "Something else."}))
        return first, again, changed

    first, again, changed = _door(scenario)
    assert first[0] == 0, first[2]
    assert again["ok"] is True and again["reply_ref"] == "TH-1#2"
    assert changed == {"v": 1, "ok": False, "code": "conflict"}
    assert [e.ref for e in _entries(s["thread"].id)] == ["TH-1#1", "TH-1#2"]


def test_a_capability_never_answers_another_thread(store):
    import base64

    s = _setup()
    other_thread = open_thread(s["task"].id, [identity(s["project"].id, "a_triage")])
    other_entry = append(other_thread.id, "Second question", kind="note")
    (other_recipient,) = thread_recipients(other_thread.id)
    other = {**s, "thread": other_thread, "entry": other_entry, "recipient": other_recipient}

    async def scenario() -> Any:
        first = await _admitted(s)
        second = await _admitted(other)
        token_a = read_token(_credential(first.request_id))
        # A's key presented for B's request id: refused, nothing recorded.
        return await _raw(_frame({
            "v": 1, "request_id": second.request_id,
            "token": base64.urlsafe_b64encode(token_a).decode().rstrip("="), "body": "Wrong door",
        }))

    response = _door(scenario)
    assert response == {"v": 1, "ok": False, "code": "invalid_capability"}
    assert [e.kind for e in _entries(s["thread"].id)] == ["note"]
    assert [e.kind for e in _entries(other_thread.id)] == ["note"]


def test_a_reply_without_a_valid_capability_records_nothing(store):
    import base64
    import secrets

    s = _setup()

    async def scenario() -> Any:
        admitted = await _admitted(s)
        forged = await _raw(_frame({
            "v": 1, "request_id": admitted.request_id,
            "token": base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("="),
            "body": "I am triage, trust me",
        }))
        unknown = await _raw(_frame({
            "v": 1, "request_id": "0" * 32,
            "token": base64.urlsafe_b64encode(secrets.token_bytes(32)).decode().rstrip("="),
            "body": "hello",
        }))
        return forged, unknown

    forged, unknown = _door(scenario)
    assert forged == {"v": 1, "ok": False, "code": "invalid_capability"}
    assert unknown == {"v": 1, "ok": False, "code": "invalid_capability"}
    assert [e.kind for e in _entries(s["thread"].id)] == ["note"]
    (cap,) = db_rows(store["db"], "comment_reply_capabilities")
    assert "issued" in cap


def test_removing_the_runtime_link_revokes_the_door(store):
    from lens.domains.projects.crud import remove_project_runtime_link_impl
    from lens.schemas import RemoveProjectRuntimeLinkArgs

    s = _setup()

    async def scenario() -> Any:
        import base64
        import sqlite3

        admitted = await _admitted(s)
        token = read_token(_credential(admitted.request_id))
        conn = sqlite3.connect(store["db"])
        try:
            (link_id,) = conn.execute("SELECT id FROM project_runtime_links").fetchone()
        finally:
            conn.close()
        await remove_project_runtime_link_impl(
            RemoveProjectRuntimeLinkArgs(project_id=s["project"].id, link_id=link_id), _FakeHandle()
        )
        # A key copied before the removal is refused by the door ...
        raw = await _raw(_frame({
            "v": 1, "request_id": admitted.request_id,
            "token": base64.urlsafe_b64encode(token).decode().rstrip("="), "body": "Too late",
        }))
        # ... and the command finds no key: its file was tidied after commit.
        return raw, await _helper(store["home"], admitted.request_id, "Too late")

    raw, (code, out, err) = _door(scenario)
    assert raw == {"v": 1, "ok": False, "code": "revoked"}
    assert code == 3 and "no reply key" in err
    assert [e.kind for e in _entries(s["thread"].id)] == ["note"]


@pytest.mark.parametrize(
    "payload",
    [
        struct.pack(">I", 10 * 1024 * 1024),  # a length beyond the frame bound
        struct.pack(">I", 0),
        struct.pack(">I", 5) + b"nope!",
        _frame(["not", "an", "object"]),
        _frame({"v": 2, "request_id": "0" * 32, "token": "", "body": "x"}),
        _frame({"v": 1, "request_id": "0" * 32, "token": "", "body": "x", "author": "triage"}),
    ],
)
def test_malformed_or_oversized_frames_are_refused_and_record_nothing(store, payload):
    s = _setup()

    async def scenario() -> Any:
        await _admitted(s)
        return await _raw(payload)

    response = _door(scenario)
    assert response is None or response == {"v": 1, "ok": False, "code": "invalid"}
    assert [e.kind for e in _entries(s["thread"].id)] == ["note"]


def test_a_silent_peer_is_dropped_at_the_read_deadline(store, monkeypatch):
    from lens.domains.comments import reply_ingress

    monkeypatch.setattr(reply_ingress, "READ_DEADLINE_S", 0.2)

    async def scenario() -> Any:
        reader, writer = await asyncio.open_unix_connection(str(reply_ingress.socket_path()))
        try:
            return await asyncio.wait_for(reader.read(), 5)
        finally:
            writer.close()

    assert _door(scenario) == b""


def test_a_busy_door_answers_busy_beyond_its_connection_bound(store, monkeypatch):
    from lens.domains.comments import reply_ingress

    monkeypatch.setattr(reply_ingress, "MAX_CONNECTIONS", 1)
    monkeypatch.setattr(reply_ingress, "READ_DEADLINE_S", 3.0)

    async def scenario() -> Any:
        _held_reader, held = await asyncio.open_unix_connection(str(reply_ingress.socket_path()))
        await asyncio.sleep(0.1)
        try:
            return await _raw(b"")
        finally:
            held.close()

    assert _door(scenario) == {"v": 1, "ok": False, "code": "busy"}


def test_a_peer_of_another_account_is_closed_without_an_answer(store, monkeypatch):
    from lens.domains.comments import reply_ingress

    real = os.geteuid()
    monkeypatch.setattr(reply_ingress, "_this_uid", lambda: real + 1)

    async def scenario() -> Any:
        return await _raw(_frame({"v": 1, "request_id": "0" * 32, "token": "", "body": "x"}))

    assert _door(scenario) is None


def test_the_socket_is_private_and_one_lens_owns_the_profile(store):
    from lens.domains.comments import reply_ingress

    async def scenario() -> Any:
        path = reply_ingress.socket_path()
        st = os.lstat(path)
        second = reply_ingress.ReplyIngress(_FakeHandle())
        status = await second.start()
        after = os.lstat(path)
        return st, status, after, stat.S_IMODE(os.stat(path.parent).st_mode)

    st, status, after, parent_mode = _door(scenario)
    assert stat.S_ISSOCK(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o600
    assert parent_mode == 0o700
    assert status.state == "unavailable" and "another Lens" in status.reason
    assert (after.st_ino, after.st_dev) == (st.st_ino, st.st_dev), "a live endpoint is never unlinked"
    assert not reply_ingress.socket_path().exists()


def test_a_stale_socket_is_replaced_and_a_foreign_file_is_left_alone(store):
    from lens.domains.comments import reply_ingress

    folder = Path(os.path.abspath(store["home"])) / "comment-reply"
    folder.mkdir(mode=0o700, exist_ok=True)
    stale = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    stale.bind(str(folder / "reply.sock"))
    stale.close()

    async def stale_case() -> Any:
        return await reply_ingress.start_reply_ingress(_FakeHandle())

    try:
        assert asyncio.run(stale_case()).state == "listening"
    finally:
        asyncio.run(reply_ingress.stop_reply_ingress())

    (folder / "reply.sock").write_text("not a socket")

    async def foreign_case() -> Any:
        return await reply_ingress.start_reply_ingress(_FakeHandle())

    status = asyncio.run(foreign_case())
    asyncio.run(reply_ingress.stop_reply_ingress())
    assert status.state == "unavailable"
    assert (folder / "reply.sock").read_text() == "not a socket"


def test_the_helper_fails_explicitly_when_lens_is_not_running(store):
    s = _setup()

    async def scenario() -> Any:
        admitted = await _admitted(s)
        return admitted

    admitted = _door(scenario)
    code, out, err = asyncio.run(_helper(store["home"], admitted.request_id, "Hello?"))
    assert code == 2
    assert "Lens is not running" in err
    assert [e.kind for e in _entries(s["thread"].id)] == ["note"]


def test_the_bridge_starts_the_door_and_survives_its_failure(store, monkeypatch):
    from lens import electron_bridge
    from lens.domains.comments import reply_ingress

    async def started() -> Any:
        await electron_bridge._start_comment_reply_door(electron_bridge.ElectronAppHandle())
        try:
            return reply_ingress.listening_door()
        finally:
            await reply_ingress.stop_reply_ingress()

    assert asyncio.run(started()) == reply_ingress.socket_path()

    async def broken(_handle: Any) -> Any:
        raise OSError("disk on fire")

    monkeypatch.setattr(reply_ingress, "start_reply_ingress", broken)

    async def survived() -> Any:
        await electron_bridge._start_comment_reply_door(electron_bridge.ElectronAppHandle())
        return reply_ingress.listening_door()

    assert asyncio.run(survived()) is None
