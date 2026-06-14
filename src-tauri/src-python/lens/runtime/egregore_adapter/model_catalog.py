"""Provider / model catalog — static config, not agent-instance state.

Thin over ``lens.provider_catalog``. The instance-coupled get/update settings live
on the ``LensAgent`` (``settings.Settings`` sub-object), per the composition split.
"""

from __future__ import annotations

from typing import Any

from lens.provider_catalog import build_catalog

__all__ = ["build_catalog", "provider_groups"]


def provider_groups() -> list[dict[str, Any]]:
    """The provider/model catalog as a list of provider groups."""
    return build_catalog()
