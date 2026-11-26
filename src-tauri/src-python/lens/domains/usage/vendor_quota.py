"""Read a single Lens-owned login's quota, or redeem one explicitly admitted Codex request."""

from __future__ import annotations

import http.client
import json
import logging
import re
import ssl
import time
from urllib.parse import urlsplit
from uuid import UUID

from lens.schemas.usage import QuotaReading

from . import codex, readers
from .credential_store import Credential
from .oauth import _AGY_UA
from .readers import UsageUnavailable

logger = logging.getLogger(__name__)

_CLAUDE = "https://api.anthropic.com/api/oauth/usage"
_AGY = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"
_AGY_PARTIAL_FALLBACKS = (
    "https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary",
    "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
)
_CODEX = "https://chatgpt.com/backend-api/wham/usage"
_BANK = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits"
_CONSUME = _BANK + "/consume"
_URLS = {"claude": _CLAUDE, "agy": _AGY, "codex": _CODEX,
         **{provider: url for provider, (_, url) in readers.VENDOR_SOURCES.items()}}

_READ_ENDPOINTS = frozenset(url for provider, url in _URLS.items() if provider != "agy") | {_BANK}
_WRITE_ENDPOINTS = frozenset((_AGY, *_AGY_PARTIAL_FALLBACKS, _CONSUME))

_CLAUDE_WINDOWS = {**readers._CLAUDE_WINDOWS, "seven_day_cowork": "7-day Cowork",
                   "seven_day_oauth_apps": "7-day OAuth apps"}
_GOOGLE_PERIODS = {
    "week": "Weekly", "weekly": "Weekly", "7d": "Weekly",
    "5h": "5-hour", "five_hour": "5-hour", "five-hour": "5-hour",
    "daily": "Daily", "day": "Daily", "monthly": "Monthly",
}


class RedemptionRefused(Exception):
    """Definite local rejection or a vendor refusal without retained identifiers."""
    def __init__(self):
        super().__init__("The reset request was refused.")


def _request(method, url, headers, body=None):
    # http.client does not follow redirects, consult HTTP proxy variables or retry.
    if not (method == "GET" and url in _READ_ENDPOINTS or method == "POST" and url in _WRITE_ENDPOINTS):
        raise UsageUnavailable()
    target = urlsplit(url)
    # Construct the context directly; ssl.create_default_context consults SSLKEYLOGFILE.
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    connection = http.client.HTTPSConnection(target.hostname, timeout=8, context=context)
    connection.set_debuglevel(0)
    try:
        connection.request(method, target.path, body=body, headers=headers)
        response = connection.getresponse()
        content = response.read(readers._MAX_BYTES + 1) if 200 <= response.status < 300 else b""
        if len(content) > readers._MAX_BYTES:
            raise UsageUnavailable()
        return response.status, response.getheader("Retry-After"), content
    finally:
        connection.close()


def _wire(method, url, headers, payload=None):
    try:
        body = json.dumps(payload, separators=(",", ":")).encode("ascii") if payload is not None else None
        status, backoff, raw = _request(method, url, headers, body)
        if not 200 <= status < 300:
            return status, readers._backoff(backoff, time.time()), None
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return 200, None, parsed
    except (ValueError, OSError, http.client.HTTPException, RecursionError):
        pass
    # Never expose the response body, transport diagnostics or chained errors.
    raise UsageUnavailable()


def _header_safe(value, limit):
    return isinstance(value, str) and 0 < len(value) <= limit and value.isascii() and all(32 < ord(ch) < 127 for ch in value)


def _headers(provider, credential):
    if credential.provider != provider or not _header_safe(credential.access_token, 65536):
        return None
    user_agent = _AGY_UA if provider == "agy" else "Egregore-Lens/1"
    headers = {"Accept": "application/json", "Content-Type": "application/json", "User-Agent": user_agent,
               "Authorization": credential.access_token if provider == "glm" else f"Bearer {credential.access_token}"}
    if provider == "claude":
        headers["anthropic-beta"] = "oauth-2025-04-20"
    elif provider == "codex":
        account_id = credential.account_id
        if not _header_safe(account_id, 256):
            return None
        headers["ChatGPT-Account-Id"] = account_id
    return headers


