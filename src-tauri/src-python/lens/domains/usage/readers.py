"""Quota observations from local native status lines and two vendor usage endpoints."""

from __future__ import annotations

import http.client
import json
import math
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlsplit

# The native status-line command executes this file directly using isolated Python.
if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from lens.appspace import resolve_lens_data_home


class UsageUnavailable(Exception):
    """Transient failure. Never attach vendor bodies, headers or exception messages."""

    def __init__(self, retry_after: int | None = None):
        super().__init__("Usage check unavailable")
        self.retry_after = retry_after


VENDOR_SOURCES = {
    "opencode-go": ("opencode-go", "https://opencode.ai/inference/go/v1/usage"),
    "glm": ("zai-coding-plan", "https://api.z.ai/api/monitor/usage/quota/limit"),
}
_MAX_BYTES = 1024 * 1024
_NATIVE = ("claude", "agy")
_PERIODS = {
    "five_hour": "5-hour limit",
    "seven_day": "7-day limit",
    "monthly": "Monthly",
    "monthly_tools": "Monthly tool calls",
}
_CLAUDE_WINDOWS = {
    "five_hour": "5-hour limit", "seven_day": "7-day limit",
    "seven_day_sonnet": "7-day Sonnet", "seven_day_opus": "7-day Opus",
    "seven_day_haiku": "7-day Haiku", "seven_day_fable": "7-day Fable",
    "seven_day_fable_5": "7-day Fable 5",
}
# Bucket IDs are vendor vocabulary. Never retain unknown opaque IDs or profile data.
_AGY_WORDS = frozenset("""
    gemini google claude anthropic gpt openai agy antigravity pro flash lite
    ultra premium standard basic high low medium deep think sonnet opus haiku
    weekly daily hourly monthly day hour week month 5h 7d 1d
    credits credit amount models model requests tokens limit quota agent ai
    g3 g4 2 3 4 5 6 7 8 9 10 20 25 30 100
""".split())
_PLAN_LABELS = {
    value.casefold(): value for value in (
        "Free", "Basic", "Plus", "Pro", "Ultra", "Lite", "Premium", "Max",
        "Team", "Teams", "Enterprise", "Standard", "Google AI Pro", "Google AI Ultra",
    )
}


def _number(value):
    if type(value) not in (int, float):
        return None
    # Extremely large untrusted JSON integers must not overflow float conversions.
    if abs(value) > 10**20 or not math.isfinite(value):
        return None
    return value


def _reset(value):
    numeric = _number(value)
    if numeric is not None:
        return int(numeric) if 0 < numeric <= 253402300799 else None
    if isinstance(value, str):
        try:
            date = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return _reset(date.timestamp()) if date.tzinfo else None
        except (ValueError, OSError, OverflowError):
            pass
    return None


def _used_left(value):
    used = _number(value)
    return None if used is None else max(0, min(100, 100 - used))


def _window(key, label, percent, reset=None, *, count=None, weekly=False):
    return {"key": key, "label": label, "percent_left": percent, "resets_at": reset,
            "remaining_amount": count, "weekly": weekly}


def _plan(value):
    return _PLAN_LABELS.get(value.casefold()) if isinstance(value, str) else None


def _row(state="not_seen", *, windows=None, observed_at=None, plan=None):
    return {"auth_state": state, "windows": windows or [], "observed_at": observed_at, "plan": plan}


def _native_dir():
    return resolve_lens_data_home() / "cache" / "usage-statusline"


def _capture_filename(provider, slot):
    if provider not in _NATIVE or type(slot) is not int or not 1 <= slot <= 2**31 - 1:
        raise ValueError("Unknown native quota profile")
    return f"{provider}.json" if slot == 1 else f"{provider}-{slot}.json"


def _agy_name(bucket):
    words = re.split(r"[-_. ]", bucket.lower()) if isinstance(bucket, str) else []
    if not 0 < len(words) <= 12 or any(w not in _AGY_WORDS for w in words):
        return None
    return "-".join(words), " ".join(words).capitalize(), bool({"weekly", "week", "7d"} & set(words))


