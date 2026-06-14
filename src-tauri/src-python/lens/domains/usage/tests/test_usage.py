"""Phase 2: usage domain — namespace registration test.

get_subscription_usage is DEFERRED (live provider coupling), so there is no
command round-trip to test here.  This test verifies that:
  1. Constructing UsageService does not raise.
  2. The ``usage`` namespace key is present in _REGISTRY (once a command is
     added it will appear as ``usage.<name>``).  Until then we check that the
     service itself is importable and instantiable.
"""
from lens.domains.usage.service import UsageService
from lens.runtime.command import _REGISTRY


def test_usage_service_instantiates() -> None:
    svc = UsageService()
    assert svc.name == "usage"


def test_usage_namespace_no_unknown_commands() -> None:
    UsageService()
    # No commands registered yet (all deferred); the namespace key set for
    # usage.* should be empty — confirm no unexpected stubs leaked in.
    usage_keys = {k for k in _REGISTRY if k.startswith("usage.")}
    assert usage_keys == set(), (
        f"Unexpected usage.* keys in registry: {usage_keys!r}. "
        "Remove any stub commands before landing get_subscription_usage."
    )
