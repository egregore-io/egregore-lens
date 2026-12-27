"""end-to-end tests: hybrid semantic ticket dedupe (D-111a), non-destructive
archive & restore (D-112a), extended link kinds, and mechanical sweep + Decision executor (D-113a)."""
from __future__ import annotations

import asyncio
import json
import math
import time
import uuid
from pathlib import Path
from typing import Any

import pytest

from lens.schemas.projects import ActionItemUpdatesListArgs
from lens.domains.projects.action_decisions import (
    action_decision_answer_impl,
    action_decisions_list_impl,
)
from lens.domains.projects.action_dedupe import (
    ActionItemDuplicateBlockedError,
    action_item_archive_impl,
    action_item_check_duplicates_impl,
    action_item_restore_impl,
    action_items_archived_list_impl,
    set_embedder_for_testing,
)
from lens.domains.projects.action_dedupe_sweep import action_dedupe_sweep_impl
from lens.domains.projects.action_item_associations import (
    action_item_associations_list_impl,
    action_item_link_add_impl,
    action_item_link_remove_impl,
    action_item_link_update_impl,
)
from lens.domains.projects.action_item_updates import (
    action_item_update_add_impl,
    action_item_updates_list_impl,
)
from lens.domains.projects.action_items import (
    action_item_create_impl,
    action_item_update_impl,
    action_items_list_impl,
)
from lens.domains.projects.crud import create_project_impl
from lens.domains.projects.refs import ref_lookup_impl
from lens.schemas import (
    ActionDecisionAnswerArgs,
    ActionDecisionsListArgs,
    ActionDedupeSweepArgs,
    ActionItem,
    ActionItemArchiveArgs,
    ActionItemAssociationsListArgs,
    ActionItemCheckDuplicatesArgs,
    ActionItemCreateArgs,
    ActionItemDedupeResolution,
    ActionItemLinkAddArgs,
    ActionItemLinkRemoveArgs,
    ActionItemLinkUpdateArgs,
    ActionItemRestoreArgs,
    ActionItemUpdateAddArgs,
    ActionItemUpdateArgs,
    ActionItemsArchivedListArgs,
    CreateProjectArgs,
    RefLookupArgs,
)


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setenv("LENS_DEDUPE_DISABLE_VECTOR", "1")
    import lens.appspace as appspace_mod
    import lens.stores.scaffold_cache as sc_mod

    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    set_embedder_for_testing(None)
    yield {"home": tmp_path, "db": db_path}
    set_embedder_for_testing(None)


def _project(name: str = "Nexus") -> str:
    res = _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))
    return res.id


def _make_item(title: str, *, project_id: str, description: str = "", status: str = "todo", **extra: Any) -> ActionItem:
    now = int(time.time() * 1000)
    return ActionItem(
        id=f"board-{uuid.uuid4().hex}",
        title=title,
        description=description,
        status=status,
        egregoreProjectId=project_id,
        createdAt=now,
        updatedAt=now,
        **extra,
    )


def _create(
    title: str,
    *,
    project_id: str,
    description: str = "",
    status: str = "todo",
    dedupe_resolution: ActionItemDedupeResolution | None = None,
    **extra: Any,
) -> ActionItem:
    return _run(
        action_item_create_impl(
            ActionItemCreateArgs(
                item=_make_item(title, project_id=project_id, description=description, status=status, **extra),
                dedupe_resolution=dedupe_resolution,
            ),
            _FakeHandle(),
        )
    )