def _native_projection(provider, payload, observed_at):
    windows = []
    if provider == "claude":
        source = payload.get("rate_limits")
        if isinstance(source, dict):
            for key, label in _CLAUDE_WINDOWS.items():
                item = source.get(key)
                if not isinstance(item, dict):
                    continue
                left = _used_left(item.get("used_percentage"))
                if left is not None:
                    windows.append(_window(key, label, left, _reset(item.get("resets_at")),
                                           weekly=key == "seven_day"))
    elif provider == "agy":
        source = payload.get("quota")
        if isinstance(source, dict):
            for i, (bucket, item) in enumerate(source.items()):
                if i >= 64:
                    break
                if not isinstance(item, dict) or item.get("disabled") is True:
                    continue
                fraction = _number(item.get("remaining_fraction"))
                amount = _number(item.get("remaining_amount"))
                amount = amount if amount is not None and amount >= 0 else None
                if fraction is None and amount is None:
                    continue
                left = None if fraction is None else round(100 * max(0, min(1, fraction)), 4)
                reset = _reset(item.get("reset_time"))
                seconds = _number(item.get("reset_in_seconds"))
                if reset is None and seconds is not None and seconds >= 0:
                    reset = _reset(observed_at + seconds)
                key, label, weekly = _agy_name(bucket) or (f"bucket_{i+1}", f"Quota bucket {i+1}", False)
                windows.append(_window(key, label, left, reset, count=amount, weekly=weekly))
    else:
        raise ValueError("Unknown native quota source")
    if not windows:
        return _row()
    return _row("ok", windows=windows, observed_at=observed_at, plan=_plan(payload.get("plan_tier")))


def capture_statusline(provider, payload, directory=None, observed_at=None, *, slot: int = 1):
    """Keep only sanitized quota fields. Partial startup emissions leave the last reading intact."""
    filename = _capture_filename(provider, slot)
    if not isinstance(payload, dict):
        return
    observed_at = int(time.time()) if observed_at is None else observed_at
    row = _native_projection(provider, payload, observed_at)
    if not row["windows"]:
        return
    directory = directory or _native_dir()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(dir=directory, prefix=f".{provider}-")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(row, stream, allow_nan=False)
        os.replace(temporary, directory / filename)
    finally:
        Path(temporary).unlink(missing_ok=True)


def capture_command(provider, *, slot: int = 1):
    """Native statusLine.command. Append ' -- <existing command>' to preserve its display."""
    _capture_filename(provider, slot)
    argv = [sys.executable, "-I", "-B", str(Path(__file__).resolve()), provider,
            str(slot), str(_native_dir().resolve())]
    return subprocess.list2cmdline(argv) if os.name == "nt" else shlex.join(argv)


def _read_native(path, provider):
    row = _local_json(path)
    if not isinstance(row, dict) or row.get("auth_state") != "ok" or not _reset(row.get("observed_at")):
        raise UsageUnavailable()
    if not isinstance(row.get("windows"), list):
        raise UsageUnavailable()
    windows = []
    for item in row["windows"][:64]:
        if not isinstance(item, dict) or not isinstance(item.get("key"), str):
            continue
        key = item["key"]
        if provider == "claude":
            if key not in _CLAUDE_WINDOWS:
                continue
            label, weekly = _CLAUDE_WINDOWS[key], key == "seven_day"
        else:
            name = _agy_name(key)
            if name:
                key, label, weekly = name
            elif match := re.fullmatch(r"bucket_([1-9]|[1-5][0-9]|6[0-4])", key):
                label, weekly = f"Quota bucket {match[1]}", False
            else:
                continue
        left = _number(item.get("percent_left"))
        count = _number(item.get("remaining_amount")) if provider == "agy" else None
        left = left if left is not None and 0 <= left <= 100 else None
        count = count if count is not None and count >= 0 else None
        if left is not None or count is not None:
            windows.append(_window(key, label, left, _reset(item.get("resets_at")), count=count, weekly=weekly))
    if not windows:
        raise UsageUnavailable()
    return _row("ok", windows=windows, observed_at=_reset(row["observed_at"]), plan=_plan(row.get("plan")))


def _local_json(path):
    with path.open("rb") as stream:
        raw = stream.read(_MAX_BYTES + 1)
    if len(raw) > _MAX_BYTES:
        raise UsageUnavailable()
    return json.loads(raw)


def _vendor_get(url, authorization):
    # Fixed HTTPS destination. No redirect handling, environment proxy, netrc or retries.
    target = urlsplit(url)
    connection = http.client.HTTPSConnection(target.hostname, timeout=8)
    try:
        connection.request("GET", target.path, headers={"Authorization": authorization, "Accept": "application/json"})
        response = connection.getresponse()
        body = response.read(_MAX_BYTES + 1) if response.status == 200 else b""
        if len(body) > _MAX_BYTES:
            raise UsageUnavailable()
        return response.status, {"Retry-After": response.getheader("Retry-After")}, body
    finally:
        connection.close()


def _backoff(value, now):
    if not isinstance(value, str):
        return None
    try:
        return max(0, int(value))
    except ValueError:
        try:
            return max(0, math.ceil(parsedate_to_datetime(value).timestamp() - now))
        except (ValueError, TypeError, OSError, OverflowError):
            return None


