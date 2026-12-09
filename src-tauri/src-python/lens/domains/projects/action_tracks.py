"""Action Board tracks: per-project epics/categories that group tasks.

Non-rebuildable product data in the Lens store (see
``lens.stores.action_board_schema``). A track belongs to exactly one existing
project. Membership is validated in code inside each write transaction; the
store does not enforce foreign keys.

Each write stages its change on ``lens.action-board/items`` inside its own
write transaction (T-1170 B3), with the C37 payload discriminated by
``kind: "track"``; the event is delivered after commit, never on rollback.
"""
from __future__ import annotations

import time
import uuid
from typing import TYPE_CHECKING, Any

from lens.domains.projects import board_lane
from lens.domains.projects._helpers import _project_ms, _validate_project_id
from lens.domains.projects.action_board_rules import (
    entity_id,
    multiline_text,
    single_line_text,
)
from lens.domains.projects.action_items import (
    _clear_track_from_items,
    _read_connection,
    _write_transaction,
)
from lens.schemas import (
    ActionTrack,
    ActionTrackCreateArgs,
    ActionTrackDeleteArgs,
    ActionTrackDeleteResult,
    ActionTracksListArgs,
    ActionTracksListResult,
    ActionTracksReorderArgs,
    ActionTrackUpdateArgs,
)
from lens.stores.ref_counters import allocate_ref_number

if TYPE_CHECKING:
    from pytauri import AppHandle

_MAX_TRACKS_PER_PROJECT = 200
_TRACK_NAME_MAX = 120
_TRACK_SUMMARY_MAX = 2000
_TRACK_STATES = ("active", "archived")
_TRACK_COLUMNS = (
    "id, project_id, name, summary, position, state, created_at, updated_at, ref_number"
)


def track_ref(ref_number: Any) -> str:
    return f"TR-{int(ref_number)}"


def _track_from_row(row: Any) -> ActionTrack:
    track_id, project_id, name, summary, position, state, created_at, updated_at, ref_number = row
    return ActionTrack(
        id=str(track_id),
        ref=track_ref(ref_number),
        project_id=str(project_id),
        name=str(name),
        summary=str(summary or ""),
        position=int(position),
        state=str(state),
        created_at=_project_ms(created_at),
        updated_at=_project_ms(updated_at),
    )


def _read_track(conn: Any, track_id: str) -> ActionTrack | None:
    row = conn.execute(
        f"SELECT {_TRACK_COLUMNS} FROM action_tracks WHERE id = ?",
        (track_id,),
    ).fetchone()
    return None if row is None else _track_from_row(row)


def _require_track(conn: Any, track_id: str) -> ActionTrack:
    track = _read_track(conn, track_id)
    if track is None:
        raise RuntimeError(f"action track not found: {track_id}")
    return track


def _require_project(conn: Any, project_id: str) -> None:
    if conn.execute("SELECT 1 FROM projects WHERE id = ?", (project_id,)).fetchone() is None:
        raise RuntimeError(f"project not found: {project_id}")


def _project_tracks(conn: Any, project_id: str) -> list[ActionTrack]:
    rows = conn.execute(
        f"""
        SELECT {_TRACK_COLUMNS} FROM action_tracks
        WHERE project_id = ?
        ORDER BY position, created_at, id
        """,
        (project_id,),
    ).fetchall()
    return [_track_from_row(row) for row in rows]


def _track_name(value: Any) -> str:
    return single_line_text(value, "track name", max_len=_TRACK_NAME_MAX, required=True)


def _track_summary(value: Any) -> str:
    return multiline_text(value, "track summary", max_len=_TRACK_SUMMARY_MAX)


def _track_event(change: str, track: ActionTrack, **extra: Any) -> dict[str, Any]:
    return {
        "kind": "track",
        "change": change,
        "trackId": track.id,
        "projectId": track.project_id,
        **extra,
    }


# ---------------------------------------------------------------------------
# Command implementations
# ---------------------------------------------------------------------------

async def action_tracks_list_impl(
    body: ActionTracksListArgs,
    app_handle: "AppHandle",
) -> ActionTracksListResult:
    """One project's tracks in order, or every track grouped by project."""
    if body.project_id is not None:
        project_id = _validate_project_id(body.project_id)
        with _read_connection() as conn:
            return ActionTracksListResult(tracks=_project_tracks(conn, project_id))
    with _read_connection() as conn:
        rows = conn.execute(
            f"""
            SELECT {_TRACK_COLUMNS} FROM action_tracks
            ORDER BY project_id, position, created_at, id
            """
        ).fetchall()
    return ActionTracksListResult(tracks=[_track_from_row(row) for row in rows])


async def action_track_create_impl(
    body: ActionTrackCreateArgs,
    app_handle: "AppHandle",
) -> ActionTrack:
    """Append a track at the end of its project's order."""
    project_id = _validate_project_id(body.project_id)
    name = _track_name(body.name)
    summary = _track_summary(body.summary)
    now = time.time()
    with _write_transaction() as conn:
        _require_project(conn, project_id)
        count, max_position = conn.execute(
            "SELECT COUNT(*), MAX(position) FROM action_tracks WHERE project_id = ?",
            (project_id,),
        ).fetchone()
        if int(count) >= _MAX_TRACKS_PER_PROJECT:
            raise RuntimeError(f"project already has {_MAX_TRACKS_PER_PROJECT} tracks")
        track_id = uuid.uuid4().hex
        conn.execute(
            f"INSERT INTO action_tracks ({_TRACK_COLUMNS}) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)",
            (
                track_id,
                project_id,
                name,
                summary,
                0 if max_position is None else int(max_position) + 1,
                now,
                now,
                allocate_ref_number(conn, "track"),
            ),
        )
        track = _require_track(conn, track_id)
        board_lane.stage(conn, "track", track.id, _track_event("created", track))
    return track


