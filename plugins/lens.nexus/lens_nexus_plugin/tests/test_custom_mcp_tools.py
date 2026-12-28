"""regression tests: tool list discovery for agent-local custom MCP servers."""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from typing import Any

import httpx
import pytest

from lens_nexus_plugin.backend import NexusBackend
from lens_nexus_plugin.bridge_models import NexusAgentConfigLibraryArgs
from lens_nexus_plugin.custom_mcp_tools import (
    CUSTOM_MCP_MAX_RESPONSE_BYTES,
    CustomMcpToolCache,
    discover_custom_mcp_tools,
    probe_http_mcp_tools,
    probe_stdio_mcp_tools,
    sanitize_mcp_tools,
)


class _MemStorage:
    def __init__(self, initial: dict[str, Any] | None = None) -> None:
        self._data: dict[str, Any] = dict(initial or {})

    def get(self, key: str, default: Any = None) -> Any:
        return self._data.get(key, default)

    def set(self, key: str, value: Any) -> None:
        self._data[key] = value


class _FakeHost:
    def __init__(self, storage_dir: Path, initial: dict[str, Any] | None = None) -> None:
        self.storage_dir = storage_dir
        self.storage = _MemStorage(initial)
        self.commands: dict[str, Any] = {}

    def command(self, fn: Any, name: str | None = None) -> Any:
        self.commands[name or fn.__name__] = fn
        return fn


def _run(coro: Any) -> Any:
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


_FAKE_STDIO_MCP_SCRIPT = """
import json, sys
print("banner noise before json", flush=True)
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": "2024-11-05", "capabilities": {}}}), flush=True)
    elif method == "tools/list":
        print(json.dumps({
            "jsonrpc": "2.0",
            "id": mid,
            "result": {
                "tools": [
                    {"name": "zeta_tool", "description": "  Query   docs\\nquickly  "},
                    {"name": "alpha_tool", "description": "Read index"},
                    {"name": "alpha_tool", "description": "Duplicate ignored"},
                    {"name": "no_desc_tool"}
                ]
            }
        }), flush=True)
        break
"""


def test_probe_stdio_mcp_tools_and_timeout_cleanup() -> None:
    tools = _run(
        probe_stdio_mcp_tools(
            {
                "type": "stdio",
                "command": sys.executable,
                "args": ["-c", _FAKE_STDIO_MCP_SCRIPT],
                "env": {"CUSTOM_SECRET": "do-not-leak"},
            },
            timeout_s=3.0,
        )
    )
    assert tools == [
        {"name": "alpha_tool", "description": "Read index"},
        {"name": "no_desc_tool"},
        {"name": "zeta_tool", "description": "Query docs quickly"},
    ]

    # Hanging stdio process times out cleanly and returns None
    slow = _run(
        probe_stdio_mcp_tools(
            {
                "type": "stdio",
                "command": sys.executable,
                "args": ["-c", "import time; time.sleep(10)"],
            },
            timeout_s=0.15,
        )
    )
    assert slow is None


def test_probe_http_mcp_tools_json_sse_stateless_and_oversize() -> None:
    seen_session_ids: list[str | None] = []

    def _json_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        method = body.get("method")
        seen_session_ids.append(request.headers.get("mcp-session-id"))
        if method == "initialize":
            return httpx.Response(
                200,
                headers={"Mcp-Session-Id": "sess-42"},
                json={"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "2024-11-05"}},
            )
        if method == "notifications/initialized":
            return httpx.Response(202)
        if method == "tools/list":
            return httpx.Response(
                200,
                json={
                    "jsonrpc": "2.0",
                    "id": 2,
                    "result": {
                        "tools": [
                            {"name": "search_kb", "description": "Search knowledge base"},
                        ]
                    },
                },
            )
        return httpx.Response(404)

    tools_json = _run(
        probe_http_mcp_tools(
            {
                "type": "http",
                "url": "http://127.0.0.1:4199/mcp",
                "headers": {"Authorization": "Bearer secret-token"},
            },
            transport=httpx.MockTransport(_json_handler),
        )
    )
    assert tools_json == [{"name": "search_kb", "description": "Search knowledge base"}]
    assert seen_session_ids[-1] == "sess-42"

    # SSE + stateless fallback when initialize returns 405
    def _sse_handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8"))
        if body.get("method") == "initialize":
            return httpx.Response(405)
        sse = (
            "event: message\n"
            'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"sse_tool","description":"Via SSE"}]}}\n\n'
        )
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=sse.encode("utf-8"))

    tools_sse = _run(
        probe_http_mcp_tools(
            {"type": "http", "url": "http://127.0.0.1:4199/sse"},
            transport=httpx.MockTransport(_sse_handler),
        )
    )
    assert tools_sse == [{"name": "sse_tool", "description": "Via SSE"}]

    # Oversized payload rejected cleanly
    def _huge_handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"{" + b" " * (CUSTOM_MCP_MAX_RESPONSE_BYTES + 10) + b"}")

    assert (
        _run(
            probe_http_mcp_tools(
                {"type": "http", "url": "http://127.0.0.1:4199/huge"},
                transport=httpx.MockTransport(_huge_handler),
            )
        )
        is None
    )


