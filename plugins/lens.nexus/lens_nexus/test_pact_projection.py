from pathlib import Path

import pytest

from lens_nexus import pact_stream_projection, pactbin2_projection
from lens_nexus.pact_projection import (
    PACT_PROJECTION_ENV,
    projection_adapter,
    projection_mode,
)


def _session(root: Path, magic: bytes) -> None:
    path = root / "cody" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    path.write_bytes(magic + b"fixture")


@pytest.mark.parametrize(
    ("magic", "expected"),
    [(b"PACTBIN1", "pactbin1"), (b"PACTBIN2", "pactbin2")],
)
def test_auto_selects_adapter_from_canonical_file_magic(
    tmp_path: Path, magic: bytes, expected: str
) -> None:
    _session(tmp_path, magic)

    assert projection_mode(tmp_path, "cody") == expected


def test_explicit_switch_selects_the_named_adapter_without_a_file(
    tmp_path: Path,
) -> None:
    assert projection_adapter(tmp_path, "cody", "pactbin1") is pact_stream_projection
    assert projection_adapter(tmp_path, "cody", "pactbin2") is pactbin2_projection


def test_explicit_switch_rejects_a_file_format_mismatch(tmp_path: Path) -> None:
    _session(tmp_path, b"PACTBIN1")

    with pytest.raises(RuntimeError, match="requested pactbin2"):
        projection_mode(tmp_path, "cody", "pactbin2")


def test_environment_switch_is_validated(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv(PACT_PROJECTION_ENV, "future-format")

    with pytest.raises(RuntimeError, match=PACT_PROJECTION_ENV):
        projection_mode(tmp_path, "cody")