def test_archive_restore_and_extended_links_preserve_all_history(env: dict[str, Any]) -> None:
    proj = _project("Board")
    canon = _create(
        "Support relay-blind ACME certificate renewal",
        project_id=proj,
        description="Renew per-node ACME TLS-ALPN-01 leaf certificates through relay.",
    )
    dup = _create(
        "Unrelated mobile dictation audio buffering",
        project_id=proj,
        description="Prevent audio choppiness when mobile network drops.",
    )
    _run(
        action_item_update_add_impl(
            ActionItemUpdateAddArgs(
                item_id=dup.id,
                body="Reproduced audio drop on cellular handoff",
                kind="note",
                author="validator",
                source="cli",
            ),
            _FakeHandle(),
        )
    )

    archived = _run(
        action_item_archive_impl(
            ActionItemArchiveArgs(
                id=dup.id,
                reason="Duplicate workstream folded into canonical ticket",
                actor="validator",
                canonical_item_id=canon.id,
                link_kind="duplicates",
            ),
            _FakeHandle(),
        )
    )
    assert archived.archivedAt is not None
    assert archived.archivedBy == "validator"
    assert archived.archiveReason == "Duplicate workstream folded into canonical ticket"
    assert archived.canonicalItemId == canon.id
    assert archived.canonicalItemRef == canon.ref

    # Hidden from active list, visible & searchable in archived list and ref_lookup.
    active_ids = {i.id for i in _run(action_items_list_impl(_FakeHandle())).items}
    assert canon.id in active_ids
    assert dup.id not in active_ids

    arch_list = _run(
        action_items_archived_list_impl(
            ActionItemsArchivedListArgs(project_id=proj, query="audio"),
            _FakeHandle(),
        )
    ).items
    assert [i.id for i in arch_list] == [dup.id]
    assert arch_list[0].canonicalItemRef == canon.ref

    looked_up = _run(ref_lookup_impl(RefLookupArgs(ref=dup.ref or ""), _FakeHandle()))
    assert looked_up.task is not None
    assert looked_up.task.archivedAt is not None
    assert looked_up.task.canonicalItemRef == canon.ref

    # All history preserved (never deleted).
    updates = _run(action_item_updates_list_impl(ActionItemUpdatesListArgs(item_id=dup.id), _FakeHandle())).updates
    assert any("Reproduced audio drop" in u.body for u in updates)
    assert any("Archived as duplicate" in u.body for u in updates)

    # Restore puts item back on active board.
    restored = _run(
        action_item_restore_impl(
            ActionItemRestoreArgs(id=dup.id, actor="validator", note="Separate root cause"),
            _FakeHandle(),
        )
    )
    assert restored.archivedAt is None
    assert restored.canonicalItemId is None
    active_ids_after = {i.id for i in _run(action_items_list_impl(_FakeHandle())).items}
    assert dup.id in active_ids_after

    # Extended links (supersedes & regression_of) work cleanly without legacy CHECK violation.
    third = _create(
        "Memory episode watermark rewind regression",
        project_id=proj,
        description="Post-rewind turns skipped in episodes.rs.",
    )
    lnk1 = _run(
        action_item_link_add_impl(
            ActionItemLinkAddArgs(
                source_item_id=third.id,
                target_item_id=canon.id,
                kind="regression_of",
                created_by="validator",
            ),
            _FakeHandle(),
        )
    )
    assert lnk1.kind == "regression_of"
    assoc_canon = _run(
        action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=canon.id), _FakeHandle())
    )
    assert any(l.kind == "regressed_by" and l.target_item_id == third.id for l in assoc_canon.links)

    updated_lnk = _run(
        action_item_link_update_impl(
            ActionItemLinkUpdateArgs(id=lnk1.id, kind="supersedes", item_id=third.id),
            _FakeHandle(),
        )
    )
    assert updated_lnk.kind == "supersedes"
    assert _run(action_item_link_remove_impl(ActionItemLinkRemoveArgs(id=lnk1.id), _FakeHandle())) is True