def _claude_windows(payload):
    windows = []
    for key, label in _CLAUDE_WINDOWS.items():
        if key in ("seven_day_fable", "seven_day_fable_5"):
            continue
        source = payload.get(key)
        if isinstance(source, dict):
            left = readers._vendor_percent_left(source.get("utilization"))
            if left is not None:
                windows.append(readers._window(key, label, left, readers._reset(source.get("resets_at")),
                                               weekly=key == "seven_day"))
    chosen = None
    limits = payload.get("limits")
    for limit in limits if isinstance(limits, list) else []:
        if not isinstance(limit, dict) or limit.get("kind") != "weekly_scoped":
            continue
        scope = limit.get("scope")
        model = scope.get("model") if isinstance(scope, dict) else None
        display = model.get("display_name") if isinstance(model, dict) else None
        if not isinstance(display, str) or display.strip().casefold() not in ("fable", "fable 5"):
            continue
        if readers._vendor_percent_left(limit.get("percent")) is None:
            continue
        if chosen is None or limit.get("is_active") is True:
            chosen = limit
        if limit.get("is_active") is True:
            break
    if chosen is None:
        legacy = payload.get("iguana_necktie")
        if isinstance(legacy, dict) and not any(legacy.get(k) is not None for k in ("limit_dollars", "used_dollars", "remaining_dollars")):
            chosen = {"percent": legacy.get("utilization"), "resets_at": legacy.get("resets_at")}
    if chosen is not None and (left := readers._vendor_percent_left(chosen.get("percent"))) is not None:
        windows.append(readers._window("seven_day_fable", "7-day Fable 5", left, readers._reset(chosen.get("resets_at"))))
    return windows


def _quota_fraction(value):
    if isinstance(value, str):
        text = value.strip()
        if not re.fullmatch(r"(?:[0-9]{1,3}(?:\.[0-9]{1,12})?|\.[0-9]{1,12})%?", text):
            return None
        value = float(text.rstrip("%")) / (100 if text.endswith("%") else 1)
    fraction = readers._number(value)
    return fraction if fraction is not None and 0 <= fraction <= 1 else None


def _google_buckets(payload, collected):
    groups = payload.get("groups")
    if not isinstance(groups, list):
        return
    for gi, group in enumerate(groups[:64]):
        if not isinstance(group, dict) or not isinstance(group.get("buckets"), list):
            continue
        name = group.get("displayName", group.get("display_name"))
        group_name = name.strip().casefold() if isinstance(name, str) else ""
        known = {"gemini models": "Gemini", "claude and gpt models": "Claude and GPT"}.get(group_name)
        safe_name = readers._agy_name(name)
        label = known or (safe_name[1] if safe_name else f"Quota group {gi + 1}")
        for bi, bucket in enumerate(group["buckets"][:64]):
            if len(collected) >= 64:
                return
            if not isinstance(bucket, dict) or bucket.get("disabled") is True:
                continue
            fraction = _quota_fraction(bucket.get("remainingFraction", bucket.get("remaining_fraction")))
            if fraction is None:
                continue
            window = bucket.get("window")
            period = _GOOGLE_PERIODS.get(window.strip().casefold()) if isinstance(window, str) else None
            bucket_id = bucket.get("bucketId", bucket.get("bucket_id"))
            # IDs are only for deduplicating this response. Never put them in a public reading.
            identity = (group_name or gi, bucket_id if isinstance(bucket_id, str) else (period, bi))
            if identity in collected:
                continue
            reset = readers._reset(bucket.get("resetTime", bucket.get("reset_time")))
            title = f"{label} {period}" if period else f"{label} bucket {bi + 1}"
            collected[identity] = readers._window(f"bucket_{len(collected) + 1}", title, round(fraction * 100, 4),
                                                   reset, weekly=period == "Weekly")


def _read_agy_quota(headers, project_id):
    """Single bounded attempt plan across pinned Cloud Code hosts (each visited at most once)."""
    collected = {}
    visited = set()
    last_status = None
    last_backoff = None
    for url in (_AGY, *_AGY_PARTIAL_FALLBACKS):
        if url in visited:
            continue
        visited.add(url)
        try:
            status, backoff, data = _wire("POST", url, headers, {"project": project_id})
        except UsageUnavailable as exc:
            if exc.retry_after is not None:
                raise
            if not collected:
                last_status = None
            continue
        if status == 429 or backoff is not None:
            if status in (401, 403):
                logger.warning("usage.vendor_quota[agy] auth_error status=%s retry_after=%s host=%s",
                               status, backoff, urlsplit(url).hostname)
                if not collected:
                    return status, backoff, None
            raise UsageUnavailable(backoff)
        if status in (401, 403):
            logger.warning("usage.vendor_quota[agy] auth_error status=%s host=%s", status, urlsplit(url).hostname)
            if not collected:
                return status, None, None
            break
        if status == 200:
            _google_buckets(data, collected)
            # The daily host sometimes returns only third-party models. Merge other pinned
            # Google summaries until a Gemini pool appears; never revisit a host.
            need_gemini = (
                any(group == "claude and gpt models" for group, _ in collected)
                and not any(isinstance(group, str) and group.startswith("gemini") for group, _ in collected)
            )
            if not need_gemini:
                break
            continue
        logger.warning("usage.vendor_quota[agy] status=%s host=%s", status, urlsplit(url).hostname)
        last_status, last_backoff = status, backoff
        if status == 404 or 500 <= status < 600:
            continue
        # Unlisted client/redirect statuses (e.g. 302, 400): do not try secondary hosts.
        if not collected:
            raise UsageUnavailable(backoff)
        break
    if collected:
        return 200, None, list(collected.values())
    if last_status is None:
        raise UsageUnavailable(last_backoff)
    return last_status, last_backoff, None


