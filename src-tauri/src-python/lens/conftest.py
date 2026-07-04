"""Shared pytest fixtures for the whole ``lens`` package.

The wire-command registry (``lens.runtime.command._REGISTRY``) and the
registered wire-domain set (``_EXTRA_DOMAINS``) are module-global: service
construction and plugin loading write into them for the lifetime of the
process. Without isolation, a test that loads the bundled plugins poisons
every later test that loads them again ("wire is already registered" — the
deviant-behavior row 12 ordering failure).

This autouse fixture makes every test hermetic: each test starts from the
registry state it imported and its writes are rolled back afterwards.
"""

import pytest

from lens.runtime import command as _command


@pytest.fixture(autouse=True)
def _isolate_wire_registry():
    saved_registry = dict(_command._REGISTRY)
    saved_domains = set(_command._EXTRA_DOMAINS)
    yield
    _command._REGISTRY.clear()
    _command._REGISTRY.update(saved_registry)
    _command._EXTRA_DOMAINS.clear()
    _command._EXTRA_DOMAINS.update(saved_domains)