def test_create_gate_blocks_strong_duplicate_and_supports_three_resolutions(env: dict[str, Any]) -> None:
    proj = _project("Dedupe")
    orig = _create(
        "Fix stale mobile socket recovery after desktop restart",
        project_id=proj,
        description="When desktop Lens restarts, mobile lens.sock stays stale in bridge_server.py.",
    )

    # Exact / near-duplicate blocks server-side (D-111a) with structured JSON payload.
    with pytest.raises(ActionItemDuplicateBlockedError) as exc_info:
        _create(
            "Fix stale mobile socket recovery after desktop restart",
            project_id=proj,
            description="Mobile lens.sock remains stale after desktop restart in bridge_server.py.",
        )
    err_text = str(exc_info.value)
    assert "[lens:duplicate_ticket_blocked]" in err_text
    payload = json.loads(err_text.split("PAYLOAD:", 1)[1])
    assert payload["code"] == "duplicate_ticket_blocked"
    assert payload["matches"][0]["item_id"] == orig.id
    assert payload["resolutions"] == ["add_update", "link_and_create", "create_distinct"]

    # Resolution 1: add_update appends to existing ticket without creating a duplicate.
    returned = _create(
        "Fix stale mobile socket recovery after desktop restart",
        project_id=proj,
        description="Also seen on Linux Wayland wake-from-sleep.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="add_update",
            target_item_id=orig.id,
        ),
    )
    assert returned.id == orig.id
    all_active = _run(action_items_list_impl(_FakeHandle())).items
    assert len(all_active) == 1

    # Resolution 2: create_distinct refuses blank/short rationale (no silent bypass).
    with pytest.raises(RuntimeError, match="at least 8 characters"):
        _create(
            "Fix stale mobile socket recovery after desktop restart",
            project_id=proj,
            description="Different transport layer.",
            dedupe_resolution=ActionItemDedupeResolution(action="create_distinct", reason="dup"),
        )

    distinct = _create(
        "Fix stale mobile socket recovery after desktop restart",
        project_id=proj,
        description="Separate iOS WebSocket reconnect loop.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="create_distinct",
            reason="Targets iOS WebSocket reconnect loop rather than Unix socket file.",
        ),
    )
    assert distinct.id != orig.id
    assert "iOS WebSocket" in str(distinct.metadata.get("dedupeReason") or "")

    # Resolution 3: link_and_create creates ticket and records link atomically.
    done_item = _create(
        "Fix PACT read handle branch_id signature mismatch",
        project_id=proj,
        description="context_artifact_reader.py fails when branch_id is passed.",
        status="done",
    )
    reg_check = _run(
        action_item_check_duplicates_impl(
            ActionItemCheckDuplicatesArgs(
                title="Fix PACT read handle branch_id signature mismatch",
                description="Regression in context_artifact_reader.py after refactor.",
                project_id=proj,
            ),
            _FakeHandle(),
        )
    )
    assert reg_check.blocked is False
    assert any(
        m.item_id == done_item.id and m.classification == "possible_regression"
        for m in reg_check.matches
    )

    reg_ticket = _create(
        "Fix PACT read handle branch_id signature mismatch",
        project_id=proj,
        description="Regression in context_artifact_reader.py after refactor.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="link_and_create",
            target_item_id=done_item.id,
            link_kind="regression_of",
        ),
    )
    assocs = _run(
        action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=reg_ticket.id), _FakeHandle())
    )
    assert any(l.kind == "regression_of" and l.target_item_id == done_item.id for l in assocs.links)


def test_hybrid_semantic_paraphrase_and_archived_canonical_pointer(env: dict[str, Any]) -> None:
    proj = _project("Semantic")

    # Deterministic semantic embedder: maps two paraphrased phrases to nearly identical unit vectors.
    def fake_embedder(texts: list[str]) -> tuple[str, list[list[float]]]:
        vecs: list[list[float]] = []
        for t in texts:
            low = t.lower()
            if "keyring" in low or "credential" in low or "sign-in token" in low:
                v = [0.98, 0.19, 0.0, 0.0]
            elif "video" in low or "ffmpeg" in low:
                v = [0.0, 0.0, 0.99, 0.14]
            else:
                v = [0.1, 0.9, 0.1, 0.1]
            norm = math.sqrt(sum(x * x for x in v))
            vecs.append([x / norm for x in v])
        return "test-bge-small-384", vecs

    set_embedder_for_testing(fake_embedder)

    canon = _create(
        "Protect local operator keyring isolation",
        project_id=proj,
        description="Fail closed when caller lacks operator keyring.",
    )
    # Paraphrased query with almost zero lexical overlap triggers strong_duplicate via dense cosine!
    check = _run(
        action_item_check_duplicates_impl(
            ActionItemCheckDuplicatesArgs(
                title="Block unauthenticated agents from sign-in token escalation",
                description="Agents without credential must be rejected.",
                project_id=proj,
            ),
            _FakeHandle(),
        )
    )
    assert check.mode == "hybrid"
    assert check.blocked is True
    assert check.matches[0].item_id == canon.id
    assert check.matches[0].classification == "strong_duplicate"

    # Archive a duplicate and verify matching the archived ticket resolves to the live canonical!
    dup = _create(
        "Legacy video ffmpeg export stutter",
        project_id=proj,
        description="Export drops frames in ffmpeg pipeline.",
    )
    canon_video = _create(
        "Resolve video timeline render jitter",
        project_id=proj,
        description="Stabilize frame pacing in video renderer.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="create_distinct",
            reason="Broader timeline render pacing fix across all encoders.",
        ),
    )
    _run(
        action_item_archive_impl(
            ActionItemArchiveArgs(
                id=dup.id,
                reason="Folded into canonical video render ticket",
                actor="validator",
                canonical_item_id=canon_video.id,
            ),
            _FakeHandle(),
        )
    )
    ptr_check = _run(
        action_item_check_duplicates_impl(
            ActionItemCheckDuplicatesArgs(
                title="Legacy video ffmpeg export stutter",
                description="Export drops frames in ffmpeg pipeline.",
                project_id=proj,
            ),
            _FakeHandle(),
        )
    )
    assert ptr_check.matches
    assert ptr_check.matches[0].item_id == canon_video.id
    assert ptr_check.matches[0].via_archived_id == dup.id
    assert ptr_check.matches[0].via_archived_ref == dup.ref