def _vendor_percent_left(value):
    used = _number(value)
    return 100 - used if used is not None and 0 <= used <= 100 else None


def _go_windows(payload):
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        raise UsageUnavailable()
    windows = []
    for field, key in (("rolling", "five_hour"), ("weekly", "seven_day"), ("monthly", "monthly")):
        item = usage.get(field)
        if isinstance(item, dict):
            left = _vendor_percent_left(item.get("percent"))
            if left is not None:
                windows.append(_window(key, _PERIODS[key], left, _reset(item.get("resetsAt")),
                                       weekly=key == "seven_day"))
    return windows


def _glm_windows(data):
    if not isinstance(data, dict) or not isinstance(data.get("limits"), list):
        raise UsageUnavailable()
    windows = []
    for item in data["limits"]:
        if not isinstance(item, dict):
            continue
        kind, unit, number = item.get("type"), item.get("unit"), item.get("number")
        if kind in ("TOKENS_LIMIT", "CREDIT_LIMIT") and unit == 3 and number == 5:
            key = "five_hour"
        elif kind in ("TOKENS_LIMIT", "CREDIT_LIMIT") and unit == 6:
            key = "seven_day"
        elif kind == "TIME_LIMIT" and unit == 5 and number == 1:
            key = "monthly_tools"
        else:
            continue
        left = _vendor_percent_left(item.get("percentage"))
        reset_ms = _number(item.get("nextResetTime"))
        if left is not None:
            reset = _reset(reset_ms / 1000) if reset_ms is not None else None
            windows.append(_window(key, _PERIODS[key], left, reset, weekly=key == "seven_day"))
    return windows


def read_subscription(provider, *, slot: int = 1, capture_dir=None, auth_path=None, now=None):
    """Called behind the store's shared poll limiter. No caller-supplied URL or credential."""
    filename = _capture_filename(provider, slot) if provider in _NATIVE else None
    try:
        try:
            if filename:
                path = (capture_dir or _native_dir()) / filename
                return _read_native(path, provider)
            source, url = VENDOR_SOURCES[provider]
            if auth_path is None:
                data_home = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
                auth_path = data_home / "opencode" / "auth.json"
            # The standalone native capture command never imports the vendor reader.
            from .provider_key import read_provider_key

            key = read_provider_key(auth_path, source, _MAX_BYTES)
        except FileNotFoundError:
            return _row()
        if key is None:
            return _row()
        status, headers, body = _vendor_get(url, f"Bearer {key}" if provider == "opencode-go" else key)
        now = int(time.time()) if now is None else now
        if status in (401, 403):
            return _row("expired" if status == 401 else "no_access", observed_at=now)
        if status != 200:
            raise UsageUnavailable(_backoff(headers.get("Retry-After"), now))
        payload = json.loads(body)
        if not isinstance(payload, dict):
            raise UsageUnavailable()
        if provider == "opencode-go":
            windows, plan = _go_windows(payload), None
        else:
            if payload.get("success") is False:
                raise UsageUnavailable()
            data = payload.get("data")
            windows, plan = _glm_windows(data), _plan(data.get("level"))
        if not windows:
            raise UsageUnavailable()
        return _row("ok", windows=windows, observed_at=now, plan=plan)
    except (OSError, ValueError, RecursionError, http.client.HTTPException):
        pass
    # Raise outside the exception handler so even chained error logs contain no input.
    raise UsageUnavailable()


def _capture_main(argv):
    if len(argv) < 3 or argv[0] not in _NATIVE or (len(argv) > 3 and (argv[3] != "--" or len(argv) < 5)):
        return 2
    provider, slot_text, root = argv[:3]
    if len(slot_text) > 10 or not slot_text.isdecimal() or not 1 <= int(slot_text) <= 2**31 - 1 or not Path(root).is_absolute():
        return 2
    source = sys.stdin.buffer
    raw = source.read(_MAX_BYTES + 1)
    try:
        if len(raw) <= _MAX_BYTES:
            capture_statusline(provider, json.loads(raw), Path(root), slot=int(slot_text))
    except (OSError, ValueError, RecursionError):
        # Native display must keep working even if the optional quota cache is unavailable.
        pass
    if len(argv) == 3:
        return 0
    with subprocess.Popen(argv[4:], stdin=subprocess.PIPE) as display:
        try:
            with display.stdin as output:
                output.write(raw)
                shutil.copyfileobj(source, output)
        except BrokenPipeError:
            pass
        return display.wait()


if __name__ == "__main__":
    raise SystemExit(_capture_main(sys.argv[1:]))
