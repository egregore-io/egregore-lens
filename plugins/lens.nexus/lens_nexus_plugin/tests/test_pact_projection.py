from pathlib import Path

import pytest

from lens_nexus_plugin.pact import pactbin2_projection
from lens_nexus_plugin.pact.pact_projection import (
    PACT_PROJECTION_ENV,
    projection_adapter,
    projection_mode,
)


def _session(root: Path, magic: bytes) -> None:
    path = root / "cashier" / "pact" / "session.pact"
    path.parent.mkdir(parents=True)
    path.write_bytes(magic + b"fixture")


def test_auto_selects_pactbin2_for_a_canonical_pactbin2_file(
    tmp_path: Path,
) -> None:
    _session(tmp_path, b"PACTBIN2")

    assert projection_mode(tmp_path, "cashier") == "pactbin2"


def test_auto_selects_pactbin2_without_a_file(
    tmp_path: Path,
) -> None:
    assert projection_mode(tmp_path, "cashier") == "pactbin2"
    assert projection_adapter(tmp_path, "cashier") is pactbin2_projection


def test_auto_does_not_select_a_legacy_pactbin1_file(tmp_path: Path) -> None:
    _session(tmp_path, b"PACTBIN1")

    assert projection_mode(tmp_path, "cashier") == "pactbin2"
    assert projection_adapter(tmp_path, "cashier") is pactbin2_projection


def test_explicit_pactbin1_switch_is_rejected(tmp_path: Path) -> None:
    with pytest.raises(RuntimeError, match="PACTBIN1.*offline legacy"):
        projection_mode(tmp_path, "cashier", "pactbin1")


def test_environment_switch_is_validated(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv(PACT_PROJECTION_ENV, "future-format")

    with pytest.raises(RuntimeError, match="auto or pactbin2"):
        projection_mode(tmp_path, "cashier")
