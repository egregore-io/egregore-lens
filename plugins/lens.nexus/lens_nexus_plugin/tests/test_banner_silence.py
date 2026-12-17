"""T-1758: the Lens-wide banner silence record kept by the plugin backend."""

from __future__ import annotations

import asyncio
import json
from types import SimpleNamespace

from lens_nexus_plugin.banner_silence import BannerSilenceStore, merge, normalize
from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusBannerSilenceSetArgs, NexusEmptyArgs

SILENCE = {"mode": "until-change", "signature": "gateway recording retryable: x", "until": None, "silencedAt": 5}


def test_newer_write_wins_per_kind_and_tombstones_stick(tmp_path):
    store = BannerSilenceStore(tmp_path)
    store.write({"recording-paused": {"silence": SILENCE, "updatedAt": 10},
                 "live-queue": {"silence": SILENCE, "updatedAt": 10}})
    # An older silence from a client that was offline does not undo a newer unsilence.
    store.write({"recording-paused": {"silence": None, "updatedAt": 20}})
    merged = store.write({"recording-paused": {"silence": SILENCE, "updatedAt": 15},
                          "live-queue": {"silence": None, "updatedAt": 11}})
    assert merged["recording-paused"] == {"silence": None, "updatedAt": 20}
    assert merged["live-queue"] == {"silence": None, "updatedAt": 11}
    assert json.loads((tmp_path / "banner-silence.json").read_text())["recording-paused"]["updatedAt"] == 20


def test_malformed_entries_and_unknown_kinds_are_dropped():
    assert normalize({"other": {"silence": None, "updatedAt": 1}}) == {}
    assert normalize({"live-queue": {"silence": {"mode": "hour", "signature": "s"}, "updatedAt": 1}}) == {}
    assert normalize({"live-queue": {"silence": SILENCE, "updatedAt": "1"}}) == {}
    assert merge({}, normalize({"history-outage": {"silence": SILENCE, "updatedAt": 3}}))["history-outage"]["updatedAt"] == 3


def test_backend_commands_read_and_merge_through_storage_dir(tmp_path):
    backend = NexusBackend.__new__(NexusBackend)
    backend._host = SimpleNamespace(storage_dir=tmp_path)

    async def run():
        assert (await backend.banner_silence_get(NexusEmptyArgs(), None)).entries == {}
        result = await backend.banner_silence_set(
            NexusBannerSilenceSetArgs(entries={"recording-paused": {"silence": SILENCE, "updatedAt": 7}}), None)
        assert result.model_dump()["entries"]["recording-paused"]["silence"]["signature"] == SILENCE["signature"]
        again = await backend.banner_silence_get(NexusEmptyArgs(), None)
        assert again.entries["recording-paused"]["updatedAt"] == 7

    asyncio.run(run())


def test_a_symlinked_record_is_never_read(tmp_path):
    outside = tmp_path / "outside.json"
    outside.write_text(json.dumps({"recording-paused": {"silence": SILENCE, "updatedAt": 9}}))
    storage = tmp_path / "storage"
    storage.mkdir()
    (storage / "banner-silence.json").symlink_to(outside)
    store = BannerSilenceStore(storage)
    assert store.read() == {}
    # A write replaces the link with a real file; the link target is untouched.
    store.write({"live-queue": {"silence": None, "updatedAt": 1}})
    assert not (storage / "banner-silence.json").is_symlink()
    assert json.loads(outside.read_text())["recording-paused"]["updatedAt"] == 9
