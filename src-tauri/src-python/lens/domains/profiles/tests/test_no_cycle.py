"""Smoke-import test: all profiles domain modules import without error."""

from __future__ import annotations


def test_import_trace() -> None:
    import lens.domains.profiles.trace  # noqa: F401


def test_import_constants() -> None:
    import lens.domains.profiles.constants  # noqa: F401


def test_import_settings() -> None:
    import lens.domains.profiles.settings  # noqa: F401


def test_import_projection() -> None:
    import lens.domains.profiles.projection  # noqa: F401


def test_import_store() -> None:
    import lens.domains.profiles.store  # noqa: F401


def test_import_normalize() -> None:
    import lens.domains.profiles.normalize  # noqa: F401


def test_import_bootstrap() -> None:
    import lens.domains.profiles.bootstrap  # noqa: F401


def test_import_package() -> None:
    import lens.domains.profiles  # noqa: F401
    from lens.domains.profiles import ProfileStore, ProfileStorePaths, ProfileBootstrap  # noqa: F401
