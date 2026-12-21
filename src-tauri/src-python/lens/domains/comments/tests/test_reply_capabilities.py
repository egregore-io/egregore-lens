"""Reply capabilities: local reply admission, the consumed-receipt recovery
exception, revocation triggers, and the per-state CHECKs and transition
trigger of ``comment_reply_capabilities``."""
from __future__ import annotations

import sqlite3
import threading
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments.tests.conftest import thread_changes

from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    _FakeHandle,
    admit,
    db_rows,
    defaults,
    read_token,
    reply,
    run,
    scenario,
    store,
    trusted_peer,
)


def _admitted(store: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    s = scenario(store)
    result = admit(store["db"], s["entry"].id, defaults(s, "planner", "builder"))
    by_target = {r.recipient.target_id: r for r in result.recipients}
    return s, by_target


def _entries(thread_id: str) -> list[Any]:
    from lens.domains.comments.threads import comment_entries_list_impl
    from lens.schemas import CommentEntriesListArgs

    return run(comment_entries_list_impl(CommentEntriesListArgs(thread_id=thread_id), _FakeHandle())).entries


def _capability(db: Path, request_id: str) -> tuple[Any, ...]:
    conn = sqlite3.connect(db)
    try:
        conn.row_factory = sqlite3.Row
        return tuple(conn.execute(
            "SELECT state, revoked_reason, reply_entry_id FROM comment_reply_capabilities WHERE request_id = ?",
            (request_id,),
        ).fetchone())
    finally:
        conn.close()


def _refused(code: str, call: Any) -> None:
    from lens.domains.comments.capabilities import ReplyRefused

    with pytest.raises(ReplyRefused) as refused:
        call()
    assert refused.value.code == code
    assert str(refused.value) == f"reply refused: {code}"


# ---------------------------------------------------------------------------
# Reply admission
# ---------------------------------------------------------------------------

def test_a_reply_is_appended_with_honest_provenance_and_consumes_the_capability(store):
    s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    receipt = reply(store["db"], by["planner"].request_id, token, "Checked.\n\tAll good.",
                    metadata={"v": 1, "mentions": [{"recipient": by["builder"].recipient.model_dump(), "label": "Builder"}]})

    entries = _entries(s["thread"].id)
    reply_entry = entries[-1]
    assert (receipt.reply_entry_id, receipt.reply_ref) == (reply_entry.id, reply_entry.ref)
    assert (reply_entry.kind, reply_entry.source, reply_entry.author.type) == ("reply", "local_reply_door", "agent")
    assert (reply_entry.author.id, reply_entry.author.label) == ("planner", "Planner")
    assert reply_entry.reply_to_entry_id == s["entry"].id
    assert reply_entry.body == "Checked.\n\tAll good."
    assert reply_entry.recipients == [], "a reply's mentions never create recipients"
    assert _capability(store["db"], by["planner"].request_id)[0] == "consumed"
    assert len(db_rows(store["db"], "comment_reply_capabilities")) == 3, "nothing minted for mentions"
    assert not Path(by["planner"].credential_path).exists()
    # B3: a ticket discussion's reply is queued on the board lane.
    assert thread_changes(store["lane"])[-1][1]["change"] == "reply"


def test_an_identical_resubmission_recovers_the_receipt_even_after_expiry_or_close(store, monkeypatch):
    import lens.domains.comments.capabilities as caps
    from lens.domains.comments.threads import comment_thread_close_impl
    from lens.schemas import CommentThreadStateArgs

    s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    first = reply(store["db"], by["planner"].request_id, token, "Done.", metadata=None)
    run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    later = caps._now_ms() + 2 * 86_400_000
    monkeypatch.setattr(caps, "_now_ms", lambda: later)
    entries_before, emitted = _entries(s["thread"].id), len(store["events"])
    queued = len(store["lane"])

    again = reply(store["db"], by["planner"].request_id, token, "Done.", metadata={"v": 1, "mentions": []})

    assert again == first
    assert _entries(s["thread"].id) == entries_before
    assert len(store["events"]) == emitted
    assert len(store["lane"]) == queued, "a recovered receipt queues nothing on the board lane"
    _refused("conflict", lambda: reply(store["db"], by["planner"].request_id, token, "Done!"))


def test_concurrent_identical_replies_consume_once_and_all_get_the_same_receipt(store):
    s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    results: list[Any] = []
    errors: list[BaseException] = []
    barrier = threading.Barrier(6)

    def submit() -> None:
        barrier.wait()
        try:
            results.append(reply(store["db"], by["planner"].request_id, token, "Same answer."))
        except BaseException as exc:  # pragma: no cover - reported below
            errors.append(exc)

    workers = [threading.Thread(target=submit) for _ in range(6)]
    for worker in workers:
        worker.start()
    for worker in workers:
        worker.join(timeout=30)
    assert errors == []
    assert len(results) == 6 and all(r == results[0] for r in results)
    assert [e.source for e in _entries(s["thread"].id)].count("local_reply_door") == 1
    # B3: one reply, so one thread.changed on the board lane.
    assert [key for key, payload in thread_changes(store["lane"]) if payload.get("change") == "reply"] == [
        f"thread:{s['thread'].id}"]
    assert [name for name, payload in store["events"] if payload.get("change") == "reply"] == []


def test_invalid_capabilities_reveal_nothing_and_consume_nothing(store):
    s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    _refused("invalid_capability", lambda: reply(store["db"], "0" * 32, token))
    _refused("invalid_capability", lambda: reply(store["db"], by["planner"].request_id, bytes(32)))
    _refused("invalid_capability", lambda: reply(store["db"], by["builder"].request_id, token))
    from lens.domains.comments.capabilities import ReplyRefused

    for bad in ("   ", "x" * 8001, "bell\x07"):
        with pytest.raises((ReplyRefused, RuntimeError)):
            reply(store["db"], by["planner"].request_id, token, bad)
    with pytest.raises(RuntimeError):
        reply(store["db"], by["planner"].request_id, token, "ok", metadata={"v": 1, "send": True})
    _refused("invalid_capability", lambda: reply(store["db"], by["planner"].request_id, token[:31]))
    assert _capability(store["db"], by["planner"].request_id)[0] == "issued"
    assert len(_entries(s["thread"].id)) == 1


@pytest.mark.parametrize("field", ["uid", "store_identity_id", "profile_binding"])
def test_untrusted_peers_are_refused(store, field):
    import os

    _s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    override = {"uid": os.geteuid() + 1, "store_identity_id": "f" * 32, "profile_binding": "pb1:" + "0" * 64}[field]
    peer = trusted_peer(store["db"], **{field: override})
    _refused("invalid_capability", lambda: reply(store["db"], by["planner"].request_id, token, peer=peer))
    assert _capability(store["db"], by["planner"].request_id)[0] == "issued"


def test_expired_unconsumed_capabilities_refuse(store, monkeypatch):
    import lens.domains.comments.capabilities as caps

    _s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    later = caps._now_ms() + 86_400_001
    monkeypatch.setattr(caps, "_now_ms", lambda: later)
    _refused("expired", lambda: reply(store["db"], by["planner"].request_id, token))


# ---------------------------------------------------------------------------
# Revocation
# ---------------------------------------------------------------------------

def test_close_revokes_and_reopen_never_resurrects(store):
    from lens.domains.comments.threads import comment_thread_close_impl, comment_thread_reopen_impl
    from lens.schemas import CommentThreadStateArgs

    s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    run(comment_thread_close_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    run(comment_thread_reopen_impl(CommentThreadStateArgs(thread_id=s["thread"].id), _FakeHandle()))
    assert {_capability(store["db"], r.request_id)[:2] for r in by.values()} == {("revoked", "thread_closed")}
    assert not any(Path(r.credential_path).exists() for r in by.values()), "tidied after commit"
    _refused("revoked", lambda: reply(store["db"], by["planner"].request_id, token))


def test_recipient_removal_revokes_only_that_recipient(store):
    from lens.domains.comments.threads import comment_recipient_remove_impl
    from lens.schemas import CommentRecipientRemoveArgs

    s, by = _admitted(store)
    run(comment_recipient_remove_impl(CommentRecipientRemoveArgs(
        thread_id=s["thread"].id, recipient_id=s["builder"].id), _FakeHandle()))
    assert _capability(store["db"], by["builder"].request_id)[:2] == ("revoked", "recipient_removed")
    assert not Path(by["builder"].credential_path).exists()
    assert _capability(store["db"], by["planner"].request_id)[0] == "issued"
    assert _capability(store["db"], by["carol"].request_id)[0] == "issued", "a mention is not a thread recipient"
    assert reply(store["db"], by["planner"].request_id, read_token(by["planner"].credential_path)).reply_entry_id


def test_explicit_cancel_and_authority_revocation(store):
    from lens.domains.comments.capabilities import cancel_reply_capability, revoke_for_authority

    _s, by = _admitted(store)
    token = read_token(by["carol"].credential_path)
    emitted, queued = len(store["events"]), len(store["lane"])
    assert run(cancel_reply_capability(by["carol"].request_id, _FakeHandle())) == "revoked"
    assert len(store["events"]) == emitted, "cancel emits no change event"
    assert len(store["lane"]) == queued, "cancel queues no change event"
    assert not Path(by["carol"].credential_path).exists()
    assert run(cancel_reply_capability(by["carol"].request_id, _FakeHandle())) == "revoked"
    assert _capability(store["db"], by["carol"].request_id)[:2] == ("revoked", "cancelled")
    _refused("revoked", lambda: reply(store["db"], by["carol"].request_id, token))
    with pytest.raises(RuntimeError, match="reply capability not found"):
        run(cancel_reply_capability("0" * 32, _FakeHandle()))
    assert run(revoke_for_authority("grant-never-issued", _FakeHandle())) == 0


def test_a_mention_capability_whose_link_is_gone_is_refused(store):
    s, by = _admitted(store)
    conn = sqlite3.connect(store["db"])
    try:
        conn.execute("DELETE FROM project_runtime_links WHERE target_id = 'carol'")
        conn.commit()
    finally:
        conn.close()
    _refused("revoked", lambda: reply(store["db"], by["carol"].request_id, read_token(by["carol"].credential_path)))


def test_subject_deletion_deletes_capabilities_and_admissions(store):
    from lens.domains.projects.action_items import action_item_delete_impl
    from lens.schemas import ActionItemDeleteArgs

    s, by = _admitted(store)
    token = read_token(by["planner"].credential_path)
    run(action_item_delete_impl(ActionItemDeleteArgs(id=s["task"].id, delete_threads=True), _FakeHandle()))
    assert db_rows(store["db"], "comment_reply_capabilities") == []
    assert db_rows(store["db"], "comment_entry_admissions") == []
    _refused("invalid_capability", lambda: reply(store["db"], by["planner"].request_id, token))
    from lens.domains.comments.capabilities import reconcile_reply_credentials

    assert reconcile_reply_credentials().removed == 3, "the deleted rows' files are orphans for reconciliation"


# ---------------------------------------------------------------------------
# Storage-level rules
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "update",
    [
        "UPDATE comment_reply_capabilities SET state = 'consumed', state_at_ms = issued_at_ms",
        "UPDATE comment_reply_capabilities SET state = 'consumed', state_at_ms = issued_at_ms,"
        " reply_entry_id = 'e'",
        "UPDATE comment_reply_capabilities SET state = 'revoked', state_at_ms = issued_at_ms",
        "UPDATE comment_reply_capabilities SET digest = 'sha256:other'",
        "UPDATE comment_reply_capabilities SET expires_at_ms = expires_at_ms + 1",
        "UPDATE comment_reply_capabilities SET label = 'Someone else'",
        "UPDATE comment_reply_capabilities SET profile_binding = 'pb1:moved'",
        "UPDATE comment_reply_capabilities SET state = 'revoked', state_at_ms = issued_at_ms,"
        " revoked_reason = 'cancelled', target_id = 'mallory'",
    ],
)
def test_storage_refuses_partial_states_and_binding_changes(store, update):
    _admitted(store)
    conn = sqlite3.connect(store["db"])
    try:
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(update)
    finally:
        conn.close()


def test_storage_refuses_leaving_a_terminal_state(store):
    _s, by = _admitted(store)
    reply(store["db"], by["planner"].request_id, read_token(by["planner"].credential_path))
    conn = sqlite3.connect(store["db"])
    try:
        with pytest.raises(sqlite3.IntegrityError, match="issued to consumed or revoked"):
            conn.execute(
                "UPDATE comment_reply_capabilities SET state = 'revoked', revoked_reason = 'cancelled',"
                " reply_entry_id = NULL, submission_digest = NULL WHERE request_id = ?",
                (by["planner"].request_id,),
            )
    finally:
        conn.close()


def test_door_replies_must_carry_their_capability_and_an_agent_author(store):
    s, _by = _admitted(store)
    conn = sqlite3.connect(store["db"])
    try:
        for author_type, capability in (("user", "cap"), ("agent", None)):
            with pytest.raises(sqlite3.IntegrityError):
                conn.execute(
                    "INSERT INTO comment_entries (id, thread_id, number, kind, author_type, author_id,"
                    " author_label, source, body, created_at, reply_to_entry_id, reply_capability_id)"
                    " VALUES ('fake', ?, 99, 'reply', ?, 'planner', 'Planner', 'local_reply_door', 'x', 1, ?, ?)",
                    (s["thread"].id, author_type, s["entry"].id, capability),
                )
    finally:
        conn.close()
