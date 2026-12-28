"""Tests for project cover and icon asset storage and SVG validation."""
from __future__ import annotations

import asyncio
import base64
from pathlib import Path

import pytest

from lens.domains.projects.crud import create_project_impl
from lens.domains.projects.project_assets import (
    MAX_COVER_BYTES,
    MAX_ICON_BYTES,
    clear_project_asset_impl,
    read_project_asset_impl,
    save_project_asset_impl,
)
from lens.schemas import (
    ClearProjectAssetArgs,
    CreateProjectArgs,
    ReadProjectAssetArgs,
    SaveProjectAssetArgs,
)

# Valid 1x1 PNG bytes
_PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)
_CLEAN_SVG = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 12h16" stroke="currentColor" fill="none"/></svg>'


class _FakeHandle:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []


def _run(coro):
    return asyncio.run(coro)


@pytest.fixture
def project_env(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    import lens.appspace as appspace
    import lens.domains.projects._helpers as helpers
    import lens.stores.scaffold_cache as cache

    db_path = tmp_path / "ui_cache.db"
    monkeypatch.setattr(cache, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(helpers, "UI_CACHE_DB_PATH", db_path)
    monkeypatch.setattr(appspace, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr(helpers, "LENS_DATA_HOME", tmp_path)
    monkeypatch.setattr("lens.domains.projects.project_assets.emit_change", lambda *a, **k: None)
    monkeypatch.setattr("lens.domains.projects.crud.emit_change", lambda *a, **k: None)

    handle = _FakeHandle()
    project = _run(create_project_impl(CreateProjectArgs(name="Workspace"), handle))
    return project, tmp_path, handle


def test_save_read_and_clear_cover_and_svg_icon_keeps_metadata_small(project_env):
    project, data_home, handle = project_env

    saved_cover = _run(
        save_project_asset_impl(
            SaveProjectAssetArgs(
                project_id=project.id,
                slot="cover",
                data_base64=base64.b64encode(_PNG_1X1).decode("ascii"),
                expected_metadata=project.metadata,
                expected_status_revision=project.status_revision,
            ),
            handle,
        )
    )
    assert saved_cover.asset.mime == "image/png"
    assert saved_cover.asset.data_url.startswith("data:image/png;base64,")
    ref = saved_cover.project.metadata["customCover"]
    assert set(ref.keys()) == {"file", "mime", "sha256"}
    assert "data:" not in str(ref)
    asset_path = data_home / "projects" / project.id / "assets" / ref["file"]
    assert asset_path.is_file()

    read_back = _run(read_project_asset_impl(ReadProjectAssetArgs(project_id=project.id, slot="cover"), handle))
    assert read_back is not None
    assert read_back.sha256 == saved_cover.asset.sha256
    assert read_back.data_url == saved_cover.asset.data_url

    saved_icon = _run(
        save_project_asset_impl(
            SaveProjectAssetArgs(
                project_id=project.id,
                slot="icon",
                data_base64=base64.b64encode(_CLEAN_SVG).decode("ascii"),
                expected_metadata=saved_cover.project.metadata,
                expected_status_revision=saved_cover.project.status_revision,
            ),
            handle,
        )
    )
    assert saved_icon.asset.mime == "image/svg+xml"
    assert saved_icon.project.metadata["customIcon"]["mime"] == "image/svg+xml"

    cleared = _run(
        clear_project_asset_impl(
            ClearProjectAssetArgs(
                project_id=project.id,
                slot="cover",
                expected_metadata=saved_icon.project.metadata,
                expected_status_revision=saved_icon.project.status_revision,
            ),
            handle,
        )
    )
    assert "customCover" not in cleared.metadata
    assert "customIcon" in cleared.metadata
    assert not asset_path.exists()
    assert _run(read_project_asset_impl(ReadProjectAssetArgs(project_id=project.id, slot="cover"), handle)) is None


@pytest.mark.parametrize(
    "bad_svg",
    [
        b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
        b'<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>x</div></foreignObject></svg>',
        b'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="https://example.com/a.svg#x"/></svg>',
        b'<svg xmlns="http://www.w3.org/2000/svg"><style>@import url("https://example.com/a.css");</style></svg>',
        b'<svg xmlns="http://www.w3.org/2000/svg"><rect style="fill:url(https://example.com/x.png)"/></svg>',
        b'<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg xmlns="http://www.w3.org/2000/svg">&xxe;</svg>',
        b'<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>',
    ],
)
def test_refuses_unsafe_svg_without_repairing_or_storing(project_env, bad_svg: bytes):
    project, data_home, handle = project_env
    with pytest.raises(RuntimeError):
        _run(
            save_project_asset_impl(
                SaveProjectAssetArgs(
                    project_id=project.id,
                    slot="icon",
                    data_base64=base64.b64encode(bad_svg).decode("ascii"),
                ),
                handle,
            )
        )
    assets_dir = data_home / "projects" / project.id / "assets"
    assert not assets_dir.exists() or list(assets_dir.iterdir()) == []


def test_enforces_size_limits_and_metadata_fencing(project_env):
    project, _, handle = project_env

    oversized_icon = b"\x89PNG\r\n\x1a\n" + b"0" * MAX_ICON_BYTES
    with pytest.raises(RuntimeError, match="256 KB"):
        _run(
            save_project_asset_impl(
                SaveProjectAssetArgs(
                    project_id=project.id,
                    slot="icon",
                    data_base64=base64.b64encode(oversized_icon).decode("ascii"),
                ),
                handle,
            )
        )

    oversized_cover = b"\x89PNG\r\n\x1a\n" + b"0" * MAX_COVER_BYTES
    with pytest.raises(RuntimeError, match="2 MB"):
        _run(
            save_project_asset_impl(
                SaveProjectAssetArgs(
                    project_id=project.id,
                    slot="cover",
                    data_base64=base64.b64encode(oversized_cover).decode("ascii"),
                ),
                handle,
            )
        )

    with pytest.raises(RuntimeError, match="settings changed"):
        _run(
            save_project_asset_impl(
                SaveProjectAssetArgs(
                    project_id=project.id,
                    slot="cover",
                    data_base64=base64.b64encode(_PNG_1X1).decode("ascii"),
                    expected_metadata={"stale": True},
                ),
                handle,
            )
        )


def test_read_refuses_symlinked_asset_file(project_env, tmp_path: Path):
    project, data_home, handle = project_env
    saved = _run(
        save_project_asset_impl(
            SaveProjectAssetArgs(
                project_id=project.id,
                slot="icon",
                data_base64=base64.b64encode(_PNG_1X1).decode("ascii"),
            ),
            handle,
        )
    )
    target = data_home / "projects" / project.id / "assets" / saved.asset.file
    outside = tmp_path / "outside.png"
    outside.write_bytes(_PNG_1X1)
    target.unlink()
    target.symlink_to(outside)

    assert _run(read_project_asset_impl(ReadProjectAssetArgs(project_id=project.id, slot="icon"), handle)) is None


def test_delayed_asset_cleanup_never_deletes_newer_cover(project_env, monkeypatch: pytest.MonkeyPatch):
    import threading
    from lens.domains.projects import project_assets

    project, data_home, handle = project_env
    cover_a = _PNG_1X1
    # Distinct valid 1x1 PNG (different pixel chunk -> different sha256 & filename)
    cover_b = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    )

    first = _run(
        save_project_asset_impl(
            SaveProjectAssetArgs(project_id=project.id, slot="cover", data_base64=base64.b64encode(cover_a).decode("ascii")),
            handle,
        )
    )
    first_file = first.project.metadata["customCover"]["file"]

    # Two concurrent cover saves serialize under the slot lock and re-read live DB metadata
    # before removing old files, so a delayed cleanup can never unlink the winning newer cover.
    entered_cleanup = threading.Event()
    release_cleanup = threading.Event()
    real_remove = project_assets._remove_old_slot_files
    calls = 0

    def _delayed_remove(assets_dir: Path, slot: str, keep_filename: str | None) -> None:
        nonlocal calls
        calls += 1
        if calls == 1:
            entered_cleanup.set()
            release_cleanup.wait(timeout=2.0)
        real_remove(assets_dir, slot, keep_filename)

    monkeypatch.setattr(project_assets, "_remove_old_slot_files", _delayed_remove)

    results: list[object] = []
    errors: list[BaseException] = []

    def _save_first_again() -> None:
        try:
            results.append(
                _run(
                    save_project_asset_impl(
                        SaveProjectAssetArgs(
                            project_id=project.id,
                            slot="cover",
                            data_base64=base64.b64encode(cover_a).decode("ascii"),
                        ),
                        handle,
                    )
                )
            )
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    def _save_second() -> None:
        try:
            entered_cleanup.wait(timeout=2.0)
            results.append(
                _run(
                    save_project_asset_impl(
                        SaveProjectAssetArgs(
                            project_id=project.id,
                            slot="cover",
                            data_base64=base64.b64encode(cover_b).decode("ascii"),
                        ),
                        handle,
                    )
                )
            )
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=_save_first_again)
    t2 = threading.Thread(target=_save_second)
    t1.start()
    t2.start()
    assert entered_cleanup.wait(timeout=2.0)
    release_cleanup.set()
    t1.join(timeout=5.0)
    t2.join(timeout=5.0)

    assert errors == []
    assert len(results) == 2

    # Even if an out-of-band cleanup runs later with live DB lookup, the active cover stays intact.
    assets_dir = data_home / "projects" / project.id / "assets"
    live_file = project_assets._live_slot_filename(project.id, "cover")
    assert live_file is not None
    assert live_file != first_file
    real_remove(assets_dir, "cover", live_file)
    assert (assets_dir / live_file).is_file()
    read_back = _run(read_project_asset_impl(ReadProjectAssetArgs(project_id=project.id, slot="cover"), handle))
    assert read_back is not None
    assert read_back.file == live_file

