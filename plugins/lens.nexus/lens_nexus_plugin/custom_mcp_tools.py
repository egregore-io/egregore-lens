"""Bounded, read-only MCP `tools/list` discovery for agent-local custom MCP servers.

Probes configured `stdio` and `http` custom MCP servers locally (never on remote Gateways),
caches results by spec fingerprint with short TTLs, enforces strict timeouts/size/tool caps,
and never returns or logs credentials, env vars, or HTTP headers.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import time
from typing import Any

import httpx

MCP_PROTOCOL_VERSION = "2024-11-05"
CUSTOM_MCP_PROBE_TIMEOUT_S = 2.5
CUSTOM_MCP_MAX_PROBES = 12
CUSTOM_MCP_CONCURRENCY = 4
CUSTOM_MCP_MAX_RESPONSE_BYTES = 262_144
CUSTOM_MCP_MAX_TOOLS = 200
CUSTOM_MCP_MAX_TOOL_NAME_LEN = 160
CUSTOM_MCP_MAX_TOOL_DESC_LEN = 200
CUSTOM_MCP_CACHE_SUCCESS_TTL_S = 300.0
CUSTOM_MCP_CACHE_FAILURE_TTL_S = 30.0
CUSTOM_MCP_CACHE_MAX_ENTRIES = 64


def sanitize_mcp_tools(raw_tools: Any) -> list[dict[str, str]]:
    """Sanitize a JSON-RPC `tools/list` `result.tools` payload into bounded `{name, description?}` rows."""
    if not isinstance(raw_tools, list):
        return []
    deduped: dict[str, dict[str, str]] = {}
    for entry in raw_tools:
        if not isinstance(entry, dict):
            continue
        raw_name = entry.get("name")
        if not isinstance(raw_name, str):
            continue
        clean_name = raw_name.strip()
        if not clean_name or len(clean_name) > CUSTOM_MCP_MAX_TOOL_NAME_LEN:
            continue
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in clean_name):
            continue
        key = clean_name.lower()
        if key in deduped:
            continue
        raw_desc = entry.get("description")
        clean_desc: str | None = None
        if isinstance(raw_desc, str) and raw_desc.strip():
            collapsed = " ".join(raw_desc.split())
            if collapsed:
                clean_desc = collapsed[:CUSTOM_MCP_MAX_TOOL_DESC_LEN]
        item: dict[str, str] = {"name": clean_name}
        if clean_desc:
            item["description"] = clean_desc
        deduped[key] = item
        if len(deduped) >= CUSTOM_MCP_MAX_TOOLS:
            break
    return [deduped[k] for k in sorted(deduped)]


def spec_fingerprint(name: str, spec: dict[str, Any]) -> str:
    """Compute a secret-hiding SHA-256 fingerprint for one custom MCP server spec."""
    canonical = json.dumps({"name": name, "spec": spec}, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _parse_mcp_http_payload(resp: httpx.Response) -> dict[str, Any] | None:
    if len(resp.content) > CUSTOM_MCP_MAX_RESPONSE_BYTES:
        return None
    ctype = (resp.headers.get("content-type") or "").lower()
    if "text/event-stream" in ctype:
        text = resp.content.decode("utf-8", errors="replace")
        for line in text.splitlines():
            if not line.startswith("data:"):
                continue
            chunk = line[len("data:") :].strip()
            if not chunk:
                continue
            try:
                parsed = json.loads(chunk)
            except ValueError:
                continue
            if isinstance(parsed, dict) and ("result" in parsed or "error" in parsed):
                return parsed
        return None
    try:
        parsed = resp.json()
    except ValueError:
        return None
    return parsed if isinstance(parsed, dict) else None


async def probe_http_mcp_tools(
    spec: dict[str, Any],
    *,
    timeout_s: float = CUSTOM_MCP_PROBE_TIMEOUT_S,
    transport: httpx.AsyncBaseTransport | None = None,
) -> list[dict[str, str]] | None:
    """Best-effort read-only MCP `tools/list` probe for an HTTP custom MCP server."""
    raw_url = spec.get("url")
    if not isinstance(raw_url, str):
        return None
    url = raw_url.strip()
    if not (url.startswith("http://") or url.startswith("https://")):
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in url):
        return None

    headers: dict[str, str] = {
        "Accept": "application/json, text/event-stream",
        "Content-Type": "application/json",
    }
    raw_headers = spec.get("headers")
    if isinstance(raw_headers, dict):
        for k, v in raw_headers.items():
            if (
                isinstance(k, str)
                and isinstance(v, str)
                and k.strip()
                and not any(ord(ch) < 32 or ord(ch) == 127 for ch in k)
                and not any(ord(ch) < 32 or ord(ch) == 127 for ch in v)
            ):
                headers[k.strip()] = v

    init_body = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "lens-nexus", "version": "1.0"},
        },
    }
    list_body = {
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {},
    }

    from lens_nexus.outbound_guard import open_httpx_client

    try:
        async with open_httpx_client(
            url=url,
            timeout=timeout_s,
            follow_redirects=False,
            transport=transport,
        ) as client:
            session_headers = dict(headers)
            try:
                init_resp = await client.post(url, headers=session_headers, json=init_body)
                sid = init_resp.headers.get("mcp-session-id")
                if isinstance(sid, str) and sid.strip():
                    session_headers["Mcp-Session-Id"] = sid.strip()
                if init_resp.status_code == 200:
                    try:
                        await client.post(
                            url,
                            headers=session_headers,
                            json={
                                "jsonrpc": "2.0",
                                "method": "notifications/initialized",
                                "params": {},
                            },
                        )
                    except Exception:
                        pass
            except Exception:
                # Some stateless HTTP MCP endpoints accept `tools/list` without `initialize`.
                pass

            list_resp = await client.post(url, headers=session_headers, json=list_body)
            if list_resp.status_code != 200:
                return None
            payload = _parse_mcp_http_payload(list_resp)
            if not isinstance(payload, dict):
                return None
            result = payload.get("result")
            if not isinstance(result, dict) or not isinstance(result.get("tools"), list):
                return None
            return sanitize_mcp_tools(result["tools"])
    except Exception:
        return None


async def probe_stdio_mcp_tools(
    spec: dict[str, Any],
    *,
    timeout_s: float = CUSTOM_MCP_PROBE_TIMEOUT_S,
) -> list[dict[str, str]] | None:
    """Best-effort read-only MCP `tools/list` probe for a local stdio custom MCP server.

    Spawns with `create_subprocess_exec` (never a shell), bounds total time & stdout bytes,
    and unconditionally terminates/reaps the child process in `finally`.
    """
    raw_cmd = spec.get("command")
    if not isinstance(raw_cmd, str) or not raw_cmd.strip():
        return None
    command = raw_cmd.strip()
    raw_args = spec.get("args")
    args: list[str] = []
    if isinstance(raw_args, list):
        for item in raw_args:
            if not isinstance(item, str):
                return None
            args.append(item)

    env = os.environ.copy()
    raw_env = spec.get("env")
    if isinstance(raw_env, dict):
        for k, v in raw_env.items():
            if isinstance(k, str) and isinstance(v, str) and k:
                env[k] = v

    proc: asyncio.subprocess.Process | None = None
    try:
        proc = await asyncio.create_subprocess_exec(
            command,
            *args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            env=env,
            limit=CUSTOM_MCP_MAX_RESPONSE_BYTES,
        )
        assert proc.stdin is not None and proc.stdout is not None
        frames = [
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": MCP_PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "lens-nexus", "version": "1.0"},
                },
            },
            {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
            {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
        ]
        wire = "".join(json.dumps(frame, separators=(",", ":")) + "\n" for frame in frames)
        proc.stdin.write(wire.encode("utf-8"))
        await asyncio.wait_for(proc.stdin.drain(), timeout=min(1.0, timeout_s))

        deadline = time.monotonic() + timeout_s
        bytes_read = 0
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or bytes_read >= CUSTOM_MCP_MAX_RESPONSE_BYTES:
                return None
            try:
                raw_line = await asyncio.wait_for(proc.stdout.readline(), timeout=remaining)
            except asyncio.TimeoutError:
                return None
            if not raw_line:
                return None
            bytes_read += len(raw_line)
            if bytes_read > CUSTOM_MCP_MAX_RESPONSE_BYTES:
                return None
            line = raw_line.decode("utf-8", errors="replace").strip()
            if not line or not line.startswith("{"):
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if not isinstance(msg, dict) or msg.get("id") != 2:
                continue
            if "error" in msg:
                return None
            result = msg.get("result")
            if not isinstance(result, dict) or not isinstance(result.get("tools"), list):
                return None
            return sanitize_mcp_tools(result["tools"])
    except Exception:
        return None
    finally:
        if proc is not None:
            try:
                if proc.stdin is not None and not proc.stdin.is_closing():
                    proc.stdin.close()
            except Exception:
                pass
            if proc.returncode is None:
                try:
                    proc.terminate()
                except ProcessLookupError:
                    pass
                try:
                    await asyncio.wait_for(proc.wait(), timeout=0.5)
                except asyncio.TimeoutError:
                    try:
                        proc.kill()
                    except ProcessLookupError:
                        pass
                    try:
                        await asyncio.wait_for(proc.wait(), timeout=0.5)
                    except Exception:
                        pass


async def probe_custom_mcp_server_tools(
    spec: dict[str, Any],
    *,
    timeout_s: float = CUSTOM_MCP_PROBE_TIMEOUT_S,
    http_transport: httpx.AsyncBaseTransport | None = None,
) -> list[dict[str, str]] | None:
    """Dispatch read-only tool probing for one validated custom MCP spec."""
    if not isinstance(spec, dict):
        return None
    spec_type = spec.get("type")
    if spec_type == "http" or (spec_type is None and isinstance(spec.get("url"), str)):
        return await probe_http_mcp_tools(spec, timeout_s=timeout_s, transport=http_transport)
    if spec_type == "stdio" or (spec_type is None and isinstance(spec.get("command"), str)):
        return await probe_stdio_mcp_tools(spec, timeout_s=timeout_s)
    return None


class CustomMcpToolCache:
    """Bounded in-memory TTL cache for custom MCP `tools/list` results keyed by spec SHA-256."""

    def __init__(
        self,
        *,
        success_ttl_s: float = CUSTOM_MCP_CACHE_SUCCESS_TTL_S,
        failure_ttl_s: float = CUSTOM_MCP_CACHE_FAILURE_TTL_S,
        max_entries: int = CUSTOM_MCP_CACHE_MAX_ENTRIES,
    ) -> None:
        self._success_ttl_s = success_ttl_s
        self._failure_ttl_s = failure_ttl_s
        self._max_entries = max_entries
        self._entries: dict[str, tuple[float, list[dict[str, str]]]] = {}

    def get(self, key: str, *, now: float | None = None) -> list[dict[str, str]] | None:
        ts = time.monotonic() if now is None else now
        hit = self._entries.get(key)
        if hit is None:
            return None
        expires_at, tools = hit
        if ts >= expires_at:
            self._entries.pop(key, None)
            return None
        return [dict(item) for item in tools]

    def forget(self, key: str) -> None:
        self._entries.pop(key, None)

    def set(
        self,
        key: str,
        tools: list[dict[str, str]],
        *,
        succeeded: bool,
        now: float | None = None,
    ) -> None:
        ts = time.monotonic() if now is None else now
        ttl = self._success_ttl_s if succeeded else self._failure_ttl_s
        if len(self._entries) >= self._max_entries and key not in self._entries:
            oldest_key = min(self._entries, key=lambda k: self._entries[k][0])
            self._entries.pop(oldest_key, None)
        self._entries[key] = (ts + ttl, [dict(item) for item in tools])


async def discover_custom_mcp_tools(
    specs: dict[str, dict[str, Any]],
    *,
    cache: CustomMcpToolCache | None = None,
    timeout_s: float = CUSTOM_MCP_PROBE_TIMEOUT_S,
    max_probes: int = CUSTOM_MCP_MAX_PROBES,
    http_transport: httpx.AsyncBaseTransport | None = None,
) -> dict[str, list[dict[str, str]]]:
    """Probe up to `max_probes` custom MCP servers concurrently with TTL caching."""
    if not specs:
        return {}
    results: dict[str, list[dict[str, str]]] = {}
    to_probe: list[tuple[str, dict[str, Any], str]] = []

    for name in sorted(specs):
        spec = specs[name]
        if not isinstance(spec, dict):
            continue
        fp = spec_fingerprint(name, spec)
        if cache is not None:
            cached = cache.get(fp)
            if cached is not None:
                results[name] = cached
                continue
        if len(to_probe) < max_probes:
            to_probe.append((name, spec, fp))
        else:
            results[name] = []

    if not to_probe:
        return results

    sem = asyncio.Semaphore(CUSTOM_MCP_CONCURRENCY)

    async def _run_one(name: str, spec: dict[str, Any], fp: str) -> None:
        async with sem:
            probed = await probe_custom_mcp_server_tools(
                spec,
                timeout_s=timeout_s,
                http_transport=http_transport,
            )
            succeeded = probed is not None
            tools = probed if probed is not None else []
            if cache is not None:
                cache.set(fp, tools, succeeded=succeeded)
            results[name] = tools

    await asyncio.gather(*(_run_one(name, spec, fp) for name, spec, fp in to_probe))
    return results
