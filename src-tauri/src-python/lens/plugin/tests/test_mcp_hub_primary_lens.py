"""One explicitly designated primary Lens per MCP Hub publishes the bare canonical ids.

The release Lens runs from an alternate data home, so under the alternate-home guard it never published
``action_board`` and agents got no ``action_board__*`` tools. A single per-Hub designation record
(written once by the release launcher) makes that data home the primary: it publishes the bare
ids exactly like the default data home. Undesignated alternate homes keep the pairing behaviour, and
there is never more than one primary per Hub.
"""

from __future__ import annotations

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx
import pytest

from lens.plugin.mcp_hub_provider import (
    LEGACY_PUBLISHER_LOCK,
    MCP_HUB_PAIRING_FILENAME,
    _main,
    check_mcp_hub_publish_eligibility,
    clear_primary_designation,
    designate_primary_lens,
    primary_designation_path,
    read_primary_designation,
    resolve_mcp_hub_publish_identity,
    start_mcp_hub_providers,
    stop_mcp_hub_providers,
)
from lens.plugin.tests.test_mcp_hub_multihome import (
    _isolate_env,
    _patch_host_for_fake_hub,
    _use_default_data_home,
    _wait_for,
)
from lens.plugin.tests.test_mcp_hub_provider import (  # noqa: F401  (fixtures)
    FakeMcpHub,
    _write_hub_state,
    action_board_registry,
    isolated_env,
)
from lens.plugin.tools import PluginToolRegistry

_AGENT_TOOLS = {"list_items", "create_item", "update_item", "link_item", "request_attention"}


