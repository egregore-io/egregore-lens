from __future__ import annotations

from lens_nexus.models import Member, Runtime
from lens_nexus.models.runtime_snapshot import parse_runtime_snapshot
from lens_nexus_plugin.bridge_models import NexusMember, NexusRuntime


def test_bridge_models_parse_subagents_and_normalize_timestamps() -> None:
    runtime = NexusRuntime.model_validate(
        {
            "runtimeId": "r_analyst",
            "agentId": "a_analyst",
            "presence": "online",
            "harness": "claude",
            "subagents": [
                {
                    "id": "sub-1",
                    "who": "research",
                    "kind": "claude_subagent",
                    "task": "Audit bridge",
                    "started_at": "2026-11-29T10:00:00Z",
                    "model": "claude-sonnet-4-5",
                    "live": True,
                },
                {
                    "id": "sub-2",
                    "who": "worker",
                    "startedAt": 1732874400000,
                    "live": False,
                },
                {"id": "", "who": "missing-id", "startedAt": 1000, "live": True},
                {"id": "sub-bad-live", "who": "x", "startedAt": 1000, "live": "true"},
                {"id": "sub-bad-time", "who": "x", "startedAt": "not-a-date", "live": True},
                "not-a-dict",
            ],
        }
    )

    dumped = runtime.model_dump(by_alias=True)
    assert len(dumped["subagents"]) == 2
    assert dumped["subagents"][0] == {
        "id": "sub-1",
        "who": "research",
        "kind": "claude_subagent",
        "task": "Audit bridge",
        "startedAt": 1795946400000,
        "model": "claude-sonnet-4-5",
        "live": True,
    }
    assert dumped["subagents"][1] == {
        "id": "sub-2",
        "who": "worker",
        "startedAt": 1732874400000,
        "live": False,
    }

    member = NexusMember.model_validate(
        {
            "agentId": "a_analyst",
            "name": "Analyst",
            "sessionId": "s_analyst",
            "presence": "online",
            "subagents": [
                {
                    "id": "sub-m1",
                    "who": "reviewer",
                    "startedAt": 1732874400000,
                    "live": True,
                }
            ],
        }
    )
    assert member.model_dump(by_alias=True)["subagents"] == [
        {
            "id": "sub-m1",
            "who": "reviewer",
            "startedAt": 1732874400000,
            "live": True,
        }
    ]


def test_portable_models_and_runtime_snapshot_preserve_subagents_safely() -> None:
    portable_runtime = Runtime.model_validate(
        {
            "runtimeId": "r_1",
            "agentId": "a_1",
            "presence": "online",
            "harness": "codex",
            "subagents": [
                {
                    "id": "sub-exec",
                    "who": "codex-worker",
                    "kind": "codex_exec",
                    "started_at": 1732874400000,
                    "live": True,
                },
                {"id": "bad", "who": "bad", "startedAt": True, "live": True},
            ],
        }
    )
    assert len(portable_runtime.subagents or []) == 1
    assert portable_runtime.model_dump(by_alias=True)["subagents"][0]["startedAt"] == 1732874400000

    portable_member = Member.model_validate(
        {
            "agentId": "a_1",
            "name": "Clerk",
            "sessionId": "s_1",
            "presence": "online",
            "subagents": "malformed-not-a-list",
        }
    )
    assert portable_member.subagents is None

    frame = parse_runtime_snapshot(
        {
            "t": "runtime.snapshot",
            "subscriptionId": "sub_1",
            "agentId": "a_1",
            "sequence": 1,
            "runtimes": [
                {
                    "runtimeId": "r_1",
                    "agentId": "a_1",
                    "harness": "claude",
                    "presence": "online",
                    "active": True,
                    "startedAt": 1000,
                    "subagents": [
                        {
                            "id": "sub-ws",
                            "who": "subagent",
                            "started_at": 2000,
                            "live": True,
                        },
                        {"id": "bad", "live": True},
                    ],
                }
            ],
        }
    )
    assert frame["runtimes"][0]["subagents"] == [
        {
            "id": "sub-ws",
            "who": "subagent",
            "startedAt": 2000,
            "live": True,
        }
    ]