def test_mechanical_sweep_decision_cap_execution_and_pair_memory(env: dict[str, Any]) -> None:
    proj = _project("Sweep")
    t1 = _create(
        "Dedupe semantic check on ticket creation",
        project_id=proj,
        description="Run hybrid check in action_items.py before inserting.",
        status="in_progress",
    )
    t2 = _create(
        "Dedupe semantic check on ticket creation",
        project_id=proj,
        description="Run hybrid check in action_items.py on create.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="create_distinct",
            reason="Seeded pair to exercise duplicate sweep clustering.",
        ),
    )
    t3 = _create(
        "Add archive view for superseded board items",
        project_id=proj,
        description="Dedicated Archived view with restore action.",
    )
    t4 = _create(
        "Add archive view for superseded board items",
        project_id=proj,
        description="Dedicated Archived view with restore button.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="create_distinct",
            reason="Seeded second pair to exercise sweep cap and keep_separate memory.",
        ),
    )

    # Dry run finds both clusters and creates zero Decision cards.
    dry = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=True, max_open=5),
            _FakeHandle(),
        )
    )
    assert dry.clusters_found == 2
    assert dry.decisions_created == 0

    # Real run with max_open=1 creates only 1 Decision card and caps the second!
    run1 = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=False, max_open=1),
            _FakeHandle(),
        )
    )
    assert run1.decisions_created == 1
    assert run1.skipped_cap == 1
    assert run1.open_dedupe_decisions == 1

    # Re-running while first is still open skips open cluster and still respects cap=1.
    run1_again = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=False, max_open=1),
            _FakeHandle(),
        )
    )
    assert run1_again.decisions_created == 0
    assert run1_again.skipped_open == 1

    # Answer first Decision with option (a): archive duplicate into canonical atomically!
    open_decs = _run(
        action_decisions_list_impl(ActionDecisionsListArgs(project_id=proj, state="open"), _FakeHandle())
    ).decisions
    assert len(open_decs) == 1
    d1 = open_decs[0]
    assert d1.area == "dedupe"
    ans1 = _run(
        action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d1.id, expected_revision=d1.revision, via="change", option_key="a"),
            _FakeHandle(),
        )
    )
    assert ans1.status == "ok"
    assert ans1.decision.state == "decided"

    # Verify one ticket in that cluster was archived non-destructively (not deleted!).
    archived_now = _run(action_items_archived_list_impl(ActionItemsArchivedListArgs(project_id=proj), _FakeHandle())).items
    assert len(archived_now) == 1
    assert archived_now[0].canonicalItemId in (t1.id, t2.id, t3.id, t4.id)

    # Next sweep creates the second cluster's Decision card.
    run2 = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=False, max_open=5),
            _FakeHandle(),
        )
    )
    assert run2.decisions_created == 1
    d2 = _run(
        action_decisions_list_impl(ActionDecisionsListArgs(project_id=proj, state="open"), _FakeHandle())
    ).decisions[0]

    # Answer second Decision with option (d): keep separate -> neither archived, remembered on future sweeps!
    ans2 = _run(
        action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d2.id, expected_revision=d2.revision, via="change", option_key="d"),
            _FakeHandle(),
        )
    )
    assert ans2.status == "ok"
    archived_after_d = _run(action_items_archived_list_impl(ActionItemsArchivedListArgs(project_id=proj), _FakeHandle())).items
    assert len(archived_after_d) == 1  # unchanged

    # Repeat sweep skips the keep_separate cluster automatically!
    run3 = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=False, max_open=5),
            _FakeHandle(),
        )
    )
    assert run3.decisions_created == 0
    assert run3.skipped_decided == 1