def _reset_bank(payload):
    if not isinstance(payload, dict):
        return None
    count = payload.get("available_count")
    applicable = payload.get("applicable_available_count")
    details = payload.get("credits")
    expiries = []
    available_details = 0
    if isinstance(details, list):
        for item in details:
            if not isinstance(item, dict) or item.get("reset_type") != "codex_rate_limits" or item.get("status") != "available":
                continue
            available_details += 1
            expiry = readers._reset(item.get("expires_at"))
            if expiry is not None:
                expiries.append(expiry)
    if type(count) is not int or not 0 <= count <= 2**31 - 1:
        if not available_details:
            return None
        count = available_details
    valid_applicable = type(applicable) is int and 0 <= applicable <= count
    return {"available_count": count, "applicable_count": applicable if valid_applicable else None,
            "expires_at": sorted(expiries)[:count]}


def _codex_limits(payload, now):
    group = payload.get("rate_limit")
    windows = []
    for name in ("primary", "secondary"):
        data = group.get(f"{name}_window") if isinstance(group, dict) else None
        if not isinstance(data, dict) or readers._vendor_percent_left(data.get("used_percent")) is None:
            continue
        seconds = data.get("limit_window_seconds")
        minutes = seconds // 60 if type(seconds) is int and seconds > 0 and seconds % 60 == 0 else None
        reset = readers._reset(data.get("reset_at"))
        delay = readers._number(data.get("reset_after_seconds"))
        if reset is None and delay is not None and delay >= 0:
            reset = readers._reset(now + delay)
        windows.append(codex._window(name, {"usedPercent": data["used_percent"], "windowDurationMins": minutes, "resetsAt": reset}))
    plan = payload.get("plan_type")
    return windows, plan if isinstance(plan, str) and plan in codex._PLANS else None


def read_quota(provider: str, credential: Credential | None) -> QuotaReading:
    """Return only public allowance fields. Admission and freshness belong to the monitor."""
    if provider not in _URLS:
        raise ValueError("Unknown quota provider.")
    if credential is None:
        return QuotaReading()
    headers = _headers(provider, credential)
    if headers is None or (provider == "agy" and not _header_safe(credential.project_id, 256)):
        return QuotaReading(auth_state="no_access")
    agy_windows = None
    if provider == "agy":
        status, backoff, agy_windows = _read_agy_quota(headers, credential.project_id)
        payload = None
    else:
        status, backoff, payload = _wire("GET", _URLS[provider], headers)
    now = int(time.time())
    if status in (401, 403):
        logger.warning("usage.vendor_quota[%s] auth_error status=%s", provider, status)
        return QuotaReading(auth_state="expired" if status == 401 else "no_access", observed_at=now, retry_after=backoff)
    if status != 200:
        logger.warning("usage.vendor_quota[%s] unavailable status=%s", provider, status)
        raise UsageUnavailable(backoff)
    credits = plan = None
    if provider == "claude":
        windows = _claude_windows(payload)
    elif provider == "agy":
        windows = agy_windows or []
    elif provider == "opencode-go":
        windows = readers._go_windows(payload)
    elif provider == "glm":
        if payload.get("success") is False:
            raise UsageUnavailable()
        data = payload.get("data")
        windows = readers._glm_windows(data)
        plan = readers._plan(data.get("level"))
    else:
        windows, plan = _codex_limits(payload, now)
        embedded = _reset_bank(payload.get("rate_limit_reset_credits"))
        status, backoff, bank = _wire("GET", _BANK, {**headers, "OpenAI-Beta": "codex-1", "Originator": "egregore_lens"})
        if status not in (200, 403, 404):
            if status == 401:
                return QuotaReading(auth_state="expired", observed_at=now)
            raise UsageUnavailable(backoff)
        credits = _reset_bank(bank) or embedded
        if credits is not None and embedded:
            applicable = embedded["applicable_count"]
            if applicable is not None and applicable <= credits["available_count"]:
                previous = credits["applicable_count"]
                credits["applicable_count"] = applicable if previous is None else min(previous, applicable)
    if not windows and credits is None:
        raise UsageUnavailable()
    return QuotaReading(auth_state="ok", observed_at=now, windows=windows, reset_credits=credits, plan=plan)


def consume_credit(credential: Credential | None, request_id: str) -> str:
    """Issue one account-bound POST. Only an explicit vendor receipt confirms a reset."""
    if credential is None or not isinstance(request_id, str) or not re.fullmatch(r"[0-9a-f-]{36}", request_id):
        raise RedemptionRefused()
    try:
        valid_id = str(UUID(request_id)) == request_id
    except ValueError:
        valid_id = False
    headers = _headers("codex", credential)
    if not valid_id or headers is None:
        raise RedemptionRefused()
    status, backoff, receipt = _wire("POST", _CONSUME, headers, {"redeem_request_id": request_id})
    if status in (400, 401, 403, 404, 422):
        raise RedemptionRefused()
    if status == 200 and receipt.get("code") in ("reset", "already_redeemed"):
        return receipt["code"]
    raise UsageUnavailable(backoff)
