"""Read the current Codex CLI login's allowance and redeem a confirmed credit via stdio."""

from __future__ import annotations

import asyncio
import contextlib
import json
import math
import os
import re
import time
from uuid import UUID

# Keep the native login in the native process. A user-configured proxy base or
# exporter must not receive an authenticated request from a Lens quota read.
_COMMAND = (
    "codex", "app-server", "--listen", "stdio://",
    "-c", 'chatgpt_base_url="https://chatgpt.com/backend-api"',
    "-c", "analytics.enabled=false", "-c", "feedback.enabled=false",
    "-c", 'otel.exporter="none"', "-c", 'otel.metrics_exporter="none"',
    "-c", 'otel.trace_exporter="none"',
)
_PLANS = frozenset({
    "free", "go", "plus", "pro", "prolite", "promax", "team", "self_serve_business_prolite",
    "self_serve_business_usage_based", "business", "ent26", "enterprise_cbp_automation",
    "enterprise_cbp_usage_based", "enterprise", "edu", "edu_plus", "edu_pro", "sci", "sci_plus",
})
_UNAVAILABLE = "Codex app-server is unavailable."


class _AuthError(RuntimeError):
    """A safe authentication state. Never retain a server's raw error text."""


def _check_rpc_error(error: object) -> None:
    message = error.get("message") if isinstance(error, dict) else ""
    message = message.casefold() if isinstance(message, str) else ""
    if re.search(r"\b401\b|\bunauthorized\b", message):
        raise _AuthError("expired")
    if re.search(r"\b403\b|\bforbidden\b|chatgpt authentication required", message):
        raise _AuthError("no_access")
    if "codex account authentication required" in message or "no authenticated account" in message:
        raise _AuthError("not_seen")
    raise RuntimeError(_UNAVAILABLE)


async def _exchange(method: str, params: dict) -> dict:
    # Pass just the user's native CLI location and credential-store environment.
    # In particular do not forward OAuth endpoint overrides or tracing/proxy env.
    forwarded = (
        "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "APPDATA", "LOCALAPPDATA",
        "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME",
        "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
    )
    env = {key: os.environ[key] for key in forwarded if key in os.environ}
    env["RUST_LOG"] = "off"
    proc = await asyncio.create_subprocess_exec(
        *_COMMAND, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL, env=env, limit=256 * 1024,
    )

    async def send(message: dict) -> None:
        proc.stdin.write(json.dumps(message).encode() + b"\n")
        await proc.stdin.drain()

    async def response(request_id: int) -> dict:
        while line := await proc.stdout.readline():
            message = json.loads(line)
            if not isinstance(message, dict) or message.get("id") != request_id or "method" in message:
                continue
            if "error" in message:
                _check_rpc_error(message["error"])
            if isinstance(message.get("result"), dict):
                return message["result"]
            break
        raise RuntimeError(_UNAVAILABLE)

    try:
        await send({"id": 1, "method": "initialize", "params": {
            "clientInfo": {"name": "egregore-lens", "version": "1", "title": "Lens"},
            "capabilities": {"experimentalApi": True, "requestAttestation": False},
        }})
        await response(1)
        await send({"method": "initialized"})
        await send({"id": 2, "method": method, "params": params})
        return await response(2)
    finally:
        proc.stdin.close()
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.terminate()
        try:
            await asyncio.wait_for(proc.wait(), 1)
        except asyncio.TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
            await proc.wait()


def _rpc(method: str, params: dict) -> dict:
    async def run() -> dict:
        return await asyncio.wait_for(_exchange(method, params), 20)

    try:
        return asyncio.run(run())
    except FileNotFoundError:
        raise _AuthError("not_seen") from None
    except (OSError, TimeoutError, ValueError, RecursionError):
        # Parsing errors may include raw contents; never propagate diagnostics.
        raise RuntimeError(_UNAVAILABLE) from None


def _timestamp(value: object) -> int | None:
    return value if type(value) is int and 0 < value <= 253402300799 else None


def _window(name: str, raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    used = raw.get("usedPercent")
    if type(used) not in (int, float) or (type(used) is float and not math.isfinite(used)):
        return None
    minutes = raw.get("windowDurationMins")
    if minutes == 300:
        label = "5-hour limit"
    elif minutes == 10080:
        label = "Weekly limit"
    elif type(minutes) is int and 0 < minutes < 10**7:
        label = f"{minutes}-minute limit"
    else:
        label = f"{name.capitalize()} limit"
    return {
        "key": name, "label": label, "weekly": minutes == 10080,
        "percent_left": 100 - min(max(used, 0), 100), "remaining_amount": None,
        "resets_at": _timestamp(raw.get("resetsAt")),
    }


def _credits(raw: object) -> dict | None:
    if not isinstance(raw, dict):
        return None
    count = raw.get("availableCount")
    if type(count) is not int or count < 0:
        return None
    details = raw.get("credits")
    expiries = sorted(
        expiry for credit in (details if isinstance(details, list) else [])
        if isinstance(credit, dict) and credit.get("resetType") == "codexRateLimits"
        and credit.get("status") == "available" and (expiry := _timestamp(credit.get("expiresAt")))
    )
    result = {"available_count": count, "expires_at": expiries[:count]}
    applicable = raw.get("applicableAvailableCount")
    if type(applicable) is int and 0 <= applicable <= count:
        result["applicable_count"] = applicable
    return result


def read_codex() -> dict:
    """Perform one native read. The subscription store owns admission and freshness."""
    row = {"auth_state": "ok", "windows": [], "plan": None,
           "observed_at": int(time.time()), "reset_credits": None}
    try:
        result = _rpc("account/rateLimits/read", {})
    except _AuthError as exc:
        row["auth_state"] = str(exc)
        return row
    by_limit = result.get("rateLimitsByLimitId")
    limits = by_limit.get("codex") if isinstance(by_limit, dict) else None
    if not isinstance(limits, dict):
        limits = result.get("rateLimits")
    if not isinstance(limits, dict):
        raise RuntimeError(_UNAVAILABLE)
    plan = limits.get("planType")
    row["plan"] = plan if isinstance(plan, str) and plan in _PLANS else None
    row["windows"] = [
        window for name in ("primary", "secondary")
        if (window := _window(name, limits.get(name))) is not None
    ]
    row["reset_credits"] = _credits(result.get("rateLimitResetCredits"))
    return row


def consume_codex_reset(idempotency_key: str, *, confirmed: bool) -> str:
    """One explicit spend. The caller reuses the logical operation UUID on retry."""
    if confirmed is not True:
        raise ValueError("Confirm spending a Codex reset credit.")
    try:
        attempt = str(UUID(idempotency_key))
    except (AttributeError, ValueError, TypeError):
        raise ValueError("A reset request UUID is required.") from None
    result = _rpc("account/rateLimitResetCredit/consume", {"idempotencyKey": attempt})
    outcome = result.get("outcome")
    if outcome in ("reset", "alreadyRedeemed", "nothingToReset", "noCredit"):
        return outcome
    raise RuntimeError(_UNAVAILABLE)
