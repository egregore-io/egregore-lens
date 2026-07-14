from __future__ import annotations

from types import SimpleNamespace

import pytest

from lens.domains.sessions.file_versions import (
    FileRestoreCandidateStore,
    apply_file_restore,
    list_file_versions,
    prepare_file_restore,
    read_file_version,
)
from lens.schemas import (
    ApplyFileRestoreArgs,
    FileVersionRef,
    ListFileVersionsArgs,
    PrepareFileRestoreArgs,
    ReadFileVersionArgs,
)


class _Ref:
    def __init__(self, record_id: str, revision: int) -> None:
        self.file_id = "pact-a"
        self.branch_id = "main"
        self.revision = revision
        self.record_id = record_id

    def to_dict(self):
        return {
            "file_id": self.file_id,
            "branch_id": self.branch_id,
            "revision": self.revision,
            "record_id": self.record_id,
        }

    @classmethod
    def from_dict(cls, value):
        ref = cls(value["record_id"], value["revision"])
        ref.file_id = value["file_id"]
        ref.branch_id = value["branch_id"]
        return ref


def _checkpoint(
    record_id: str,
    revision: int,
    path: str,
    payload: bytes | None,
):
    return SimpleNamespace(
        ref=_Ref(record_id, revision),
        ended_at_ns=revision * 1_000,
        changes=(
            SimpleNamespace(
                path=path,
                rename_from=None,
                kind="deleted" if payload is None else "modified",
                entry_type_after=None if payload is None else "file",
                after=None if payload is None else SimpleNamespace(size=len(payload)),
            ),
        ),
    )


class _Filesystem:
    def __init__(self, path: str) -> None:
        self.path = path
        self.old = _checkpoint("old", 1, path, b"old\n")
        self.current = _checkpoint("current", 2, path, b"current\n")
        self.head = self.current.ref
        self.history_calls = []
        self.read_calls = []
        self.apply_calls = []

    def history(self, **kwargs):
        self.history_calls.append(kwargs)
        return SimpleNamespace(
            items=(self.old, self.current),
            has_before=False,
            before_cursor=None,
        )

    def checkpoint(self, ref):
        return self.old if ref.record_id == "old" else self.current

    def read(self, path, *, at, max_bytes):
        self.read_calls.append((path, at.record_id, max_bytes))
        return b"old\n"

    def restore_candidate(self, ref, *, paths):
        return SimpleNamespace(
            candidate_id="candidate-a",
            changes=(
                SimpleNamespace(path=paths[0], entry_type_after="file"),
            ),
        )

    def apply(self, candidate, **kwargs):
        self.apply_calls.append((candidate, kwargs))
        return _Ref("applied", 3)


class _Session:
    def __init__(self, pact) -> None:
        self.pact = pact
        self.authorize_calls = []

    def authorize(self, **kwargs):
        self.authorize_calls.append(kwargs)
        return "host-authorization"


class _Pact:
    def __init__(self, filesystem) -> None:
        self.fs = filesystem
        self.scope_id = "scope-derived-by-runtime"
        self.snapshot = ("snapshot", 2)

    def refresh(self):
        return self


class _Agent:
    def __init__(self, session) -> None:
        self.agent_id = "derived-agent"
        self._agent = SimpleNamespace(session=lambda: session)


@pytest.fixture
def runtime(monkeypatch: pytest.MonkeyPatch, tmp_path):
    path = str(tmp_path / "workspace" / "value.txt")
    filesystem = _Filesystem(path)
    pact = _Pact(filesystem)
    session = _Session(pact)
    agent = _Agent(session)
    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, store: agent,
    )
    return path, filesystem, session


def test_list_excludes_current_file_state_and_returns_runtime_scope(runtime) -> None:
    path, filesystem, _session = runtime

    result = list_file_versions(
        ListFileVersionsArgs(session_id="session-a", path=path),
        store={},
    )

    assert result.available is True
    assert result.agent_id == "derived-agent"
    assert result.scope_id == "scope-derived-by-runtime"
    assert [item.ref.record_id for item in result.items] == ["old"]
    assert result.current_checkpoint_id == "current"
    assert filesystem.history_calls == [
        {"path": path, "cursor": None, "direction": "before", "limit": 41}
    ]


def test_list_cursor_page_keeps_every_historical_item(runtime) -> None:
    path, filesystem, _session = runtime
    oldest = _checkpoint("oldest", 0, path, b"oldest\n")
    filesystem.history = lambda **kwargs: (
        filesystem.history_calls.append(kwargs)
        or SimpleNamespace(
            items=(oldest, filesystem.old),
            has_before=True,
            before_cursor={"revision": 0},
        )
    )

    result = list_file_versions(
        ListFileVersionsArgs(
            session_id="session-a",
            path=path,
            cursor={"revision": 2},
            limit=2,
        ),
        store={},
    )

    assert [item.ref.record_id for item in result.items] == ["old", "oldest"]
    assert result.current_checkpoint_id is None
    assert result.has_before is True
    assert result.before_cursor == {"revision": 0}
    assert filesystem.history_calls == [
        {
            "path": path,
            "cursor": {"revision": 2},
            "direction": "before",
            "limit": 2,
        }
    ]