async def action_track_update_impl(
    body: ActionTrackUpdateArgs,
    app_handle: "AppHandle",
) -> ActionTrack:
    """Change name, summary or state. Omitted fields keep their values."""
    track_id = entity_id(body.id, "track id")
    changes: dict[str, Any] = {}
    if body.name is not None:
        changes["name"] = _track_name(body.name)
    if body.summary is not None:
        changes["summary"] = _track_summary(body.summary)
    if body.state is not None:
        if body.state not in _TRACK_STATES:
            raise RuntimeError("invalid track state: must be active or archived")
        changes["state"] = body.state
    with _write_transaction() as conn:
        existing = _require_track(conn, track_id)
        if not changes:
            return existing
        assignments = ", ".join(f"{column} = ?" for column in changes)
        conn.execute(
            f"UPDATE action_tracks SET {assignments}, updated_at = ? WHERE id = ?",
            (*changes.values(), time.time(), track_id),
        )
        track = _require_track(conn, track_id)
        board_lane.stage(conn, "track", track.id, _track_event("updated", track))
    return track


async def action_tracks_reorder_impl(
    body: ActionTracksReorderArgs,
    app_handle: "AppHandle",
) -> ActionTracksListResult:
    """Set a project's track order in one transaction.

    ``track_ids`` must be a permutation of the project's tracks: every track
    once, nothing else. Anything else is refused and nothing is written.
    """
    project_id = _validate_project_id(body.project_id)
    if len(body.track_ids) > _MAX_TRACKS_PER_PROJECT:
        raise RuntimeError(f"track_ids exceeds {_MAX_TRACKS_PER_PROJECT} entries")
    ordered = [entity_id(value, "track id") for value in body.track_ids]
    now = time.time()
    with _write_transaction() as conn:
        _require_project(conn, project_id)
        current = _project_tracks(conn, project_id)
        if len(set(ordered)) != len(ordered) or set(ordered) != {t.id for t in current}:
            raise RuntimeError("track_ids must list every track of the project exactly once")
        position_by_id = {track.id: track.position for track in current}
        changed = False
        for position, track_id in enumerate(ordered):
            if position_by_id[track_id] == position:
                continue
            changed = True
            conn.execute(
                "UPDATE action_tracks SET position = ?, updated_at = ? WHERE id = ?",
                (position, now, track_id),
            )
        tracks = _project_tracks(conn, project_id)
        if changed:
            # One event for the project's order; every track of it carries its seq.
            seq = board_lane.stage(conn, "track", f"order:{project_id}", {
                "kind": "track",
                "change": "reordered",
                "projectId": project_id,
                "trackIds": [track.id for track in tracks],
            })
            if seq is not None:
                conn.execute("UPDATE action_tracks SET last_seq = ? WHERE project_id = ?", (seq, project_id))
    return ActionTracksListResult(tracks=tracks)


def _refuse_if_decisions_name(conn: Any, track: ActionTrack) -> None:
    """Refuse deleting a track any decision names (C43), in any state.

    Checked first in the delete transaction, before any task is detached or
    anything is written: a decision's ``track_id`` never dangles, and no
    history is invented for it. Archiving stays available.
    """
    (count,) = conn.execute(
        "SELECT COUNT(*) FROM action_decisions WHERE track_id = ?", (track.id,)
    ).fetchone()
    if count:
        noun = "decision refers" if count == 1 else "decisions refer"
        raise RuntimeError(
            f"action track {track.ref} cannot be deleted: {count} {noun} to it; archive the track instead"
        )


async def action_track_delete_impl(
    body: ActionTrackDeleteArgs,
    app_handle: "AppHandle",
) -> ActionTrackDeleteResult:
    """Delete one track. Never deletes tasks: in the same transaction its
    tasks become track-less and stay in their project. Refused, before any
    write, while a decision names the track."""
    track_id = entity_id(body.id, "track id")
    with _write_transaction() as conn:
        track = _require_track(conn, track_id)
        _refuse_if_decisions_name(conn, track)
        cleared_ids = [str(row[0]) for row in conn.execute(
            "SELECT id FROM action_items WHERE track_id = ?", (track_id,)).fetchall()]
        cleared = _clear_track_from_items(conn, track_id, int(time.time() * 1000))
        conn.execute("DELETE FROM action_tracks WHERE id = ?", (track_id,))
        seq = board_lane.stage(conn, "track", track.id, _track_event("deleted", track, clearedTaskCount=cleared),
                               deleted=True)
        if seq is not None and cleared_ids:
            # The cleared tasks changed in this write: a resume by last_seq sees them.
            conn.executemany("UPDATE action_items SET last_seq = ? WHERE id = ?",
                             [(seq, item_id) for item_id in cleared_ids])
    return ActionTrackDeleteResult(id=track.id, project_id=track.project_id, cleared_task_count=cleared)
