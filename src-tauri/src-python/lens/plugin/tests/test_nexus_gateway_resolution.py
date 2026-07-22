"""Gateway resolution — the lens half of the single-gateway ruling
(Owner's stable-build directive, harbor's 3-way ruling, 2026-07-05).

The 4104 corpse incident: a per-profile sidecar daemon wrote its own port
into plugin storage/discovery, went half-alive (500 on /capabilities), and
the backend followed it forever while a healthy :5177 daemon sat in the
discovery file. The fix: resolution prefers a HEALTH-VALIDATED discovered
gateway over stored state, and never adopts a gateway that fails health.

Order: env (explicit operator override, unprobed) → discovery (pid-alive +
health) → plugin storage (health) → legacy config (health). Nothing healthy
= fail loud listing what was tried.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest

REPO_PLUGINS = Path(__file__).resolve().parents[5] / "plugins"
root = str(REPO_PLUGINS / "lens.nexus")
if root not in sys.path:
    sys.path.insert(0, root)

from lens_nexus_plugin.backend import (  # noqa: E402
    PluginCommandError,
    resolve_gateway_url,
)


def probe_map(healthy: set[str]):
    async def probe(url: str) -> bool:
        return url in healthy

    return probe


async def _resolve_async(**kwargs):
    defaults = {
        "env_url": None,
        "stored_url": None,
        "discovery": {},
        "legacy_url": None,
        "probe": probe_map(set()),
        "pid_alive": lambda pid: True,
    }
    defaults.update(kwargs)
    return await resolve_gateway_url(**defaults)


def resolve(**kwargs):
    return asyncio.new_event_loop().run_until_complete(_resolve_async(**kwargs))


def test_healthy_discovery_beats_stored_corpse():
    """THE incident shape: storage points at the 4104 corpse, discovery at
    the live :5177 — resolution must adopt discovery."""
    url, source = resolve(
        stored_url="http://localhost:4104",
        discovery={"url": "http://localhost:5177", "pid": 123},
        probe=probe_map({"http://localhost:5177"}),
    )
    assert url == "http://localhost:5177"
    assert source == "discovery"


def test_env_override_wins_unprobed():
    url, source = resolve(
        env_url="http://localhost:9999",
        discovery={"url": "http://localhost:5177", "pid": 123},
        probe=probe_map({"http://localhost:5177"}),
    )
    assert url == "http://localhost:9999"
    assert source == "env"


def test_stored_url_adopted_when_healthy_and_no_discovery():
    url, source = resolve(
        stored_url="http://localhost:4104",
        probe=probe_map({"http://localhost:4104"}),
    )
    assert url == "http://localhost:4104"
    assert source == "storage"


def test_dead_pid_discovery_is_skipped_without_probe():
    """harbor's liveness contract: a discovery entry with a dead pid is stale —
    skip it even if something else answers on the port."""
    probed: list[str] = []

    async def probe(url: str) -> bool:
        probed.append(url)
        return True

    url, source = resolve(
        discovery={"url": "http://localhost:5177", "pid": 999},
        stored_url="http://localhost:4104",
        probe=probe,
        pid_alive=lambda pid: False,
    )
    assert url == "http://localhost:4104"
    assert source == "storage"
    assert "http://localhost:5177" not in probed


def test_discovery_without_pid_still_health_probed():
    url, source = resolve(
        discovery={"url": "http://localhost:5177"},
        probe=probe_map({"http://localhost:5177"}),
    )
    assert url == "http://localhost:5177"
    assert source == "discovery"


def test_legacy_config_is_last_resort():
    url, source = resolve(
        legacy_url="http://localhost:5177",
        probe=probe_map({"http://localhost:5177"}),
    )
    assert url == "http://localhost:5177"
    assert source == "legacy"


def test_nothing_healthy_fails_loud_listing_candidates():
    with pytest.raises(PluginCommandError) as err:
        resolve(
            stored_url="http://localhost:4104",
            discovery={"url": "http://localhost:5177", "pid": 123},
            legacy_url="http://localhost:3000",
        )
    message = str(err.value)
    # every candidate it tried is named, so the operator can act
    assert "http://localhost:5177" in message
    assert "http://localhost:4104" in message
    assert "http://localhost:3000" in message


def test_unconfigured_fails_loud_with_config_kind():
    with pytest.raises(PluginCommandError) as err:
        resolve()
    assert err.value.kind == "config"
