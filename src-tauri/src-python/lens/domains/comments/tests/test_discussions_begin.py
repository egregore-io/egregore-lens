"""Where the comments of a data folder live is settled at the start of Lens."""
from __future__ import annotations

from typing import Any

import pytest

from lens.domains.board.service import BoardService, _AnyArgs
from lens.domains.comments.tests.test_comment_admission import (  # noqa: F401 - fixture
    _FakeHandle,
    append,
    open_thread,
    run,
    store,
    task,
)
from lens.stores.comments_moved import DiscussionsMoved


def _begin() -> Any:
    return run(BoardService().discussions_begin(_AnyArgs(), _FakeHandle()))


@pytest.mark.without_board_lane
def test_a_new_folder_is_on_the_new_side_from_its_first_start(store) -> None:
    named = _begin()
    assert named["profile"].startswith("pb1:")
    assert _begin() == named
    with pytest.raises(DiscussionsMoved):
        open_thread(task().id)
    assert _begin() == named


def test_new_discussions_go_on_after_the_highest_former_number(store) -> None:
    from lens.domains.projects.action_items import _write_transaction

    open_thread(task().id)
    with _write_transaction() as conn:
        conn.execute("UPDATE ref_counters SET value = 671 WHERE name = 'thread'")
    assert _begin()["last_number"] == 671
    # The counter only grows, also when the last ones were deleted; without it the discussions themselves tell.
    with _write_transaction() as conn:
        conn.execute("DELETE FROM ref_counters WHERE name = 'thread'")
    assert _begin()["last_number"] == 1


def test_former_discussions_stay_untouched_and_count_again_without_the_marker(store) -> None:
    from lens.domains.comments.file_ownership import comment_file_owner_set_impl
    from lens.domains.projects.action_items import _write_transaction
    from lens.schemas import CommentFileOwnerSetArgs

    thread = open_thread(task().id)
    append(thread.id, "From before")
    run(comment_file_owner_set_impl(CommentFileOwnerSetArgs(path="/notes.md", owner=None), _FakeHandle()))

    def rows() -> list[Any]:
        with _write_transaction() as conn:
            return [conn.execute(f"SELECT * FROM {table}").fetchall() for table in ("comment_threads", "comment_entries", "file_owners")]

    before = [[tuple(row) for row in table] for table in rows()]
    assert all(before)
    assert _begin()["profile"].startswith("pb1:")
    with pytest.raises(DiscussionsMoved):
        append(thread.id, "Not here")
    assert [[tuple(row) for row in table] for table in rows()] == before

    # What scripts/former-comments.mjs does.
    with _write_transaction() as conn:
        conn.execute("DELETE FROM board_meta WHERE key = 'shared_discussions'")
    append(thread.id, "Still works")
    append(open_thread(task(title="Another").id).id, "Here too")
