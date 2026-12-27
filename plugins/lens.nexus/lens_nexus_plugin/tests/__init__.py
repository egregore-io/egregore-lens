"""Integration-owned Nexus plugin tests."""


def require_history_sdk():
    import pytest

    from lens_nexus_plugin.gateway_recording import _history_sdk

    try:
        _history_sdk()
    except RuntimeError as error:
        if not isinstance(error.__cause__, ModuleNotFoundError) or error.__cause__.name != "egregore_nexus":
            raise
        pytest.skip("Gateway SDK is unavailable")