def test_sweep_decision_options_b_superseded_and_c_related(env: dict[str, Any]) -> None:
    proj = _project("SweepBC")
    old_t = _create(
        "Unify desktop log streaming endpoints",
        project_id=proj,
        description="Stream desktop logs over HTTP.",
    )
    new_t = _create(
        "Unify desktop log streaming endpoints v2",
        project_id=proj,
        description=(
            f"Supersedes {old_t.ref}: stream desktop, daemon, and proxy logs over unified "
            "structured JSONL endpoints with rotation and redaction."
        ),
        dedupe_resolution=ActionItemDedupeResolution(
            action="create_distinct",
            reason="Broader v2 scope superseding the initial desktop-only streaming task.",
        ),
    )

    sweep1 = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=False, max_open=5),
            _FakeHandle(),
        )
    )
    assert sweep1.decisions_created == 1
    assert sweep1.clusters[0].action_kind == "superseded"
    d1 = _run(
        action_decisions_list_impl(ActionDecisionsListArgs(project_id=proj, state="open"), _FakeHandle())
    ).decisions[0]
    assert d1.recommended_key == "b"

    # Answer option (b): archives older ticket as superseded by newer ticket!
    _run(
        action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d1.id, expected_revision=d1.revision, via="approve"),
            _FakeHandle(),
        )
    )
    archived = _run(action_items_archived_list_impl(ActionItemsArchivedListArgs(project_id=proj), _FakeHandle())).items
    assert [a.id for a in archived] == [old_t.id]
    assert archived[0].canonicalItemId == new_t.id
    assocs_new = _run(
        action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=new_t.id), _FakeHandle())
    )
    assert any(l.kind == "supersedes" and l.target_item_id == old_t.id for l in assocs_new.links)

    # Option (c): links as relates_to and keeps both open.
    first_item = _create(
        "Cache thumbnail decoding for linked board images",
        project_id=proj,
        description="Avoid re-decoding PNG thumbnails in action_item_associations.py.",
    )
    second_item = _create(
        "Cache thumbnail decoding for linked board images on mobile",
        project_id=proj,
        description="Avoid re-decoding PNG thumbnails on mobile in action_item_associations.py.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="create_distinct",
            reason="Mobile image cache sizing differs from desktop thumbnail cache.",
        ),
    )
    sweep2 = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=False, max_open=5),
            _FakeHandle(),
        )
    )
    assert sweep2.decisions_created == 1
    d2 = _run(
        action_decisions_list_impl(ActionDecisionsListArgs(project_id=proj, state="open"), _FakeHandle())
    ).decisions[0]
    _run(
        action_decision_answer_impl(
            ActionDecisionAnswerArgs(id=d2.id, expected_revision=d2.revision, via="change", option_key="c"),
            _FakeHandle(),
        )
    )
    active_ids = {i.id for i in _run(action_items_list_impl(_FakeHandle())).items}
    assert first_item.id in active_ids and second_item.id in active_ids
    first_associations = _run(
        action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=first_item.id), _FakeHandle())
    )
    assert any(l.kind == "relates_to" and l.target_item_id == second_item.id for l in first_associations.links)