def _setup(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    """Isolate env; Hub at the default ``$HOME/.nexus/mcp-hub`` (as for the release Lens)."""
    _isolate_env(monkeypatch, tmp_path)
    monkeypatch.setenv("LENS_MCP_HUB_PRIMARY_DIR", str(tmp_path / "primary"))
    return tmp_path / "home" / ".nexus" / "mcp-hub"


@pytest.mark.asyncio
async def test_designated_primary_alternate_home_publishes_bare_action_board(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = _setup(monkeypatch, tmp_path)
    release_home = tmp_path / "lens-projects-dev"
    monkeypatch.setenv("LENS_DATA_HOME", str(release_home))
    # Without the designation the alternate-home guard refuses.
    assert check_mcp_hub_publish_eligibility()[0] is False

    ok, msg = designate_primary_lens(release_home)
    assert ok, msg
    assert designate_primary_lens(release_home)[0] is True  # idempotent
    record, issue = read_primary_designation()
    assert issue is None and record is not None
    assert Path(record.data_home) == release_home.resolve()
    assert Path(record.hub_state_dir) == state_dir.resolve()

    identity = resolve_mcp_hub_publish_identity()
    assert identity.eligible and identity.is_primary_home and identity.home_tag is None
    assert identity.publishes_bare_ids and not identity.is_default_home

    base_url = "http://127.0.0.1:4230"
    _write_hub_state(state_dir, admin_base_url=base_url, admin_token="adm_primary", pid=9301)
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_primary")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    _patch_host_for_fake_hub(monkeypatch, action_board_registry, client)
    await stop_mcp_hub_providers()
    try:
        host = await start_mcp_hub_providers(registry=action_board_registry)
        assert host is not None and host.home_tag is None
        assert await _wait_for(lambda: "action_board" in hub.providers)
        assert sorted(hub.providers) == ["action_board"], "the primary publishes only the bare id"
        reg = hub.register_calls[0]
        assert reg["providerId"] == "action_board"
        assert {t["id"] for t in reg["tools"]} >= _AGENT_TOOLS
        # Interlocks with any default-home desktop on the same legacy per-Hub lock.
        assert host.held_publisher_locks == frozenset({LEGACY_PUBLISHER_LOCK})
    finally:
        await stop_mcp_hub_providers()
        await client.aclose()
    # Primary publication never creates a pairing record.
    assert not (release_home / MCP_HUB_PAIRING_FILENAME).exists()


@pytest.mark.asyncio
async def test_undesignated_alternate_home_still_refuses(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    _setup(monkeypatch, tmp_path)
    primary = tmp_path / "lens-projects-dev"
    assert designate_primary_lens(primary)[0]
    sandbox = tmp_path / "sandbox-lens"
    monkeypatch.setenv("LENS_DATA_HOME", str(sandbox))
    eligible, reason = check_mcp_hub_publish_eligibility()
    assert eligible is False and "not paired" in reason
    await stop_mcp_hub_providers()
    try:
        assert await start_mcp_hub_providers(registry=action_board_registry) is None
    finally:
        await stop_mcp_hub_providers()
    assert not (sandbox / MCP_HUB_PAIRING_FILENAME).exists()

    # An explicitly paired sandbox still gets only its suffixed id, never the bare one.
    monkeypatch.setenv("LENS_MCP_HUB_ALLOW_ALT_DATA_HOME", "1")
    identity = resolve_mcp_hub_publish_identity()
    assert identity.eligible and not identity.publishes_bare_ids and identity.home_tag


def test_second_primary_claimant_is_refused(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    _setup(monkeypatch, tmp_path)
    first = tmp_path / "lens-projects-dev"
    second = tmp_path / "other-lens"
    assert designate_primary_lens(first)[0]
    before = primary_designation_path().read_bytes()

    ok, msg = designate_primary_lens(second)
    assert ok is False
    assert "refusing to designate" in msg and str(first.resolve()) in msg
    assert primary_designation_path().read_bytes() == before, "a second claimant never steals the id"

    # The CLI refuses the same way (exit 1, clear message).
    assert _main(["designate-primary", "--data-home", str(second)]) == 1
    assert "already is" in capsys.readouterr().out

    # The second home, run as Lens, does not publish bare ids.
    monkeypatch.setenv("LENS_DATA_HOME", str(second))
    assert resolve_mcp_hub_publish_identity(create_pairing=False).publishes_bare_ids is False

    # The default data home is a claimant too: while another home is primary it refuses.
    _use_default_data_home(monkeypatch)
    identity = resolve_mcp_hub_publish_identity()
    assert identity.eligible is False and "designated primary" in identity.reason

    # Moving the designation is explicit: clear, then designate.
    assert clear_primary_designation()[0]
    assert resolve_mcp_hub_publish_identity().eligible is True  # default home is primary again
    assert designate_primary_lens(second)[0]


def _nobody_publishes_bare_ids(monkeypatch: pytest.MonkeyPatch, release_home: Path) -> bool:
    """True when neither the recorded home nor the default home may publish the bare ids."""
    with monkeypatch.context() as patch:
        patch.setenv("LENS_DATA_HOME", str(release_home))
        release = resolve_mcp_hub_publish_identity(create_pairing=False)
    with monkeypatch.context() as patch:
        _use_default_data_home(patch)
        default = resolve_mcp_hub_publish_identity(create_pairing=False)
        assert default.is_default_home
    return not release.eligible and not default.eligible


def test_unusable_or_foreign_designation_grants_nothing(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _setup(monkeypatch, tmp_path)
    home = tmp_path / "lens-projects-dev"
    hub = str((tmp_path / "home/.nexus/mcp-hub").resolve())
    good = {"hubStateDir": hub, "dataHome": str(home.resolve())}
    path = primary_designation_path()
    path.parent.mkdir(parents=True)

    unusable = [
        "{not json",
        json.dumps([good]),
        json.dumps({**good, "hubStateDir": "/elsewhere/mcp-hub"}),
        json.dumps({**good, "dataHome": "relative/home"}),
        json.dumps({**good, "dataHome": f"{home}/../lens-projects-dev"}),
        json.dumps({**good, "dataHome": f"{home}/"}),
        json.dumps({**good, "dataHome": f"/{home}"}),
        json.dumps({**good, "dataHome": f"{home}\n"}),
        json.dumps({**good, "padding": "x" * 5000}),
    ]
    for text in unusable:
        path.write_text(text, encoding="utf-8")
        assert read_primary_designation()[1] is not None, text[:80]
        assert _nobody_publishes_bare_ids(monkeypatch, home), text[:80]
        assert designate_primary_lens(home)[0] is False  # never overwrites an unusable record

    # A linked record is not followed, even when it points at a good one.
    path.unlink()
    real = tmp_path / "real.json"
    real.write_text(json.dumps(good), encoding="utf-8")
    path.symlink_to(real)
    assert _nobody_publishes_bare_ids(monkeypatch, home)

    # Clearing the record hands the bare ids back to the default home.
    assert clear_primary_designation()[0] is True
    assert real.exists()
    _use_default_data_home(monkeypatch)
    assert resolve_mcp_hub_publish_identity(create_pairing=False).publishes_bare_ids


def test_a_linked_record_folder_is_never_read_written_or_cleared(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup(monkeypatch, tmp_path)
    home = tmp_path / "lens-projects-dev"
    path = primary_designation_path()
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    path.parent.symlink_to(elsewhere, target_is_directory=True)

    assert designate_primary_lens(home)[0] is False
    assert list(elsewhere.iterdir()) == []
    planted = elsewhere / path.name
    planted.write_text(
        json.dumps({"hubStateDir": str((tmp_path / "home/.nexus/mcp-hub").resolve()), "dataHome": str(home.resolve())}),
        encoding="utf-8",
    )
    assert _nobody_publishes_bare_ids(monkeypatch, home)
    assert clear_primary_designation()[0] is False
    assert planted.exists()


def test_two_homes_racing_to_designate_leave_exactly_one_primary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _setup(monkeypatch, tmp_path)
    homes = [tmp_path / "first", tmp_path / "second"]

    def race(claims: list[Path]) -> list[bool]:
        barrier = threading.Barrier(len(claims))

        def claim(home: Path) -> bool:
            barrier.wait(timeout=5)
            return designate_primary_lens(home)[0]

        with ThreadPoolExecutor(len(claims)) as pool:
            return list(pool.map(claim, claims))

    for _ in range(40):
        won = race(homes)
        assert sorted(won) == [False, True]
        record, issue = read_primary_designation()
        assert issue is None and record is not None
        assert Path(record.data_home) == homes[won.index(True)].resolve()
        assert [entry.name for entry in primary_designation_path().parent.iterdir()] == [primary_designation_path().name]
        assert clear_primary_designation()[0]

    # The same home claiming twice at once succeeds both times.
    for _ in range(20):
        assert race([homes[0], homes[0]]) == [True, True]
        assert clear_primary_designation()[0]


def test_losing_the_race_reads_the_winner_once(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """A winner that vanishes or is damaged right after the race is a refusal, never a retry loop."""
    _setup(monkeypatch, tmp_path)
    attempts: list[Path] = []

    def always_taken(source: Path, target: Path, **_kwargs: object) -> None:
        attempts.append(target)
        raise FileExistsError(target)

    monkeypatch.setattr("lens.plugin.mcp_hub_provider.os.link", always_taken)
    assert designate_primary_lens(tmp_path / "first")[0] is False
    assert len(attempts) == 1


def _write_current_hub_json(state_dir: Path, *, mcp_url: str, bind: str, token: str) -> None:
    """hub.json as current Hubs write it: no ``adminBaseUrl`` (provider routes share the /mcp bind)."""
    state_dir.mkdir(parents=True, exist_ok=True)
    (state_dir / "admin.token").write_text(token + "\n", encoding="utf-8")
    (state_dir / "hub.json").write_text(
        json.dumps(
            {
                "pid": 4242,
                "node": "local",
                "bindAddr": bind,
                "mcpUrl": mcp_url,
                "ipcSocket": str(state_dir / "hub.sock"),
                "adminTokenPath": str(state_dir / "admin.token"),
                "brokerMode": "live",
                "suppressedServers": [],
                "ready": True,
            }
        ),
        encoding="utf-8",
    )


def test_discovers_current_hub_json_without_admin_base_url(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from lens.plugin.mcp_hub_provider import discover_hub

    _setup(monkeypatch, tmp_path)
    state_dir = tmp_path / "hub"
    _write_current_hub_json(state_dir, mcp_url="http://127.0.0.1:4102/mcp", bind="127.0.0.1:4102", token="adm_now")
    found = discover_hub(state_dir)
    assert found is not None and found.admin_base_url == "http://127.0.0.1:4102"
    assert found.admin_token == "adm_now"

    # bindAddr is the last fallback; non-loopback values still fail closed.
    doc = json.loads((state_dir / "hub.json").read_text())
    doc.pop("mcpUrl")
    (state_dir / "hub.json").write_text(json.dumps(doc))
    assert discover_hub(state_dir).admin_base_url == "http://127.0.0.1:4102"
    doc["bindAddr"] = "10.0.0.5:4102"
    (state_dir / "hub.json").write_text(json.dumps(doc))
    assert discover_hub(state_dir) is None
    doc["mcpUrl"] = "http://127.0.0.1:4102/other/mcp"
    (state_dir / "hub.json").write_text(json.dumps(doc))
    assert discover_hub(state_dir) is None
    doc["mcpUrl"] = "http://evil.example:4102/mcp"
    (state_dir / "hub.json").write_text(json.dumps(doc))
    assert discover_hub(state_dir) is None


@pytest.mark.asyncio
async def test_primary_publishes_to_a_current_hub_json(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    action_board_registry: PluginToolRegistry,
) -> None:
    state_dir = _setup(monkeypatch, tmp_path)
    release_home = tmp_path / "lens-projects-dev"
    monkeypatch.setenv("LENS_DATA_HOME", str(release_home))
    assert designate_primary_lens(release_home)[0]
    base_url = "http://127.0.0.1:4231"
    _write_current_hub_json(state_dir, mcp_url=f"{base_url}/mcp", bind="127.0.0.1:4231", token="adm_cur")
    hub = FakeMcpHub(base_url=base_url, admin_token="adm_cur")
    client = httpx.AsyncClient(transport=httpx.MockTransport(hub.handle), trust_env=False)
    _patch_host_for_fake_hub(monkeypatch, action_board_registry, client)
    await stop_mcp_hub_providers()
    try:
        assert await start_mcp_hub_providers(registry=action_board_registry) is not None
        assert await _wait_for(lambda: "action_board" in hub.providers)
        assert {t["id"] for t in hub.register_calls[0]["tools"]} >= _AGENT_TOOLS
    finally:
        await stop_mcp_hub_providers()
        await client.aclose()
