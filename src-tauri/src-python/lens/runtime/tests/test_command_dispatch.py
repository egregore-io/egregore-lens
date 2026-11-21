"""resolve_wire + dispatch — the shared frontend-name → command surface.

Every python-side transport (electron bridge, mcp, tests) routes through these,
so the bare/old → namespaced name reconciliation lives here, once.

``construct_services()`` needs the real runtime host, whose import configures
the data and log roots, so it runs in an isolated child process (see
``_isolation``) and these tests assert on what the child reports.
"""

import pytest

from lens.runtime.tests._isolation import run_isolated


@pytest.fixture(scope="module")
def dispatch_child(tmp_path_factory):
    return run_isolated("dispatch", tmp_path_factory.mktemp("dispatch-child") / "run")


def _wire(child, name):
    return child.result["scenario"]["resolve_wire"][name]


def test_resolve_wire_namespaced_bare_and_renamed(dispatch_child):
    assert _wire(dispatch_child, "sessions.new_session") == {"ok": "sessions.new_session"}  # namespaced, direct
    assert _wire(dispatch_child, "new_session") == {"ok": "sessions.new_session"}           # unique bare method
    assert _wire(dispatch_child, "list_scaffolds") == {"ok": "scaffolds.list"}              # migration rename alias
    assert _wire(dispatch_child, "get_profile") == {"ok": "profile.get"}
    assert _wire(dispatch_child, "logs.search") == {"ok": "logs.search"}


def test_resolve_wire_unknown_raises(dispatch_child):
    assert _wire(dispatch_child, "definitely_not_a_command") == {"error": "KeyError"}


def test_dispatch_runs_a_command(dispatch_child):
    listed = dispatch_child.result["scenario"]["list_scaffolds"]
    assert listed == {"type": "ScaffoldListResult", "has_scaffolds": True}  # scaffolds.list


def test_dispatch_left_the_default_user_roots_untouched(dispatch_child):
    assert dispatch_child.home_changes == []