def test_cli_create_gate_archive_restore_and_sweep(env: dict[str, Any], capsys: pytest.CaptureFixture[str]) -> None:
    import io
    from lens import cli as lens_cli

    proj = _project("CLI")
    calls: list[tuple[str, dict[str, Any]]] = []

    class _FakeClient:
        binding = "test"

        async def invoke(self, method: str, args: dict[str, Any]) -> Any:
            calls.append((method, args))
            if method == "projects.ref_lookup":
                return {"task": {"id": "board-cli-sample", "ref": args["ref"], "egregoreProjectId": proj, "project": "CLI", "updatedAt": 1}}
            if method == "projects.list_projects":
                return {"projects": [{"id": proj, "name": "CLI"}]}
            if method == "projects.action_item_check_duplicates":
                return {
                    "mode": "hybrid",
                    "blocked": True,
                    "verdict": "block",
                    "matches": [{"item_id": "board-orig", "ref": "T-10", "title": "Existing bug", "status": "todo", "score": 0.91, "classification": "strong_duplicate", "shared_anchors": ["cli.py"]}],
                }
            if method == "projects.action_item_create":
                return {"id": "board-new", "ref": "T-99"}
            if method == "projects.action_item_archive":
                return {"id": args["id"], "ref": "T-10", "archivedAt": 123456}
            if method == "projects.action_item_restore":
                return {"id": args["id"], "ref": "T-10", "archivedAt": None}
            if method == "projects.action_items_archived_list":
                return {"items": [{"id": "board-orig", "ref": "T-10", "status": "todo", "priority": "medium", "title": "Old", "canonicalItemRef": "T-5", "archiveReason": "dup"}]}
            if method == "projects.action_dedupe_sweep":
                return {"mode": "lexical_fallback", "scanned_count": 2, "clusters_found": 1, "decisions_created": 0}
            if method == "projects.action_dedupe_sweep_schedule_get":
                return {"paused": True, "interval_secs": 604800, "max_open": 5, "last_run_at_ms": None, "next_run_at_ms": None, "updated_by": "default", "updated_at_ms": None}
            if method == "projects.action_dedupe_sweep_schedule_set":
                return {"paused": bool(args["paused"]), "interval_secs": 604800, "max_open": 5, "last_run_at_ms": None, "next_run_at_ms": None if args["paused"] else 1234567, "updated_by": args.get("actor", "user"), "updated_at_ms": 1000}
            raise AssertionError(f"unexpected IPC {method}")

    client = _FakeClient()

    # --force bypass is rejected (D-111a)
    args_force = lens_cli.parser().parse_args([
        "projects", "ticket", "create", "--type", "bug", "--project", "CLI", "--who", "validator", "--title", "Fix login crash on desktop", "--force",
    ])
    with pytest.raises(lens_cli.CliError, match="--force bypass is removed"):
        _run(lens_cli.execute(args_force, client, io.StringIO("Repro details")))

    # Strong match blocks with exit code 3
    args_block = lens_cli.parser().parse_args([
        "projects", "ticket", "create", "--type", "bug", "--project", "CLI", "--who", "validator", "--title", "Fix login crash on desktop",
    ])
    with pytest.raises(lens_cli.CliError) as exc:
        _run(lens_cli.execute(args_block, client, io.StringIO("Repro details")))
    assert exc.value.code == 3

    # --distinct-reason sends structured dedupe_resolution
    args_distinct = lens_cli.parser().parse_args([
        "projects", "ticket", "create", "--type", "bug", "--project", "CLI", "--who", "validator", "--title", "Fix login crash on desktop",
        "--distinct-reason", "Separate Wayland keyring path",
    ])
    _run(lens_cli.execute(args_distinct, client, io.StringIO("Repro details")))
    create_call = next(a for m, a in calls if m == "projects.action_item_create")
    assert create_call["dedupe_resolution"] == {"action": "create_distinct", "reason": "Separate Wayland keyring path"}

    # archive + restore + list --archived + dedupe-sweep (+ --status/--pause/--resume)
    args_arch = lens_cli.parser().parse_args([
        "projects", "ticket", "archive", "T-10", "--who", "validator", "--reason", "Duplicate of T-5", "--canonical", "T-5",
    ])
    _run(lens_cli.execute(args_arch, client, io.StringIO("")))
    assert any(m == "projects.action_item_archive" and a["reason"] == "Duplicate of T-5" for m, a in calls)

    args_list_arch = lens_cli.parser().parse_args(["projects", "ticket", "list", "--archived"])
    _run(lens_cli.execute(args_list_arch, client, io.StringIO("")))
    assert "[ARCHIVED -> T-5]" in capsys.readouterr().out

    args_sweep = lens_cli.parser().parse_args(["projects", "ticket", "dedupe-sweep", "--who", "validator", "--dry-run"])
    _run(lens_cli.execute(args_sweep, client, io.StringIO("")))
    assert any(m == "projects.action_dedupe_sweep" and a["dry_run"] is True for m, a in calls)

    args_status = lens_cli.parser().parse_args(["projects", "ticket", "dedupe-sweep", "--status"])
    _run(lens_cli.execute(args_status, client, io.StringIO("")))
    assert '"paused": true' in capsys.readouterr().out

    args_resume = lens_cli.parser().parse_args(["projects", "ticket", "dedupe-sweep", "--who", "validator", "--resume"])
    _run(lens_cli.execute(args_resume, client, io.StringIO("")))
    assert any(m == "projects.action_dedupe_sweep_schedule_set" and a["paused"] is False for m, a in calls)

    args_pause = lens_cli.parser().parse_args(["projects", "ticket", "dedupe-sweep", "--who", "validator", "--pause"])
    _run(lens_cli.execute(args_pause, client, io.StringIO("")))
    assert any(m == "projects.action_dedupe_sweep_schedule_set" and a["paused"] is True for m, a in calls)


