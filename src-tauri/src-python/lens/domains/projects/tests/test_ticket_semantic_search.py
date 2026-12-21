"""End-to-end tests for core Lens local semantic search for tickets."""
from __future__ import annotations

import asyncio
import json
import math
import os
import stat
from pathlib import Path
from typing import Any

import pytest

from lens.domains.comments import reply_ingress
from lens.domains.projects import action_dedupe, ticket_search_index
from lens.domains.projects.action_dedupe import (
    action_item_archive_impl,
    action_item_check_duplicates_impl,
    action_item_restore_impl,
)
from lens.domains.projects.action_item_updates import action_item_update_add_impl
from lens.domains.projects.action_items import (
    action_item_create_impl,
    action_item_delete_impl,
    action_item_update_impl,
)
from lens.domains.projects.crud import create_project_impl
from lens.domains.projects.ticket_search_index import (
    action_items_search_impl,
    action_items_search_rebuild_impl,
    set_embedder_for_testing,
)
from lens.schemas import (
    ActionItem,
    ActionItemArchiveArgs,
    ActionItemCheckDuplicatesArgs,
    ActionItemCreateArgs,
    ActionItemDeleteArgs,
    ActionItemRestoreArgs,
    ActionItemsSearchArgs,
    ActionItemsSearchRebuildArgs,
    ActionItemUpdateAddArgs,
    ActionItemUpdateArgs,
    CreateProjectArgs,
)


class _FakeHandle:
    pass


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _concept_embedder(texts: list[str]) -> tuple[str, list[list[float]]]:
    """Deterministic concept-space embedder so paraphrased queries match without word overlap."""
    concepts = [
        ("phone", "mobile", "composer", "pill", "banner", "send", "mic", "covering", "bottom-right"),
        ("gateway", "restart", "blank", "empty", "cache", "transcript", "reconnect"),
        ("jira", "workflow", "kanban", "columns", "status", "mapping", "atlassian"),
        ("terminal", "attaching", "hang", "timeout", "pty", "socket"),
        ("voice", "microphone", "dictation", "whisper", "speech", "stt", "audio"),
        ("video", "spine", "rail", "pinned", "plugin", "extensions"),
    ]
    out: list[list[float]] = []
    for raw in texts:
        low = raw.lower()
        vec = [0.0] * (len(concepts) + 2)
        for idx, words in enumerate(concepts):
            vec[idx] = float(sum(1 for w in words if w in low))
        # Tiny deterministic residual so every text has a non-zero norm.
        vec[-2] = 0.05
        vec[-1] = 0.05
        norm = math.sqrt(sum(v * v for v in vec)) or 1.0
        out.append([v / norm for v in vec])
    return "test-local-bge-small", out


@pytest.fixture
def env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setenv("LENS_BOARD_SCHEDULER_DISABLED", "1")
    monkeypatch.delenv("LENS_TICKET_SEARCH_DISABLE_VECTOR", raising=False)
    monkeypatch.delenv("LENS_DEDUPE_DISABLE_VECTOR", raising=False)
    import lens.appspace as appspace_mod
    import lens.stores.scaffold_cache as sc_mod

    db_path = tmp_path / "cache" / "ui-cache.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(sc_mod, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace_mod, "LENS_DATA_HOME", tmp_path)
    ticket_search_index.reset_index_state()
    set_embedder_for_testing(_concept_embedder)
    yield {"home": tmp_path, "db": db_path}
    set_embedder_for_testing(None)
    ticket_search_index.reset_index_state()


def _project(name: str) -> str:
    created = _run(create_project_impl(CreateProjectArgs(name=name), _FakeHandle()))
    return created.id


def _create(
    title: str,
    *,
    project_id: str,
    description: str = "",
    status: str = "todo",
    priority: str = "medium",
    labels: list[str] | None = None,
) -> ActionItem:
    item = ActionItem(
        id=f"item-{abs(hash((title, description, project_id))) % 10**9}",
        title=title,
        description=description,
        status=status,
        priority=priority,
        egregoreProjectId=project_id,
        labels=labels or [],
        createdAt=1_760_000_000_000,
        updatedAt=1_760_000_000_000,
    )
    return _run(action_item_create_impl(ActionItemCreateArgs(item=item), _FakeHandle()))