def test_list_represents_a_historical_deletion_without_fake_content(runtime) -> None:
    path, filesystem, _session = runtime
    deleted = _checkpoint("deleted", 1, path, None)
    filesystem.history = lambda **_kwargs: SimpleNamespace(
        items=(deleted, filesystem.current),
        has_before=False,
        before_cursor=None,
    )

    result = list_file_versions(
        ListFileVersionsArgs(session_id="session-a", path=path),
        store={},
    )

    assert len(result.items) == 1
    assert result.items[0].kind == "deleted"
    assert result.items[0].exists is False
    assert result.items[0].entry_type is None
    assert result.items[0].size_bytes is None


def test_historical_read_is_bounded_and_cannot_supply_agent_identity(runtime) -> None:
    path, filesystem, _session = runtime

    result = read_file_version(
        ReadFileVersionArgs(
            session_id="session-a",
            path=path,
            ref=FileVersionRef(**filesystem.old.ref.to_dict()),
            max_bytes=64,
        ),
        store={},
    )

    assert result.contents == "old\n"
    assert result.agent_id == "derived-agent"
    assert result.scope_id == "scope-derived-by-runtime"
    assert filesystem.read_calls == [(path, "old", 64)]


def test_prepare_and_confirm_apply_keep_authorization_server_side(runtime) -> None:
    path, filesystem, session = runtime
    candidates = FileRestoreCandidateStore()
    prepared = prepare_file_restore(
        PrepareFileRestoreArgs(
            session_id="session-a",
            path=path,
            ref=FileVersionRef(**filesystem.old.ref.to_dict()),
        ),
        store={},
        candidates=candidates,
    )

    assert prepared.candidate_id == "candidate-a"
    assert session.authorize_calls[0]["expected_target_head"] == filesystem.head
    with pytest.raises(ValueError, match="explicit confirmation"):
        apply_file_restore(
            ApplyFileRestoreArgs(
                session_id="session-a",
                candidate_id=prepared.candidate_id,
            ),
            candidates=candidates,
        )

    with pytest.raises(ValueError, match="another session"):
        apply_file_restore(
            ApplyFileRestoreArgs(
                session_id="session-b",
                candidate_id=prepared.candidate_id,
                confirmed=True,
            ),
            candidates=candidates,
        )

    result = apply_file_restore(
        ApplyFileRestoreArgs(
            session_id="session-a",
            candidate_id=prepared.candidate_id,
            confirmed=True,
        ),
        candidates=candidates,
    )

    assert result.checkpoint_id == "applied"
    assert filesystem.apply_calls[0][1]["authorization"] == "host-authorization"
    assert filesystem.apply_calls[0][1]["materialize_paths"] == [path]
    with pytest.raises(ValueError, match="missing or expired"):
        apply_file_restore(
            ApplyFileRestoreArgs(
                session_id="session-a",
                candidate_id=prepared.candidate_id,
                confirmed=True,
            ),
            candidates=candidates,
        )


def test_stale_restore_failure_consumes_the_server_capability(runtime) -> None:
    path, filesystem, _session = runtime
    candidates = FileRestoreCandidateStore()
    prepared = prepare_file_restore(
        PrepareFileRestoreArgs(
            session_id="session-a",
            path=path,
            ref=FileVersionRef(**filesystem.old.ref.to_dict()),
        ),
        store={},
        candidates=candidates,
    )
    filesystem.apply = lambda *_args, **_kwargs: (_ for _ in ()).throw(
        RuntimeError("target head changed")
    )

    with pytest.raises(RuntimeError, match="target head changed"):
        apply_file_restore(
            ApplyFileRestoreArgs(
                session_id="session-a",
                candidate_id=prepared.candidate_id,
                confirmed=True,
            ),
            candidates=candidates,
        )

    with pytest.raises(ValueError, match="missing or expired"):
        apply_file_restore(
            ApplyFileRestoreArgs(
                session_id="session-a",
                candidate_id=prepared.candidate_id,
                confirmed=True,
            ),
            candidates=candidates,
        )


def test_list_fails_soft_when_file_versioning_is_unavailable(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path,
) -> None:
    path = str(tmp_path / "workspace" / "value.txt")
    monkeypatch.setattr(
        "lens.domains.sessions.agent_boot.ensure_session_agent",
        lambda session_id, store: (_ for _ in ()).throw(
            RuntimeError("the fs extension is not active")
        ),
    )

    result = list_file_versions(
        ListFileVersionsArgs(session_id="legacy", path=path),
        store={},
    )

    assert result.available is False
    assert result.items == []
