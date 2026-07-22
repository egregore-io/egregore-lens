from __future__ import annotations


def test_lens_integration_has_its_own_backend_entrypoint() -> None:
    from lens_nexus_plugin.backend import NexusBackend, register

    assert NexusBackend.__module__ == "lens_nexus_plugin.backend"
    assert register.__module__ == "lens_nexus_plugin.backend"