def test_semantic_paraphrase_exact_ref_and_command_layer_updates(env: dict[str, Any]) -> None:
    proj = _project("SemanticDemo")
    t_phone = _create(
        "Phone: Needs you as a banner at the top instead of a pill over the composer",
        project_id=proj,
        description="On mobile, the floating Needs you pill sits bottom-right over the composer and blocks the mic/send button.",
        priority="high",
    )
    _create(
        "Action Board Jira Cloud workflow status mapping",
        project_id=proj,
        description="Allow mapping Lens board statuses to Jira workflow status IDs.",
    )
    _create(
        "Desktop microphone shows Voice unavailable",
        project_id=proj,
        description="Local whisper dictation worker is not running on desktop.",
    )

    # 1. Paraphrased query with different wording ranks the right ticket #1.
    res = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="phone thing covering the send button", limit=5),
            _FakeHandle(),
        )
    )
    assert res.mode == "hybrid"
    assert res.modelId == "test-local-bge-small"
    assert len(res.matches) >= 1
    assert res.matches[0].itemId == t_phone.id
    assert res.matches[0].ref == t_phone.ref

    # 2. Exact-ref fast path never invokes the embedder.
    embed_calls: list[list[str]] = []

    def _counting_embedder(texts: list[str]) -> tuple[str, list[list[float]]]:
        embed_calls.append(list(texts))
        return _concept_embedder(texts)

    set_embedder_for_testing(_counting_embedder)
    ref_res = _run(
        action_items_search_impl(ActionItemsSearchArgs(query=t_phone.ref or "", limit=5), _FakeHandle())
    )
    assert ref_res.mode == "exact_ref"
    assert [m.itemId for m in ref_res.matches] == [t_phone.id]
    assert embed_calls == []

    # 3. Command-layer edit updates the index immediately without manual rebuild.
    set_embedder_for_testing(_concept_embedder)
    t_chat = _create(
        "Investigate startup issue",
        project_id=proj,
        description="Initial placeholder ticket.",
    )
    _run(
        action_item_update_impl(
            ActionItemUpdateArgs(
                id=t_chat.id,
                patch={
                    "title": "Keep chat transcript visible during gateway restart",
                    "description": "Local bounded cache prevents blank chat during gateway outages.",
                },
            ),
            _FakeHandle(),
        )
    )
    chat_res = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="blank chat when gateway restarts", limit=5),
            _FakeHandle(),
        )
    )
    assert chat_res.matches[0].itemId == t_chat.id

    # 4. Adding a progress update makes the update text searchable too.
    _run(
        action_item_update_add_impl(
            ActionItemUpdateAddArgs(
                item_id=t_chat.id,
                body="Verified pty terminal socket attaching timeout is unrelated.",
                author="validator",
                kind="note",
            ),
            _FakeHandle(),
        )
    )
    upd_res = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="terminal socket attaching timeout", limit=5),
            _FakeHandle(),
        )
    )
    assert any(m.itemId == t_chat.id for m in upd_res.matches[:3])

    # 5. Archive hides from default search, restore brings back, delete purges permanently.
    _run(
        action_item_archive_impl(
            ActionItemArchiveArgs(id=t_chat.id, reason="Duplicate resolved cleanly", actor="validator"),
            _FakeHandle(),
        )
    )
    after_arch = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="blank chat when gateway restarts", limit=5),
            _FakeHandle(),
        )
    )
    assert all(m.itemId != t_chat.id for m in after_arch.matches)

    with_arch = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="blank chat when gateway restarts", include_archived=True, limit=5),
            _FakeHandle(),
        )
    )
    assert any(m.itemId == t_chat.id for m in with_arch.matches)

    _run(action_item_restore_impl(ActionItemRestoreArgs(id=t_chat.id, actor="validator"), _FakeHandle()))
    _run(action_item_delete_impl(ActionItemDeleteArgs(id=t_chat.id), _FakeHandle()))
    after_del = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="blank chat when gateway restarts", include_archived=True, limit=5),
            _FakeHandle(),
        )
    )
    assert all(m.itemId != t_chat.id for m in after_del.matches)


