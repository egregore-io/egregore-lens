"""Regression tests for T-1824 cold-start optimizations.

Covers:
1. Cache-first ``scaffolds.providers``: returns from RAM/disk cache without
   importing ``egregore`` or blocking on network ``catalog.refresh``; live
   env-var credential checks update ``available`` immediately; stale caches
   trigger background refresh; symlink/corrupt cache files are safely rejected.
2. Bridge-first lazy command/domain loading: ``construct_services_fast`` skips
   heavy domain & plugin backends at boot, loads domains on demand once under
   concurrent dispatch, and converges to the full command surface after warmup.
"""

from __future__ import annotations

import asyncio
import json
import os
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pytest

from lens import provider_catalog
from lens.domains.scaffolds import registry as scaffolds_registry
from lens.runtime import command as command_runtime


def _sample_cache_entries() -> list[dict[str, Any]]:
    return [
        {
            "provider": "openai",
            "label": "OpenAI",
            "env_vars": ["OPENAI_API_KEY"],
            "models": [
                {
                    "id": "openai:gpt-5",
                    "model": "gpt-5",
                    "label": "GPT-5",
                    "provider": "openai",
                    "attachment": True,
                    "reasoning": True,
                    "tool_call": True,
                }
            ],
        },
        {
            "provider": "ollama",
            "label": "Ollama",
            "env_vars": [],
            "models": [
                {
                    "id": "ollama:qwen3",
                    "model": "qwen3",
                    "label": "Qwen 3",
                    "provider": "ollama",
                    "attachment": False,
                    "reasoning": False,
                    "tool_call": True,
                }
            ],
        },
    ]