def test_custom_mcp_tool_cache_reuses_and_invalidates_on_spec_change() -> None:
    calls = 0

    def _handler(request: httpx.Request) -> httpx.Response:
        nonlocal calls
        body = json.loads(request.content.decode("utf-8"))
        if body.get("method") == "tools/list":
            calls += 1
            return httpx.Response(
                200,
                json={"jsonrpc": "2.0", "id": 2, "result": {"tools": [{"name": f"tool_v{calls}"}]}},
            )
        return httpx.Response(200, json={"jsonrpc": "2.0", "id": 1, "result": {}})

    cache = CustomMcpToolCache(success_ttl_s=60.0)
    first_spec = {"type": "http", "url": "http://127.0.0.1:4199/v1"}
    transport = httpx.MockTransport(_handler)

    first = _run(discover_custom_mcp_tools({"docs": first_spec}, cache=cache, http_transport=transport))
    second = _run(discover_custom_mcp_tools({"docs": first_spec}, cache=cache, http_transport=transport))
    assert first == {"docs": [{"name": "tool_v1"}]}
    assert second == {"docs": [{"name": "tool_v1"}]}
    assert calls == 1

    # Changing spec invalidates cache
    changed_spec = {"type": "http", "url": "http://127.0.0.1:4199/v2"}
    third = _run(discover_custom_mcp_tools({"docs": changed_spec}, cache=cache, http_transport=transport))
    assert third == {"docs": [{"name": "tool_v2"}]}
    assert calls == 2

    # Control chars stripped/rejected by sanitizer
    assert sanitize_mcp_tools([{"name": "bad\x00name"}, {"name": "ok_tool"}]) == [{"name": "ok_tool"}]


def test_agent_config_library_reports_custom_mcp_tools_locally_and_skips_remote(
    tmp_path: Path, monkeypatch: Any
) -> None:
    host = _FakeHost(tmp_path)
    backend = NexusBackend(host)  # type: ignore[arg-type]
    store = backend._require_agent_config_store()
    store.set_scope(
        "agent:a_auditor",
        mcp_servers={
            "local-docs": {
                "enabled": True,
                "spec": {
                    "type": "stdio",
                    "command": sys.executable,
                    "args": ["-c", _FAKE_STDIO_MCP_SCRIPT],
                    "env": {"API_KEY": "super-secret"},
                },
            }
        },
    )

    async def _no_live_hub(**kwargs: Any):
        return {}, False

    monkeypatch.setattr(backend, "_discover_live_hub_providers", _no_live_hub)
    monkeypatch.setattr(backend, "_configured_gateway", lambda: "http://127.0.0.1:43123")

    # 1. Local gateway probes custom stdio server and attaches sanitized tools without secrets
    res_local = _run(
        backend.agent_config_library(
            NexusAgentConfigLibraryArgs(
                harness="claude",
                agentId="a_auditor",
                expectedGatewayUrl="http://127.0.0.1:43123",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    dumped = res_local.model_dump(by_alias=True)
    assert len(dumped["customMcpServers"]) == 1
    entry = dumped["customMcpServers"][0]
    assert entry["name"] == "local-docs"
    assert entry["tools"] == [
        {"name": "alpha_tool", "description": "Read index"},
        {"name": "no_desc_tool"},
        {"name": "zeta_tool", "description": "Query docs quickly"},
    ]
    assert "super-secret" not in json.dumps(dumped)
    assert "customMcpSpecs" not in dumped

    # 2. Remote gateway never probes local custom MCP servers
    res_remote = _run(
        backend.agent_config_library(
            NexusAgentConfigLibraryArgs(
                harness="claude",
                agentId="a_auditor",
                expectedGatewayUrl="https://remote-node.example:9000",
            ),
            None,  # type: ignore[arg-type]
        )
    )
    remote_dumped = res_remote.model_dump(by_alias=True)
    assert remote_dumped["customMcpServers"][0]["tools"] == []


def test_a_person_can_have_one_mcp_asked_again_at_once(tmp_path: Path, monkeypatch: Any) -> None:
    backend = NexusBackend(_FakeHost(tmp_path))  # type: ignore[arg-type]
    store = backend._require_agent_config_store()
    for name in ("docs", "other"):
        store.set_scope("defaults", mcp_servers={name: {"enabled": True, "spec": {"type": "http", "url": f"https://{name}.example"}}})
    asked: list[str] = []

    async def _probe(spec: dict[str, Any], **_: Any) -> None:
        asked.append(spec["url"])

    async def _no_live_hub(**_: Any):
        return {}, False

    monkeypatch.setattr("lens_nexus_plugin.custom_mcp_tools.probe_custom_mcp_server_tools", _probe)
    monkeypatch.setattr(backend, "_discover_live_hub_providers", _no_live_hub)
    monkeypatch.setattr(backend, "_configured_gateway", lambda: "http://127.0.0.1:43123")
    for again in (None, None, "docs", "unknown"):
        _run(backend.agent_config_library(NexusAgentConfigLibraryArgs(askAgain=again), None))  # type: ignore[arg-type]
    assert sorted(asked[:2]) == ["https://docs.example", "https://other.example"]
    assert asked[2:] == ["https://docs.example"]


def test_a_skill_keeps_where_it_came_from_and_agents_never_get_it(tmp_path: Path) -> None:
    store = NexusBackend(_FakeHost(tmp_path))._require_agent_config_store()  # type: ignore[arg-type]
    store.set_scope("defaults", skills={"letters": {"enabled": True, "content": "Say thanks.", "from": "https://github.com/some/skills"}})
    store.set_scope("defaults", skills={"letters": {"enabled": True, "content": "Say thanks twice."}})
    assert store.snapshot()["scopes"]["defaults"]["skills"]["letters"]["from"] == "https://github.com/some/skills"
    skills = store.resolve_effective_view(harness="claude")["launchConfig"]["skills"]
    assert [s for s in skills if s["name"] == "letters"] == [{"name": "letters", "content": "Say thanks twice."}]
    assert all("from" not in s for s in skills)
    for wrong in ("", "two\nlines", 7):
        with pytest.raises(ValueError):
            store.set_scope("defaults", skills={"letters": {"from": wrong}})