def test_rebuild_from_scratch_corrupt_recovery_permissions_and_symlink_refusal(env: dict[str, Any]) -> None:
    proj = _project("RebuildSafety")
    t1 = _create(
        "Phone floating pill overlaps send button",
        project_id=proj,
        description="Move Needs you pill to top banner on mobile.",
    )
    index_path = Path(env["db"]).parent / ticket_search_index.INDEX_FILENAME

    # 1. Rebuild from scratch populates index and enforces 0600 permissions.
    rebuilt = _run(action_items_search_rebuild_impl(ActionItemsSearchRebuildArgs(), _FakeHandle()))
    assert rebuilt.ok is True
    assert rebuilt.indexed == 1
    assert rebuilt.embedded == 1
    assert rebuilt.mode == "hybrid"
    assert index_path.is_file()
    mode = stat.S_IMODE(os.lstat(index_path).st_mode)
    assert mode == 0o600

    # 2. Corrupt the derived index -> search self-heals cleanly without touching product DB.
    index_path.write_bytes(b"corrupt-non-sqlite-bytes-1234567890")
    ticket_search_index.reset_index_state()
    healed = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="mobile covering composer", limit=5),
            _FakeHandle(),
        )
    )
    assert healed.mode == "hybrid"
    assert healed.matches[0].itemId == t1.id

    # 3. Symlink at derived index path is refused (never overwrites target), degrades safely.
    decoy = Path(env["home"]) / "decoy.txt"
    decoy.write_text("must-not-be-touched", encoding="utf-8")
    ticket_search_index._unlink_index_files(index_path)
    index_path.symlink_to(decoy)
    ticket_search_index.reset_index_state()
    fallback = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="send button", limit=5),
            _FakeHandle(),
        )
    )
    assert fallback.matches[0].itemId == t1.id
    assert decoy.read_text(encoding="utf-8") == "must-not-be-touched"

    # 3b. Dedupe check_duplicates also refuses symlink and enforces 0600 on fresh index creation.
    dup_sym = _run(
        action_item_check_duplicates_impl(
            ActionItemCheckDuplicatesArgs(
                title="Phone floating pill overlaps send button",
                description="Move pill to top banner on mobile.",
                project_id=proj,
            ),
            _FakeHandle(),
        )
    )
    assert dup_sym.mode == "lexical_fallback"
    assert decoy.read_text(encoding="utf-8") == "must-not-be-touched"

    index_path.unlink()
    ticket_search_index.reset_index_state()
    dup_fresh = _run(
        action_item_check_duplicates_impl(
            ActionItemCheckDuplicatesArgs(
                title="Phone floating pill overlaps send button",
                description="Move pill to top banner on mobile.",
                project_id=proj,
            ),
            _FakeHandle(),
        )
    )
    assert dup_fresh.mode == "hybrid"
    assert index_path.is_file()
    assert stat.S_IMODE(os.lstat(index_path).st_mode) == 0o600

    # 4. Out-of-process / post-restart delete commits purge from BOTH search_items and search_fts.
    import sqlite3

    rebuilt2 = _run(action_items_search_rebuild_impl(ActionItemsSearchRebuildArgs(), _FakeHandle()))
    assert rebuilt2.indexed == 1

    raw_db = sqlite3.connect(str(env["db"]))
    try:
        raw_db.execute("DELETE FROM action_items WHERE id = ?", (t1.id,))
        raw_db.commit()
    finally:
        raw_db.close()

    ticket_search_index.reset_index_state()
    after_oop_del = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="send button", limit=5),
            _FakeHandle(),
        )
    )
    assert after_oop_del.matches == []

    # Verify the DELETE was actually committed to ticket-search-index.sqlite3 on disk.
    idx_check = sqlite3.connect(str(index_path))
    try:
        assert idx_check.execute("SELECT COUNT(*) FROM search_items WHERE item_id = ?", (t1.id,)).fetchone()[0] == 0
        assert idx_check.execute("SELECT COUNT(*) FROM search_fts WHERE item_id = ?", (t1.id,)).fetchone()[0] == 0
    finally:
        idx_check.close()


def test_lexical_fallback_mcp_dedupe_and_allowlist(env: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> None:
    for method in ("projects.action_items_search", "projects.action_items_search_rebuild"):
        assert method in reply_ingress._CLI_INVOKE_ALLOWED_METHODS

    # Ensure zero pact-memory-mcp dependency in Lens ticket search and dedupe.
    src_root = Path(ticket_search_index.__file__).parent
    for fname in ("ticket_search_index.py", "action_dedupe.py"):
        text = (src_root / fname).read_text(encoding="utf-8")
        assert "PACT_MEMORY_MCP_BIN" not in text
        assert "fastembed-onnx" not in text

    proj = _project("McpAndDedupe")
    t_phone = _create(
        "Phone: Needs you as a banner at the top instead of a pill over the composer",
        project_id=proj,
        description="Floating pill covers the send button on mobile screens.",
    )
    _create(
        "Jira status mapping API",
        project_id=proj,
        description="Per-project status IDs for Jira Cloud workflow columns.",
    )

    # 1. MCP action_board.list_items uses semantic search when query is provided.
    import sys

    plugin_root = Path(__file__).resolve().parents[6] / "plugins" / "lens.action-board"
    if str(plugin_root) not in sys.path:
        sys.path.insert(0, str(plugin_root))
    from lens_action_board import backend as mcp_backend
    from lens.plugin.tool_permissions import PluginToolCaller

    caller = PluginToolCaller(agent_id="a_validator", name="validator", project_id=proj, session_id="s_1")
    mcp_res = _run(
        mcp_backend._list_items(
            {"projectId": proj, "query": "mobile thing blocking mic composer", "limit": 5},
            caller,
            _FakeHandle(),
        )
    )
    assert mcp_res["total"] >= 1
    assert mcp_res["items"][0]["id"] == t_phone.id

    # 2. check-duplicates shares Lens's local embedder without pact-memory-mcp.
    dup = _run(
        action_item_check_duplicates_impl(
            ActionItemCheckDuplicatesArgs(
                title="Mobile floating badge sits over send button",
                description="Move floating pill to top banner on phone.",
                project_id=proj,
            ),
            _FakeHandle(),
        )
    )
    assert dup.mode == "hybrid"
    assert any(m.item_id == t_phone.id for m in dup.matches)

    # 3. Lexical fallback works cleanly when vectors are disabled.
    set_embedder_for_testing(None)
    monkeypatch.setenv("LENS_TICKET_SEARCH_DISABLE_VECTOR", "1")
    ticket_search_index.reset_index_state()
    lex_res = _run(
        action_items_search_impl(
            ActionItemsSearchArgs(query="workflow columns", limit=5),
            _FakeHandle(),
        )
    )
    assert lex_res.mode == "lexical_fallback"
    assert lex_res.matches[0].title == "Jira status mapping API"