def test_provider_catalog_disk_cache_reads_without_egregore_and_tracks_live_env(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache_path = tmp_path / "provider-catalog-cache.json"
    monkeypatch.setattr(provider_catalog, "_catalog_cache_path", lambda: cache_path)
    provider_catalog.reset_provider_catalog_cache_for_tests()

    now = time.time()
    provider_catalog._write_catalog_cache(cache_path, _sample_cache_entries(), updated_at=now)
    assert cache_path.exists()
    assert stat.S_IMODE(cache_path.stat().st_mode) == 0o600

    # Reading the cached catalog must not touch egregore or network refresh.
    def _boom() -> Any:
        raise AssertionError("egregore catalog must not be imported on warm disk cache hit")

    monkeypatch.setattr(provider_catalog, "_get_catalog", _boom)

    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    cached = provider_catalog.read_cached_provider_catalog(now=now + 10)
    assert cached is not None
    groups, is_stale = cached
    assert is_stale is False
    by_provider = {g["provider"]: g for g in groups}
    assert by_provider["openai"]["available"] is False
    assert by_provider["ollama"]["available"] is True
    assert "env_vars" not in by_provider["openai"]

    # Setting the env var flips available=True immediately on cached read.
    monkeypatch.setenv("OPENAI_API_KEY", "sk-t1824-test")
    cached_after = provider_catalog.read_cached_provider_catalog(now=now + 20)
    assert cached_after is not None
    groups_after, is_stale_after = cached_after
    assert is_stale_after is False
    by_provider_after = {g["provider"]: g for g in groups_after}
    assert by_provider_after["openai"]["available"] is True

    # Stale timestamp flags background refresh while still returning cached groups.
    stale_ts = now + provider_catalog.PROVIDER_CATALOG_REFRESH_TTL_SEC + 5
    cached_stale = provider_catalog.read_cached_provider_catalog(now=stale_ts)
    assert cached_stale is not None
    _, is_stale_flag = cached_stale
    assert is_stale_flag is True


def test_provider_catalog_cache_rejects_symlink_and_corrupt_json(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "secret.json"
    target.write_text(
        json.dumps({"version": 1, "updatedAt": time.time(), "groups": _sample_cache_entries()}),
        encoding="utf-8",
    )
    link = tmp_path / "provider-catalog-cache.json"
    link.symlink_to(target)

    monkeypatch.setattr(provider_catalog, "_catalog_cache_path", lambda: link)
    provider_catalog.reset_provider_catalog_cache_for_tests()
    assert provider_catalog.read_cached_provider_catalog() is None

    # Corrupt JSON file returns None cleanly rather than raising.
    corrupt = tmp_path / "corrupt-cache.json"
    corrupt.write_text("{not-json", encoding="utf-8")
    monkeypatch.setattr(provider_catalog, "_catalog_cache_path", lambda: corrupt)
    provider_catalog.reset_provider_catalog_cache_for_tests()
    assert provider_catalog.read_cached_provider_catalog() is None


def test_list_providers_returns_cache_immediately_and_schedules_refresh_only_when_stale(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cache_path = tmp_path / "provider-catalog-cache.json"
    monkeypatch.setattr(provider_catalog, "_catalog_cache_path", lambda: cache_path)
    provider_catalog.reset_provider_catalog_cache_for_tests()
    scaffolds_registry.reset_provider_refresh_for_tests()

    scheduled: list[tuple[bool, float]] = []
    monkeypatch.setattr(
        scaffolds_registry,
        "_schedule_background_catalog_refresh",
        lambda *, refresh_network=True, delay_sec=1.0: scheduled.append((refresh_network, delay_sec)),
    )

    now = time.time()
    provider_catalog._write_catalog_cache(cache_path, _sample_cache_entries(), updated_at=now)

    fresh = asyncio.run(scaffolds_registry.list_providers(None))  # type: ignore[arg-type]
    assert len(fresh.groups) == 2
    assert scheduled == []

    # Rewrite with stale timestamp and clear memory cache -> returns cached AND schedules refresh.
    stale_at = now - provider_catalog.PROVIDER_CATALOG_REFRESH_TTL_SEC - 60
    provider_catalog._write_catalog_cache(cache_path, _sample_cache_entries(), updated_at=stale_at)
    provider_catalog.reset_provider_catalog_cache_for_tests()

    stale_res = asyncio.run(scaffolds_registry.list_providers(None))  # type: ignore[arg-type]
    assert len(stale_res.groups) == 2
    assert scheduled == [(True, 1.0)]


def test_lazy_domain_dispatch_runs_loader_once_under_concurrency() -> None:
    snapshot = dict(command_runtime._LAZY_DOMAIN_LOADERS)
    orig_cmds = dict(command_runtime._REGISTRY)
    calls = 0
    gate = threading.Event()
    lock = threading.Lock()
    domain = "t1824_lazy_probe"

    command_runtime.register_wire_domain(domain, owner="test.t1824")
    try:
        class _ProbeService(command_runtime.CommandService):
            name = domain

            @command_runtime.register_command
            def echo(self, body: dict[str, Any] | None = None) -> dict[str, Any]:
                return {"value": (body or {}).get("value", "ok")}

        def _loader() -> None:
            nonlocal calls
            gate.wait(timeout=2.0)
            with lock:
                calls += 1
            _ProbeService()

        command_runtime.register_lazy_domain(domain, _loader)

        async def _run() -> list[Any]:
            loop = asyncio.get_running_loop()
            loop.call_later(0.02, gate.set)
            return await asyncio.gather(
                command_runtime.dispatch(f"{domain}.echo", {"value": "a"}, None),
                command_runtime.dispatch(f"{domain}.echo", {"value": "b"}, None),
                command_runtime.dispatch(f"{domain}.echo", {"value": "c"}, None),
            )

        results = asyncio.run(_run())
        assert calls == 1
        assert [r["value"] for r in results] == ["a", "b", "c"]
    finally:
        command_runtime._REGISTRY.clear()
        command_runtime._REGISTRY.update(orig_cmds)
        command_runtime._NAME_INDEX_SIZE = -1
        command_runtime._LAZY_DOMAIN_LOADERS.clear()
        command_runtime._LAZY_DOMAIN_LOADERS.update(snapshot)
        command_runtime._EXTRA_DOMAINS.discard(domain)


def test_construct_services_fast_is_lazy_and_matches_full_command_surface(tmp_path: Path) -> None:
    """Run in a fresh subprocess so sys.modules reflects true cold boot."""
    script = r"""
import asyncio
import json
import sys
import time

from lens.runtime.app import construct_services_fast
from lens.runtime.command import _REGISTRY, dispatch, ensure_domain_loaded

t0 = time.perf_counter()
warmup_domains, lazy_plugins = construct_services_fast()
boot_ms = (time.perf_counter() - t0) * 1000.0

eager_heavy = [
    m for m in (
        "egregore",
        "egregore.providers.catalog",
        "lens.domains.logs",
        "lens.domains.analytics",
        "lens_nexus_plugin.backend",
    )
    if m in sys.modules
]
eager_count = len(_REGISTRY)

res = asyncio.run(dispatch("health.ping", {}, None))

for domain in warmup_domains:
    ensure_domain_loaded(domain)
lazy_plugins.reconcile_once()

print(json.dumps({
    "boot_ms": round(boot_ms, 2),
    "eager_heavy": eager_heavy,
    "eager_count": eager_count,
    "warm_count": len(_REGISTRY),
    "has_health": "health.ping" in _REGISTRY,
    "has_scaffolds_providers": "scaffolds.providers" in _REGISTRY,
    "has_projects_list": "projects.list_projects" in _REGISTRY,
    "has_nexus_ping": any(k.startswith("nexus.") for k in _REGISTRY),
    "ping_ok": bool(res),
}))
"""
    env = dict(os.environ)
    env["XDG_STATE_HOME"] = str(tmp_path / "state")
    env["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    env["XDG_DATA_HOME"] = str(tmp_path / "data")
    proc = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=True,
    )
    payload = json.loads(proc.stdout.strip().splitlines()[-1])
    assert payload["eager_heavy"] == [], f"heavy modules imported eagerly: {payload['eager_heavy']}"
    assert payload["eager_count"] < 30
    assert payload["warm_count"] > 200
    assert payload["has_health"] is True
    assert payload["has_scaffolds_providers"] is True
    assert payload["has_projects_list"] is True
    assert payload["has_nexus_ping"] is True
    assert payload["ping_ok"] is True


def test_plugins_interop_bootstrap_and_tools_list_complete_without_warmup(tmp_path: Path) -> None:
    """T-1824 r2: plugins.interop_bootstrap and plugins.tools_list must see all
    bundled plugins and tools immediately after construct_services_fast() with
    zero prior background warmup."""
    script = r"""
import asyncio
import json

from lens.runtime.app import construct_services_fast
from lens.runtime.command import dispatch

construct_services_fast()

bootstrap = asyncio.run(dispatch("plugins.interop_bootstrap", {}, None))
tools = asyncio.run(dispatch("plugins.tools_list", {}, None))

boot_val = bootstrap.get("value", {}) if isinstance(bootstrap, dict) else {}
plugin_ids = sorted(boot_val.get("plugins", {}).keys()) if isinstance(boot_val, dict) else []
tool_rows = tools.get("tools", []) if isinstance(tools, dict) else []
tool_names = [t.get("name") or t.get("id") for t in tool_rows if isinstance(t, dict)]

print(json.dumps({
    "ok": bool(isinstance(bootstrap, dict) and bootstrap.get("ok") is True),
    "plugin_ids": plugin_ids,
    "tool_count": len(tool_names),
    "has_nexus": "lens.nexus" in plugin_ids,
    "action_board_tool_count": sum(
        1 for t in tool_rows
        if isinstance(t, dict) and (t.get("pluginId") == "lens.action-board" or t.get("plugin_id") == "lens.action-board")
    ),
}))
"""
    env = dict(os.environ)
    env["XDG_STATE_HOME"] = str(tmp_path / "state")
    env["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    env["XDG_DATA_HOME"] = str(tmp_path / "data")
    proc = subprocess.run(
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=True,
    )
    payload = json.loads(proc.stdout.strip().splitlines()[-1])
    assert payload["ok"] is True, f"bootstrap failed: {payload}"
    assert payload["has_nexus"] is True, f"missing lens.nexus in {payload}"
    assert payload["tool_count"] >= 1, f"expected bundled plugin tools, got {payload}"
    assert payload["action_board_tool_count"] >= 1, f"missing action-board tools: {payload}"


def test_lazy_dispatch_waits_for_slow_init_and_post_init_hooks() -> None:
    """T-1824 r2: even after CommandService.__new__ inserts wires into _REGISTRY,
    concurrent dispatches (both namespaced and bare) must wait until __init__ and
    post-init hooks finish before invoking the command."""
    snapshot = dict(command_runtime._LAZY_DOMAIN_LOADERS)
    orig_cmds = dict(command_runtime._REGISTRY)
    domain = "t1824_slow_init"
    entered_init = threading.Event()
    release_init = threading.Event()
    post_init_done = False

    command_runtime.register_wire_domain(domain, owner="test.t1824.r2")
    try:
        class _SlowService(command_runtime.CommandService):
            name = domain

            def __init__(self) -> None:
                # At this moment __new__ has ALREADY placed wires into _REGISTRY!
                entered_init.set()
                release_init.wait(timeout=3.0)
                self.ready = True

            @command_runtime.register_command
            def read_slow_state(self) -> dict[str, bool]:
                return {"ready": getattr(self, "ready", False), "post_init": post_init_done}

        def _loader() -> None:
            nonlocal post_init_done
            _SlowService()
            post_init_done = True

        command_runtime.register_lazy_domain(domain, _loader)

        # Simulate background warmup starting the domain loader on a worker thread.
        warmup_thread = threading.Thread(
            target=command_runtime.ensure_domain_loaded, args=(domain,)
        )
        warmup_thread.start()
        assert entered_init.wait(timeout=2.0)

        # Wire is already in _REGISTRY, yet __init__ has NOT completed yet.
        assert f"{domain}.read_slow_state" in command_runtime._REGISTRY

        async def _run() -> list[Any]:
            loop = asyncio.get_running_loop()
            # Release __init__ shortly after both dispatches start waiting.
            loop.call_later(0.05, release_init.set)
            return await asyncio.gather(
                command_runtime.dispatch(f"{domain}.read_slow_state", {}, None),
                command_runtime.dispatch("read_slow_state", {}, None),
            )

        results = asyncio.run(_run())
        warmup_thread.join(timeout=2.0)
        assert results == [
            {"ready": True, "post_init": True},
            {"ready": True, "post_init": True},
        ]
    finally:
        release_init.set()
        with command_runtime._REGISTRY_LOCK:
            command_runtime._REGISTRY.clear()
            command_runtime._REGISTRY.update(orig_cmds)
            command_runtime._NAME_INDEX_SIZE = -1
        command_runtime._LAZY_DOMAIN_LOADERS.clear()
        command_runtime._LAZY_DOMAIN_LOADERS.update(snapshot)
        command_runtime._EXTRA_DOMAINS.discard(domain)


def test_list_providers_rebuilds_when_cached_model_fails_validation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1824 r2 nit: corrupt model row inside valid JSON cache falls back to local rebuild."""
    cache_path = tmp_path / "provider-catalog-cache.json"
    monkeypatch.setattr(provider_catalog, "_catalog_cache_path", lambda: cache_path)
    provider_catalog.reset_provider_catalog_cache_for_tests()
    scaffolds_registry.reset_provider_refresh_for_tests()

    # Valid outer JSON shape, invalid ProviderModel item (missing required keys).
    bad_entries = [{"provider": "openai", "env_vars": [], "models": [{"broken": True}]}]
    provider_catalog._write_catalog_cache(cache_path, bad_entries, updated_at=time.time())

    rebuilt: list[bool] = []

    def _fake_build(*, refresh_network: bool = False) -> list[dict[str, Any]]:
        rebuilt.append(refresh_network)
        return provider_catalog._project_catalog_groups(_sample_cache_entries())

    monkeypatch.setattr(provider_catalog, "build_and_cache_catalog", _fake_build)
    monkeypatch.setattr(
        scaffolds_registry,
        "_schedule_background_catalog_refresh",
        lambda **_kwargs: None,
    )

    res = asyncio.run(scaffolds_registry.list_providers(None))  # type: ignore[arg-type]
    assert rebuilt == [False]
    assert len(res.groups) == 2


def test_transient_import_deadlock_does_not_mark_plugin_failed_and_retries(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T-1846: a transient _DeadlockError during plugin backend import must not
    permanently mark the plugin FAILED for the session — subsequent calls retry
    and load the plugin cleanly."""
    import importlib
    from lens.bus import LaneBus
    from lens.plugin.data.api import DataLayer
    from lens.plugin.interop import InteropBroker
    from lens.plugin.loader import _TransientPluginImportError, register_lazy_bundled_plugins
    from lens.plugin.tools import PluginToolRegistry

    plugin_id = "lens.t1846-retry"
    ns = "t1846_retry"
    plugin_dir = tmp_path / plugin_id
    pkg_dir = plugin_dir / "t1846_retry_mod"
    pkg_dir.mkdir(parents=True)
    (plugin_dir / "lens-plugin.json").write_text(
        json.dumps(
            {
                "id": plugin_id,
                "name": "T1846 Retry Test",
                "description": "Transient import retry regression fixture",
                "version": "0.1.0",
                "kernel": ">=1 <2",
                "backend": {"kind": "python", "module": "t1846_retry_mod.backend"},
            }
        ),
        encoding="utf-8",
    )
    (pkg_dir / "__init__.py").write_text("", encoding="utf-8")
    (pkg_dir / "backend.py").write_text(
        "def register(host):\n"
        "    @host.command\n"
        "    def ping():\n"
        "        return {'ok': True, 'plugin': 't1846'}\n",
        encoding="utf-8",
    )

    snapshot = dict(command_runtime._LAZY_DOMAIN_LOADERS)
    orig_cmds = dict(command_runtime._REGISTRY)
    interop = InteropBroker(tmp_path / "interop.sqlite3")
    tools = PluginToolRegistry()
    bus = LaneBus(tmp_path / "bus")
    data_layer = DataLayer(tmp_path / "plugin-data.sqlite3")

    deadlock_cls = getattr(getattr(importlib, "_bootstrap", None), "_DeadlockError", ImportError)
    real_import = importlib.import_module
    remaining_failures = 4  # Exhaust inner retry loop once so lazy loader sees failure

    def flaky_import(name: str, package: str | None = None) -> Any:
        nonlocal remaining_failures
        if name == "t1846_retry_mod.backend" and remaining_failures > 0:
            remaining_failures -= 1
            raise deadlock_cls("deadlock detected by _ModuleLock('lens.schemas.themes')")
        return real_import(name, package)

    monkeypatch.setattr(importlib, "import_module", flaky_import)
    try:
        coordinator = register_lazy_bundled_plugins(
            plugins_root=tmp_path,
            interop=interop,
            tool_registry=tools,
            lane_bus=bus,
            data_layer=data_layer,
        )

        # First attempt fails transiently: must raise _TransientPluginImportError,
        # keep the domain pending for retry, and NOT record the plugin as FAILED.
        with pytest.raises(_TransientPluginImportError):
            command_runtime.ensure_domain_loaded(ns)

        assert coordinator.registry.get(plugin_id) is None
        assert ns in command_runtime._LAZY_DOMAIN_LOADERS
        installed = interop.installed.get(plugin_id)
        if installed is not None:
            assert installed.status != "failed"

        # Second attempt succeeds cleanly via dispatch() and reconciles cleanly.
        res = asyncio.run(command_runtime.dispatch(f"{ns}.ping", {}, None))
        assert res == {"ok": True, "plugin": "t1846"}
        loaded = coordinator.registry.get(plugin_id)
        assert loaded is not None and loaded.ok is True
        assert ns not in command_runtime._LAZY_DOMAIN_LOADERS
        coordinator.reconcile_once()
        assert coordinator._reconciled is True
    finally:
        import sys
        sys.modules.pop("t1846_retry_mod.backend", None)
        sys.modules.pop("t1846_retry_mod", None)
        if str(plugin_dir) in sys.path:
            sys.path.remove(str(plugin_dir))
        with command_runtime._REGISTRY_LOCK:
            command_runtime._REGISTRY.clear()
            command_runtime._REGISTRY.update(orig_cmds)
            command_runtime._NAME_INDEX_SIZE = -1
        command_runtime._LAZY_DOMAIN_LOADERS.clear()
        command_runtime._LAZY_DOMAIN_LOADERS.update(snapshot)
        command_runtime._EXTRA_DOMAINS.discard(ns)


def test_concurrent_first_calls_across_domains_50_runs_zero_failures(tmp_path: Path) -> None:
    """T-1846: serialize lazy domain loading behind one re-entrant lock and
    initialize lens.schemas eagerly before concurrent RPCs; 50 runs of concurrent
    first calls across domains must complete with 0 failures and 0 deadlocks."""
    # 1. Verify construct_services_fast() initializes lens.schemas eagerly and
    #    handles concurrent first RPCs across domains in a cold subprocess.
    cold_script = r"""
import asyncio
import json
import sys

from lens.runtime.app import construct_services_fast
from lens.runtime.command import dispatch

warmup_domains, lazy_plugins = construct_services_fast()
schemas_eager = all(
    m in sys.modules
    for m in ("lens.schemas", "lens.schemas.themes", "lens.schemas.usage")
)

async def burst() -> list[object]:
    return await asyncio.gather(
        dispatch("plugins.interop_bootstrap", {}, None),
        dispatch("plugins.tools_list", {}, None),
        dispatch("themes.discover", {}, None),
        dispatch("usage.dashboard", {}, None),
        dispatch("scaffolds.providers", {}, None),
        dispatch("projects.list_projects", {}, None),
        dispatch("health.ping", {}, None),
    )

results = asyncio.run(burst())
lazy_plugins.reconcile_once()
failed = [p.plugin_id for p in lazy_plugins.registry.plugins if not p.ok]
print(json.dumps({
    "schemas_eager": schemas_eager,
    "count": len(results),
    "failed_plugins": failed,
    "has_action_board": any(
        p.plugin_id == "lens.action-board" and p.ok
        for p in lazy_plugins.registry.plugins
    ),
}))
"""
    env = dict(os.environ)
    env["XDG_STATE_HOME"] = str(tmp_path / "state")
    env["XDG_CONFIG_HOME"] = str(tmp_path / "config")
    env["XDG_DATA_HOME"] = str(tmp_path / "data")
    proc = subprocess.run(
        [sys.executable, "-c", cold_script],
        capture_output=True,
        text=True,
        env=env,
        timeout=60,
        check=True,
    )
    payload = json.loads(proc.stdout.strip().splitlines()[-1])
    assert payload["schemas_eager"] is True, f"lens.schemas not eager: {payload}"
    assert payload["count"] == 7
    assert payload["failed_plugins"] == [], f"failed plugins: {payload}"
    assert payload["has_action_board"] is True, f"lens.action-board missing/failed: {payload}"

    # 2. 50-run concurrent first-calls stress test across multiple lazy domains
    #    (including re-entrant nested loading like plugins -> action_board).
    snapshot = dict(command_runtime._LAZY_DOMAIN_LOADERS)
    orig_cmds = dict(command_runtime._REGISTRY)
    domains = [f"t1846_d{i}" for i in range(6)]
    nested_parent = "t1846_plugins"
    all_domains = [*domains, nested_parent]
    for dom in all_domains:
        command_runtime.register_wire_domain(dom, owner="test.t1846.stress")

    try:
        for run_idx in range(50):
            active_threads: dict[int, int] = {}
            max_concurrent_threads = 0
            counter_lock = threading.Lock()
            with command_runtime._REGISTRY_LOCK:
                for dom in all_domains:
                    command_runtime._REGISTRY.pop(f"{dom}.check", None)
                command_runtime._NAME_INDEX_SIZE = -1
            command_runtime.clear_lazy_domains()

            def _make_loader(dom_name: str, idx: int, run_num: int) -> Any:
                def _load() -> None:
                    nonlocal max_concurrent_threads
                    tid = threading.get_ident()
                    with counter_lock:
                        active_threads[tid] = active_threads.get(tid, 0) + 1
                        if len(active_threads) > max_concurrent_threads:
                            max_concurrent_threads = len(active_threads)
                    try:
                        # Yield slightly to maximize overlap if serialization were broken.
                        time.sleep(0.0005)
                        # Re-entrant call mimicking plugins -> bundled namespaces.
                        if dom_name == nested_parent:
                            for child in domains:
                                command_runtime.ensure_domain_loaded(child)

                        @command_runtime.register_command
                        def _check(self: Any) -> dict[str, Any]:
                            return {"domain": dom_name, "run": run_num}

                        svc_cls = type(
                            f"_Svc_{run_num}_{idx}",
                            (command_runtime.CommandService,),
                            {"name": dom_name, "check": _check},
                        )
                        svc_cls()
                    finally:
                        with counter_lock:
                            active_threads[tid] -= 1
                            if active_threads[tid] <= 0:
                                active_threads.pop(tid, None)
                return _load

            for i, dom in enumerate(all_domains):
                command_runtime.register_lazy_domain(dom, _make_loader(dom, i, run_idx))

            async def _run_burst() -> list[Any]:
                return await asyncio.gather(
                    *(command_runtime.dispatch(f"{dom}.check", {}, None) for dom in all_domains)
                )

            results = asyncio.run(_run_burst())
            assert max_concurrent_threads == 1, (
                f"run {run_idx}: concurrent lazy loaders overlapped across {max_concurrent_threads} threads"
            )
            assert len(results) == len(all_domains)
            assert {r["domain"] for r in results} == set(all_domains)
    finally:
        with command_runtime._REGISTRY_LOCK:
            command_runtime._REGISTRY.clear()
            command_runtime._REGISTRY.update(orig_cmds)
            command_runtime._NAME_INDEX_SIZE = -1
        command_runtime._LAZY_DOMAIN_LOADERS.clear()
        command_runtime._LAZY_DOMAIN_LOADERS.update(snapshot)
        for dom in all_domains:
            command_runtime._EXTRA_DOMAINS.discard(dom)

