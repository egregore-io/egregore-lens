"""Auxiliary-lane vocabulary — a neutral, dependency-free home.

Shared across the seam so the egregore_adapter can name the pager it constructs
WITHOUT importing ``lens.domains`` (R5), and the profile layer can validate
auxiliary refs against the same single source of truth. No imports here on
purpose: both the adapter and the domains depend on this; it depends on nothing.
"""

from __future__ import annotations

#: The auxiliary-profile ref key that mounts egregore's ``ContextPager``.
PAGER_AUXILIARY_KIND = "pager"
