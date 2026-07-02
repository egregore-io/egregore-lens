from __future__ import annotations

from lens.domains.scaffolds.registry import _instantiate_scaffolds


def test_shell_tool_management_config_reaches_shell_constructor():
    scaffolds = _instantiate_scaffolds(
        ["shell"],
        configs={"shell": {"tool_management": "managed"}},
        session_id="test-session",
    )

    assert len(scaffolds) == 1
    assert getattr(scaffolds[0], "_tool_management") == "managed"