def test_pausable_weekly_sweep_ships_paused_by_default(env: dict[str, Any]) -> None:
    from lens.domains.projects.action_dedupe_sweep import (
        get_dedupe_sweep_schedule_sync,
        maybe_run_scheduled_dedupe_sweep,
        set_dedupe_sweep_schedule_sync,
    )
    from lens.schemas import ActionDedupeSweepScheduleSetArgs

    proj = _project("PausedSweep")
    _create(
        "Fix proxy SSE reconnect drops on mobile wake",
        project_id=proj,
        description="Mobile SSE stream disconnects after sleep in nexus-proxy.",
    )
    _create(
        "Fix proxy SSE reconnect drops after mobile wake",
        project_id=proj,
        description="Mobile SSE stream disconnects after sleep in nexus-proxy.",
        dedupe_resolution=ActionItemDedupeResolution(
            action="create_distinct",
            reason="Separate test ticket for verifying paused weekly sweep schedule.",
        ),
    )

    # Ships paused by default; scheduler is a strict no-op.
    sched0 = get_dedupe_sweep_schedule_sync()
    assert sched0.paused is True
    assert sched0.next_run_at_ms is None
    tick_paused = maybe_run_scheduled_dedupe_sweep(now_ms=10_000_000)
    assert tick_paused == {"ran": False, "reason": "paused"}
    open_decs = _run(action_decisions_list_impl(ActionDecisionsListArgs(project_id=proj, state="open"), _FakeHandle())).decisions
    assert len(open_decs) == 0

    # Manual sweep still works while paused and records last_run_at_ms without unpausing.
    manual = _run(
        action_dedupe_sweep_impl(
            ActionDedupeSweepArgs(project_id=proj, dry_run=False, max_open=5),
            _FakeHandle(),
        )
    )
    assert manual.decisions_created == 1
    sched_after_manual = get_dedupe_sweep_schedule_sync()
    assert sched_after_manual.paused is True
    assert sched_after_manual.last_run_at_ms is not None
    assert sched_after_manual.next_run_at_ms is None

    # Resume weekly schedule -> not due yet before next_run_at_ms -> runs once due and advances next_run_at_ms.
    base_ms = 2_000_000_000_000
    resumed = set_dedupe_sweep_schedule_sync(
        ActionDedupeSweepScheduleSetArgs(paused=False, interval_secs=3600, actor="user"),
        now_ms=base_ms,
    )
    assert resumed.paused is False
    assert resumed.next_run_at_ms is not None

    before_due = maybe_run_scheduled_dedupe_sweep(now_ms=resumed.next_run_at_ms - 1)
    assert before_due["ran"] is False
    assert before_due["reason"] == "not_due"

    at_due = maybe_run_scheduled_dedupe_sweep(now_ms=resumed.next_run_at_ms)
    assert at_due["ran"] is True
    sched_after_due = get_dedupe_sweep_schedule_sync()
    assert sched_after_due.last_run_at_ms == resumed.next_run_at_ms
    assert sched_after_due.next_run_at_ms == resumed.next_run_at_ms + 3600 * 1000

    # Pausing again disables scheduled runs immediately.
    repaused = set_dedupe_sweep_schedule_sync(
        ActionDedupeSweepScheduleSetArgs(paused=True, actor="user"),
        now_ms=resumed.next_run_at_ms + 7200 * 1000,
    )
    assert repaused.paused is True
    assert repaused.next_run_at_ms is None
    after_pause = maybe_run_scheduled_dedupe_sweep(now_ms=resumed.next_run_at_ms + 999_999_999)
    assert after_pause == {"ran": False, "reason": "paused"}


def test_extended_link_roundtrip_supersedes_duplicates_regression_of(env: dict[str, Any]) -> None:
    from lens.domains.projects.action_item_associations import (
        action_item_link_add_impl,
        action_item_link_update_impl,
    )
    from lens.schemas import ActionItemLinkAddArgs, ActionItemLinkUpdateArgs

    proj = _project("LinkRoundTrip")
    a = _create("Implement desktop keyring unlock flow", project_id=proj)
    b = _create("Add mobile push notification retry queue", project_id=proj)

    added = _run(
        action_item_link_add_impl(
            ActionItemLinkAddArgs(source_item_id=a.id, target_item_id=b.id, kind="supersedes"),
            _FakeHandle(),
        )
    )
    assert added.kind == "supersedes"

    # Extended -> legacy (prunes board_links row, inserts into action_item_links)
    to_legacy = _run(
        action_item_link_update_impl(
            ActionItemLinkUpdateArgs(id=added.id, item_id=a.id, kind="duplicates"),
            _FakeHandle(),
        )
    )
    assert to_legacy.kind == "duplicates"

    # Legacy -> extended (must UPSERT board_links without UNIQUE constraint failed: board_links.id)
    back_to_ext = _run(
        action_item_link_update_impl(
            ActionItemLinkUpdateArgs(id=added.id, item_id=a.id, kind="regression_of"),
            _FakeHandle(),
        )
    )
    assert back_to_ext.kind == "regression_of"
    assocs = _run(
        action_item_associations_list_impl(ActionItemAssociationsListArgs(item_id=a.id), _FakeHandle())
    )
    assert any(l.id == added.id and l.kind == "regression_of" for l in assocs.links)


