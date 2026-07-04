"""Wire-naming contract (C4) — registration-door conformance tests.

Spec: docs/contracts/wire-naming.md. The wire name space is owned by the
command registry: a wire name can only exist as ``<registered-domain>.<method>``.
I1: unregistered/malformed domains are hard errors at class definition.
I4: plugin namespaces must not collide with kernel domains.
"""

import pytest

import lens.runtime.command as cmd


def test_kernel_service_domains_are_registered():
    # Every real kernel service must already be in the closed set.
    for domain in (
        "agents", "bus", "context", "display_shape", "health", "logs",
        "profile", "projects", "scaffolds", "sessions", "themes", "usage",
        "workspace",
    ):
        assert domain in cmd.KERNEL_DOMAINS


def test_unregistered_domain_is_a_hard_error_at_class_definition():
    with pytest.raises(TypeError) as err:
        class RogueService(cmd.CommandService):
            name = "liv_rogue_domain"

            @cmd.register_command
            async def probe(self, app_handle):
                return {}

    msg = str(err.value)
    assert "liv_rogue_domain" in msg
    assert "register_wire_domain" in msg  # names the exact fix


def test_malformed_domain_is_a_hard_error():
    with pytest.raises(TypeError) as err:
        class BadNameService(cmd.CommandService):
            name = "Bad-Domain"

            @cmd.register_command
            async def probe(self, app_handle):
                return {}

    assert "Bad-Domain" in str(err.value)


def test_register_wire_domain_admits_a_new_domain(monkeypatch):
    monkeypatch.setattr(cmd, "_REGISTRY", {})
    monkeypatch.setattr(cmd, "_EXTRA_DOMAINS", set())
    cmd.register_wire_domain("livprobe", owner="test")

    class LivProbeService(cmd.CommandService):
        name = "livprobe"

        @cmd.register_command
        async def ping(self, app_handle):
            return {}

    LivProbeService()
    assert "livprobe.ping" in cmd._REGISTRY


def test_register_wire_domain_rejects_kernel_collision():
    # I4: a plugin/extra domain may not shadow a kernel service domain.
    with pytest.raises(ValueError) as err:
        cmd.register_wire_domain("sessions", owner="plugin lens.sessions")
    assert "sessions" in str(err.value)


def test_register_wire_domain_rejects_malformed_domain():
    with pytest.raises(ValueError):
        cmd.register_wire_domain("Not.A.Domain", owner="test")


def test_plugin_namespace_kernel_collision_is_a_gate_error():
    from lens.plugin.host import PluginGateError, assert_plugin_namespace

    with pytest.raises(PluginGateError) as err:
        assert_plugin_namespace("scaffolds", "lens.scaffolds")
    assert "scaffolds" in str(err.value)


def test_plugin_namespace_valid_passes():
    from lens.plugin.host import assert_plugin_namespace

    assert_plugin_namespace("nexus", "lens.nexus")
