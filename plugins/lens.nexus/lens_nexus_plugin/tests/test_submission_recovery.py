"""The journal records inspection identities, never an execution queue."""

import pytest

from lens_nexus.config import NexusAuth
from lens_nexus_plugin.submission_recovery import SubmissionJournal, submission_scope


def test_scope_is_restart_stable_and_covers_complete_tagged_auth_tuple():
    auth = NexusAuth(bearer="secret", human_cookie="cookie", csrf_token="csrf")
    scope = submission_scope("http://localhost:19999/", auth)
    assert scope == submission_scope("http://localhost:19999", auth)
    for changed in (
        NexusAuth(bearer="different", human_cookie="cookie", csrf_token="csrf"),
        NexusAuth(bearer="secret", human_cookie="different", csrf_token="csrf"),
        NexusAuth(bearer="secret", human_cookie="cookie", csrf_token="different"),
        NexusAuth(human_cookie="secret", csrf_token="cookie"),
    ):
        assert submission_scope("http://localhost:19999", changed) != scope
    assert "secret" not in scope


def test_restart_before_enqueue_retains_unknown_inspection_only(tmp_path):
    journal = SubmissionJournal(tmp_path)
    journal.capture("scope", "http://localhost:19999", "a", "s", "name", "original", "prompt", "hello", now=1)
    restarted = SubmissionJournal(tmp_path)
    entries = restarted.pending("scope", "a", "s")
    assert len(entries) == 1
    assert entries[0]["clientMessageId"] == "original"
    assert entries[0]["commandId"] is None
    assert restarted.pending("other-credentials", "a", "s") == []
    assert restarted.pending("scope", "a", "replacement") == []
    assert not hasattr(restarted, "dispatch")


def test_duplicate_submission_never_grants_another_enqueue(tmp_path):
    journal = SubmissionJournal(tmp_path)
    args = ("scope", "http://localhost:19999", "a", "s", "name", "original", "prompt", "hello")
    assert journal.capture(*args, now=1) is True
    assert journal.capture(*args, now=2) is False
    for changed in (
        (*args[:3], "replacement", *args[4:]),
        (*args[:6], "steer", "hello"),
        (*args[:7], "different"),
    ):
        with pytest.raises(ValueError, match="original submission"):
            journal.capture(*changed, now=2)


def test_accepted_mapping_survives_restart_and_cannot_change(tmp_path):
    journal = SubmissionJournal(tmp_path)
    journal.capture("scope", "http://localhost:19999", "a", "s", "name", "original", "prompt", "hello", now=1)
    journal.accept("scope", "original", "cmd-original")
    restarted = SubmissionJournal(tmp_path)
    assert restarted.pending("scope", "a", "s")[0]["commandId"] == "cmd-original"
    with pytest.raises(ValueError, match="command mapping"):
        restarted.accept("scope", "original", "replacement")


def test_full_or_corrupt_journal_fails_before_new_admission(tmp_path):
    journal = SubmissionJournal(tmp_path, capacity=1)
    journal.capture("scope", "http://localhost:19999", "a", "s", "name", "one", "prompt", "hello", now=1)
    with pytest.raises(ValueError, match="capacity"):
        journal.capture("scope", "http://localhost:19999", "a", "s", "name", "two", "prompt", "hello", now=2)
    journal.accept("scope", "one", "cmd-one")
    # Confirmed records are still retained for restart inspection until their
    # consumer has actually reconciled them.
    assert len(journal.pending("scope", "a", "s")) == 1


def test_dismissal_survives_restart_without_erasing_inspection_or_granting_resend(tmp_path):
    journal = SubmissionJournal(tmp_path)
    args = ("scope", "http://localhost:19999", "a", "s", "name", "original", "prompt", "hello")
    journal.capture(*args, now=1)
    journal.dismiss("scope", "a", "s", "original", "original", "unconfirmed", now=1)
    restarted = SubmissionJournal(tmp_path)
    selectors = [{"commandId": "original", "clientMessageId": "original"}]
    acknowledged = lambda found: [{**selector, "evidence": "unconfirmed"} for selector in found]  # noqa: E731
    assert restarted.dismissed("scope", "a", "s", selectors) == acknowledged(selectors)
    assert len(restarted.pending("scope", "a", "s")) == 1
    assert restarted.capture(*args, now=2) is False
    # Stable caller-owned correlation carries the display preference to the
    # durable command; the dismissal itself does not manufacture that mapping.
    mapped = [{"commandId": "cmd-original", "clientMessageId": "original"}]
    assert restarted.dismissed("scope", "a", "s", mapped) == acknowledged(mapped)
    assert restarted.pending("scope", "a", "s")[0]["commandId"] is None
    for scope, agent, session in [("other", "a", "s"), ("scope", "b", "s"), ("scope", "a", "new")]:
        assert restarted.dismissed(scope, agent, session, selectors) == []
    assert restarted.dismissed("scope", "a", "s", [{"commandId": "foreign"}]) == []


def test_dismissal_query_only_returns_requested_matching_selectors(tmp_path):
    journal = SubmissionJournal(tmp_path)
    journal.dismiss("scope", "a", "s", "cmd-one", None, "other", now=1)
    journal.dismiss("scope", "a", "s", "cmd-two", "client-two", "unconfirmed", now=2)
    selected = [{"commandId": "cmd-one"}, {"commandId": "unrelated", "clientMessageId": "other"}]
    assert journal.dismissed("scope", "a", "s", selected) == [{"commandId": "cmd-one", "evidence": "other"}]
    assert journal.dismissed("scope", "a", "s", []) == []