def test_corrupt_derived_cache_and_embed_timeout_degrade_safely(env: dict[str, Any], monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from lens.domains.projects import action_dedupe

    proj = _project("DegradeSafe")
    _create(
        "Handle stale OAuth refresh token cleanly",
        project_id=proj,
        description="Refresh token expiry should prompt re-login without crashing daemon.",
    )

    # 1. Corrupt the derived SQLite cache file -> ticket creation still succeeds via pure lexical scoring.
    cache_path = Path(env["db"]).parent / "ticket-search-index.sqlite3"
    cache_path.write_bytes(b"not a valid sqlite database file!!!")
    monkeypatch.setattr(action_dedupe, "_TEST_EMBEDDER", None)
    monkeypatch.setenv("LENS_DEDUPE_DISABLE_VECTOR", "1")

    t2 = _create(
        "Add keyboard shortcut to jump between open tabs",
        project_id=proj,
        description="Support Ctrl+Tab navigation in workbench header.",
    )
    assert t2.id

    # 2. Missing local ONNX model / failing Lens embed provider degrades cleanly to None without PACT.
    from lens.domains.projects import ticket_search_index

    monkeypatch.delenv("LENS_DEDUPE_DISABLE_VECTOR", raising=False)
    monkeypatch.setenv("LENS_TICKET_SEARCH_MODEL_DIR", str(tmp_path / "missing-onnx-model"))
    monkeypatch.setenv("LENS_LOG_EMBEDDING_MODEL_DIR", str(tmp_path / "missing-onnx-model"))
    monkeypatch.setenv("PACT_VECTOR_SEARCH_MODEL_CACHE", str(tmp_path / "missing-onnx-model"))
    monkeypatch.setattr(ticket_search_index, "_EMBED_PROVIDER", None)
    ticket_search_index.reset_index_state()

    class _UnavailableProvider:
        model = "test-unavailable"
        dimensions = 384

        def available_reason(self) -> str:
            return "simulated missing local model"

        def embed(self, texts: list[str]) -> list[list[float]]:
            raise RuntimeError("should not be called")

    monkeypatch.setattr(ticket_search_index, "_EMBED_PROVIDER", _UnavailableProvider())
    res = action_dedupe._embed_texts(["hello world"])
    assert res is None


def test_legacy_iso_timestamps_do_not_break_dedupe_or_create(env: dict[str, Any]) -> None:
    import json
    import sqlite3
    from lens.domains.projects.action_dedupe import load_ticket_records

    proj = _project("LegacyIso")
    seeded = _create(
        "Legacy ISO timestamp ticket",
        project_id=proj,
        description="Seeded to simulate pre-migration ISO-8601 timestamps.",
    )
    conn = sqlite3.connect(env["db"])
    try:
        raw_json = conn.execute(
            "SELECT item_json FROM action_items WHERE id = ?",
            (seeded.id,),
        ).fetchone()[0]
        payload = json.loads(raw_json)
        payload["createdAt"] = "2026-12-09T04:14:54Z"
        payload["updatedAt"] = "2026-12-09T04:14:54Z"
        conn.execute(
            "UPDATE action_items SET item_json = ? WHERE id = ?",
            (json.dumps(payload), seeded.id),
        )
        conn.commit()
        records = load_ticket_records(conn, project_id=proj, include_archived=True)
        legacy_rec = next(r for r in records if r.item_id == seeded.id)
        assert legacy_rec.created_at_ms > 0
        assert legacy_rec.updated_at_ms == legacy_rec.created_at_ms
    finally:
        conn.close()

    # Creating a new ticket triggers pre-create duplicate check over the legacy row and must succeed.
    created = _create(
        "Support keyboard shortcuts in terminal drawer",
        project_id=proj,
        description="Unrelated ticket created while legacy ISO rows exist in action_items.",
    )
    assert created.id



