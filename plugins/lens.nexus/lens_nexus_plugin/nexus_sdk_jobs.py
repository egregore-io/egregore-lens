"""Nexus SDK scheduled-job primitives: plain schedules, identities, permissions, and SDK delivery."""
from __future__ import annotations

from datetime import datetime, timedelta
import re
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

CREDENTIAL_RE = re.compile(
    r"(?i)-----BEGIN [^-]*PRIVATE KEY-----|\bBearer\s+[\w.+/-]{8,}|"
    r"\b(?:[\w-]*(?:token|password|secret|api[_-]?key|credential))\s*(?:=|:)\s*[\"']?(?!\$)[^\s'\"$]{4,}|"
    r"(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[\w-]{16,}|\bAKIA[A-Z0-9]{16}\b"
)

_WEEKDAY_TO_INDEX = {
    "mon": 0, "monday": 0, "mondays": 0, "1": 0,
    "tue": 1, "tues": 1, "tuesday": 1, "tuesdays": 1, "2": 1,
    "wed": 2, "wednesday": 2, "wednesdays": 2, "3": 2,
    "thu": 3, "thur": 3, "thurs": 3, "thursday": 3, "thursdays": 3, "4": 3,
    "fri": 4, "friday": 4, "fridays": 4, "5": 4,
    "sat": 5, "saturday": 5, "saturdays": 5, "6": 5,
    "sun": 6, "sunday": 6, "sundays": 6, "0": 6, "7": 6,
}
_INDEX_TO_WEEKDAY_PLURAL = (
    "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays", "Sundays",
)
_INDEX_TO_WEEKDAY_SHORT = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
VALID_WEEKDAY_CODES = ("mon", "tue", "wed", "thu", "fri", "sat", "sun")
_CODE_TO_INDEX = {code: idx for idx, code in enumerate(VALID_WEEKDAY_CODES)}


def is_durable_agent_id(value: str | None) -> bool:
    return bool(isinstance(value, str) and _DURABLE_AGENT_ID_RE.fullmatch(value.strip()))


def normalize_time_zone(value: str | None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("Unknown time zone")
    cleaned = value.strip()
    if not cleaned:
        return None
    try:
        ZoneInfo(cleaned)
    except (ZoneInfoNotFoundError, KeyError, ValueError):
        raise ValueError("Unknown time zone") from None
    return cleaned


def normalize_weekdays(value: Any) -> list[str] | None:
    if value is None:
        return None
    if not isinstance(value, list):
        raise ValueError("Unknown weekday")
    if len(value) == 0:
        raise ValueError("Choose at least one day")
    indices: set[int] = set()
    for item in value:
        if not isinstance(item, str):
            raise ValueError("Unknown weekday")
        code = item.strip().lower()
        if code not in _CODE_TO_INDEX:
            raise ValueError("Unknown weekday")
        indices.add(_CODE_TO_INDEX[code])
    return [VALID_WEEKDAY_CODES[i] for i in sorted(indices)]


def _extract_clock_time(schedule: str | None) -> tuple[int, int]:
    spec = parse_schedule_spec(schedule) if schedule else None
    if spec:
        if "hour" in spec and "minute" in spec:
            return int(spec["hour"]), int(spec["minute"])
        if spec.get("kind") == "daily" and spec.get("times"):
            h, m = spec["times"][0]
            return int(h), int(m)
    return 9, 0


def apply_weekdays_to_schedule(schedule: str | None, weekdays: list[str] | None) -> str | None:
    """Build canonical schedule text when explicit `weekdays` are provided (T-1528)."""
    if weekdays is None:
        return schedule
    normalized = normalize_weekdays(weekdays)
    assert normalized is not None
    h, m = _extract_clock_time(schedule)
    hhmm = f"{h:02d}:{m:02d}"
    indices = [_CODE_TO_INDEX[code] for code in normalized]
    if len(indices) == 7:
        return f"Daily at {hhmm}"
    if indices == [0, 1, 2, 3, 4]:
        return f"Weekdays at {hhmm}"
    days = ", ".join(_INDEX_TO_WEEKDAY_SHORT[i] for i in indices)
    return f"{days} at {hhmm}"


def format_systemd_on_calendar(schedule: str, time_zone: str | None = None) -> str:
    """Render a systemd `OnCalendar=` expression honoring multi-weekdays and optional `time_zone`."""
    spec = parse_schedule_spec(schedule)
    tz_suffix = f" {time_zone}" if time_zone else ""
    if spec is None:
        return schedule
    kind = spec["kind"]
    if kind == "weekly_days":
        days = ",".join(_INDEX_TO_WEEKDAY_SHORT[i] for i in spec["weekdays"])
        return f"{days} *-*-* {spec['hour']:02d}:{spec['minute']:02d}:00{tz_suffix}"
    if not tz_suffix:
        return schedule
    if kind == "weekdays":
        return f"Mon..Fri *-*-* {spec['hour']:02d}:{spec['minute']:02d}:00{tz_suffix}"
    if kind == "weekly":
        day = _INDEX_TO_WEEKDAY_SHORT[spec["weekday"]]
        return f"{day} *-*-* {spec['hour']:02d}:{spec['minute']:02d}:00{tz_suffix}"
    if kind == "daily" and len(spec["times"]) == 1:
        h, m = spec["times"][0]
        return f"*-*-* {h:02d}:{m:02d}:00{tz_suffix}"
    return f"{schedule}{tz_suffix}" if not schedule.endswith(tz_suffix) else schedule
_DURABLE_AGENT_ID_RE = re.compile(r"^(?:a_s_|a_|agt_)[A-Za-z0-9_-]{4,}$")
_OPERATOR_IDS = frozenset({"user", "operator", "earl", "local_user", "you"})
_SCHEDULE_HELP = (
    "Use a plain schedule such as Every 30 minutes, Every hour at :30, "
    "Every 6 hours, Daily at 3:00 AM, or Mondays at 9:00 AM."
)


def _format_12h(hour: int, minute: int) -> str:
    suffix = "AM" if hour < 12 else "PM"
    h12 = hour % 12 or 12
    return f"{h12}:{minute:02d} {suffix}"


def _parse_clock_time(text: str) -> tuple[int, int] | None:
    raw = text.strip()
    m12 = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?\s*(am|pm)", raw, re.I)
    if m12:
        h = int(m12.group(1))
        m = int(m12.group(2) or 0)
        if not (1 <= h <= 12 and 0 <= m <= 59):
            return None
        ampm = m12.group(3).lower()
        if ampm == "am":
            h = 0 if h == 12 else h
        else:
            h = 12 if h == 12 else h + 12
        return h, m
    m24 = re.fullmatch(r"(\d{1,2}):(\d{2})(?::(\d{2}))?", raw)
    if m24:
        h = int(m24.group(1))
        m = int(m24.group(2))
        s = int(m24.group(3) or 0)
        if not (0 <= h <= 23 and 0 <= m <= 59 and 0 <= s <= 59):
            return None
        return h, m
    return None


def _even_step(values: list[int], period: int) -> int | None:
    if len(values) < 2:
        return None
    ordered = sorted(set(values))
    if len(ordered) != len(values):
        return None
    step = ordered[1] - ordered[0]
    if step <= 0 or period % step != 0:
        return None
    if ordered[0] == 0 and ordered == list(range(0, period, step)):
        return step
    return None


def parse_schedule_spec(schedule: str | None) -> dict[str, Any] | None:
    """Parse plain-language, systemd OnCalendar, OnUnitActiveSec, or 5-field cron into a normalized spec."""
    if schedule is None:
        return None
    value = " ".join(schedule.strip().split())
    if not value:
        raise ValueError(_SCHEDULE_HELP)
    low = value.lower()

    # Unwrap systemd directive prefixes
    on_cal = re.fullmatch(r"oncalendar\s*=\s*(.+)", value, re.I)
    if on_cal:
        return parse_schedule_spec(on_cal.group(1))
    on_sec = re.fullmatch(r"on(?:unit)?activesec\s*=\s*(\d+)\s*([a-z]+)", value, re.I)
    if on_sec:
        amount = int(on_sec.group(1))
        unit = on_sec.group(2).lower()
        if unit in ("m", "min", "mins", "minute", "minutes") and 1 <= amount <= 60:
            if amount == 1:
                return {"kind": "every_minutes", "step": 1, "label": "Every minute"}
            if amount == 60:
                return {"kind": "hourly_at", "minute": 0, "label": "Every hour"}
            return {"kind": "every_minutes", "step": amount, "label": f"Every {amount} minutes"}
        if unit in ("h", "hr", "hrs", "hour", "hours") and 1 <= amount <= 24:
            if amount == 1:
                return {"kind": "hourly_at", "minute": 0, "label": "Every hour"}
            if amount == 24:
                return {"kind": "daily", "times": [(0, 0)], "label": "Every day"}
            return {"kind": "every_hours", "step": amount, "label": f"Every {amount} hours"}
        if unit in ("s", "sec", "secs", "second", "seconds") and 5 <= amount <= 3600:
            if amount % 60 == 0 and amount <= 3600:
                mins = amount // 60
                return parse_schedule_spec(f"Every {mins} minutes")
            return {"kind": "every_seconds", "step": amount, "label": f"Every {amount} seconds"}
        raise ValueError(_SCHEDULE_HELP)

    # Shorthands
    if low in ("always", "always on"):
        return None
    if low in ("minutely", "every minute", "every 1 minute", "every 1 min"):
        return {"kind": "every_minutes", "step": 1, "label": "Every minute"}
    if low in ("hourly", "@hourly", "every hour", "every 1 hour"):
        return {"kind": "hourly_at", "minute": 0, "label": "Every hour"}
    if low in ("daily", "@daily", "@midnight", "every day"):
        return {"kind": "daily", "times": [(0, 0)], "label": "Every day"}
    if low in ("weekly", "@weekly", "every week"):
        return {"kind": "weekly", "weekday": 0, "hour": 0, "minute": 0, "label": "Every week"}
    if low in ("monthly", "@monthly", "every month"):
        return {"kind": "monthly", "day": 1, "hour": 0, "minute": 0, "label": "Every month"}

    # Plain language: Every N seconds / minutes / hours
    m_every_sec = re.fullmatch(r"every\s+(\d+)\s+(?:s|sec|secs|second|seconds)", low)
    if m_every_sec:
        step = int(m_every_sec.group(1))
        if 5 <= step <= 3600:
            return {"kind": "every_seconds", "step": step, "label": f"Every {step} seconds"}
        raise ValueError(_SCHEDULE_HELP)

    m_every_min = re.fullmatch(r"every\s+(\d+)\s+(?:m|min|mins|minute|minutes)", low)
    if m_every_min:
        step = int(m_every_min.group(1))
        if 1 <= step <= 60:
            if step == 1:
                return {"kind": "every_minutes", "step": 1, "label": "Every minute"}
            if step == 60:
                return {"kind": "hourly_at", "minute": 0, "label": "Every hour"}
            return {"kind": "every_minutes", "step": step, "label": f"Every {step} minutes"}
        raise ValueError(_SCHEDULE_HELP)

    m_every_hr = re.fullmatch(r"every\s+(\d+)\s+(?:h|hr|hrs|hour|hours)", low)
    if m_every_hr:
        step = int(m_every_hr.group(1))
        if 1 <= step <= 24:
            if step == 1:
                return {"kind": "hourly_at", "minute": 0, "label": "Every hour"}
            if step == 24:
                return {"kind": "daily", "times": [(0, 0)], "label": "Every day"}
            return {"kind": "every_hours", "step": step, "label": f"Every {step} hours"}
        raise ValueError(_SCHEDULE_HELP)

    # Plain language: Every minute at :SS / SSs past each minute
    m_min_sec = re.fullmatch(r"(?:every\s+minute\s+at\s+:?(\d{1,2})|(\d{1,2})\s*(?:s|sec|secs|seconds?)\s+past\s+each\s+minute)", low)
    if m_min_sec:
        sec = int(m_min_sec.group(1) or m_min_sec.group(2))
        if 0 <= sec <= 59:
            label = "Every minute" if sec == 0 else f"Every minute at :{sec:02d}"
            return {"kind": "minutely_at", "second": sec, "label": label}
        raise ValueError(_SCHEDULE_HELP)

    # Plain language: Every hour at :MM / MM min past each hour
    m_hr_min = re.fullmatch(r"(?:every\s+hour\s+at\s+:?(\d{1,2})|(\d{1,2})\s*(?:m|min|mins|minutes?)\s+past\s+each\s+hour)", low)
    if m_hr_min:
        minute = int(m_hr_min.group(1) or m_hr_min.group(2))
        if 0 <= minute <= 59:
            label = "Every hour" if minute == 0 else f"Every hour at :{minute:02d}"
            return {"kind": "hourly_at", "minute": minute, "label": label}
        raise ValueError(_SCHEDULE_HELP)

    # Plain language: Weekdays at TIME
    m_weekdays = re.fullmatch(r"weekdays\s+at\s+(.+)", low)
    if m_weekdays:
        parsed = _parse_clock_time(m_weekdays.group(1))
        if parsed:
            h, m = parsed
            return {"kind": "weekdays", "hour": h, "minute": m, "label": f"Weekdays at {_format_12h(h, m)}"}
        raise ValueError(_SCHEDULE_HELP)

    # Plain language: Daily at TIME[, TIME...] / Every day at TIME
    m_daily = re.fullmatch(r"(?:daily|every\s+day)\s+at\s+(.+)", low)
    if m_daily:
        parts = [p.strip() for p in m_daily.group(1).split(",") if p.strip()]
        times = []
        for p in parts:
            parsed = _parse_clock_time(p)
            if not parsed:
                raise ValueError(_SCHEDULE_HELP)
            times.append(parsed)
        if not times:
            raise ValueError(_SCHEDULE_HELP)
        ordered = sorted(set(times))
        label = "Daily at " + ", ".join(_format_12h(h, m) for h, m in ordered)
        return {"kind": "daily", "times": ordered, "label": label}

    # Plain language or systemd weekly (single or comma-separated multi-day):
    # Mon(days) [at] TIME / Mon, Wed, Fri at 09:00 / Mon,Wed,Fri *-*-* HH:MM[:SS]
    m_weekly = re.fullmatch(
        r"([a-z]+(?:\s*,\s*[a-z]+)*)\s+(?:at\s+|\*-\*-\*\s+)?(.+)",
        low,
    )
    if m_weekly:
        day_tokens = [tok.strip() for tok in m_weekly.group(1).split(",") if tok.strip()]
        if day_tokens and all(tok in _WEEKDAY_TO_INDEX for tok in day_tokens):
            parsed = _parse_clock_time(m_weekly.group(2))
            if parsed:
                indices = sorted({_WEEKDAY_TO_INDEX[tok] for tok in day_tokens})
                h, m = parsed
                if len(indices) == 7:
                    return {"kind": "daily", "times": [(h, m)], "label": f"Daily at {_format_12h(h, m)}"}
                if indices == [0, 1, 2, 3, 4]:
                    return {"kind": "weekdays", "hour": h, "minute": m, "label": f"Weekdays at {_format_12h(h, m)}"}
                if len(indices) == 1:
                    w = indices[0]
                    return {
                        "kind": "weekly",
                        "weekday": w,
                        "hour": h,
                        "minute": m,
                        "label": f"{_INDEX_TO_WEEKDAY_PLURAL[w]} at {_format_12h(h, m)}",
                    }
                days_label = ", ".join(_INDEX_TO_WEEKDAY_SHORT[i] for i in indices)
                return {
                    "kind": "weekly_days",
                    "weekdays": indices,
                    "hour": h,
                    "minute": m,
                    "label": f"{days_label} at {h:02d}:{m:02d}",
                }

    # Bare local time: 09:00 or 3:00 AM
    bare = _parse_clock_time(value)
    if bare:
        h, m = bare
        return {"kind": "daily", "times": [(h, m)], "label": f"Daily at {_format_12h(h, m)}"}

    # Systemd OnCalendar forms:
    # 1. [*-*-*] *:(0|00|*)/N[:00]
    m_sd_step = re.fullmatch(r"(?:\*-\*-\*\s+)?\*:(?:00?|\*)/(\d{1,2})(?::00)?", value)
    if m_sd_step:
        step = int(m_sd_step.group(1))
        if 1 <= step <= 60:
            if step == 1:
                return {"kind": "every_minutes", "step": 1, "label": "Every minute"}
            if step == 60:
                return {"kind": "hourly_at", "minute": 0, "label": "Every hour"}
            return {"kind": "every_minutes", "step": step, "label": f"Every {step} minutes"}
        raise ValueError(_SCHEDULE_HELP)

    # 2. *-*-* *:*:SS
    m_sd_sec = re.fullmatch(r"\*-\*-\*\s+\*:\*:([0-5]?\d)", value)
    if m_sd_sec:
        sec = int(m_sd_sec.group(1))
        label = "Every minute" if sec == 0 else f"Every minute at :{sec:02d}"
        return {"kind": "minutely_at", "second": sec, "label": label}

    # 3. [*-*-*] *:MM[,MM...]:00
    m_sd_mins = re.fullmatch(r"(?:\*-\*-\*\s+)?\*:(\d{1,2}(?:,\d{1,2})*)(?::00)?", value)
    if m_sd_mins:
        mins = [int(x) for x in m_sd_mins.group(1).split(",")]
        if all(0 <= m <= 59 for m in mins):
            if len(mins) == 1:
                minute = mins[0]
                label = "Every hour" if minute == 0 else f"Every hour at :{minute:02d}"
                return {"kind": "hourly_at", "minute": minute, "label": label}
            step = _even_step(mins, 60)
            if step is not None:
                return {"kind": "every_minutes", "step": step, "label": f"Every {step} minutes"}
            return {
                "kind": "hourly_minutes",
                "minutes": sorted(set(mins)),
                "label": "Every hour at " + ", ".join(f":{m:02d}" for m in sorted(set(mins))),
            }

    # 4. [*-*-*] HH[,HH...]:MM[:SS]
    m_sd_hours = re.fullmatch(r"(?:\*-\*-\*\s+)?(\d{1,2}(?:,\d{1,2})*):(\d{2})(?::(\d{2}))?", value)
    if m_sd_hours:
        hours = [int(x) for x in m_sd_hours.group(1).split(",")]
        minute = int(m_sd_hours.group(2))
        sec = int(m_sd_hours.group(3) or 0)
        if all(0 <= h <= 23 for h in hours) and 0 <= minute <= 59 and 0 <= sec <= 59:
            if minute == 0 and sec == 0:
                step = _even_step(hours, 24)
                if step is not None:
                    return {"kind": "every_hours", "step": step, "label": f"Every {step} hours"}
            times = sorted({(h, minute) for h in hours})
            label = "Daily at " + ", ".join(_format_12h(h, m) for h, m in times)
            return {"kind": "daily", "times": times, "label": label}

    # 5. Standard 5-field cron (m h dom mon dow)
    cron_parts = value.split()
    if len(cron_parts) == 5:
        c_min, c_hr, c_dom, c_mon, c_dow = cron_parts
        if c_dom == "*" and c_mon == "*":
            if c_dow == "*":
                if c_min == "*" and c_hr == "*":
                    return {"kind": "every_minutes", "step": 1, "label": "Every minute"}
                m_cmin = re.fullmatch(r"\*/(\d{1,2})", c_min)
                if m_cmin and c_hr == "*":
                    return parse_schedule_spec(f"Every {int(m_cmin.group(1))} minutes")
                m_chr = re.fullmatch(r"\*/(\d{1,2})", c_hr)
                if c_min == "0" and m_chr:
                    return parse_schedule_spec(f"Every {int(m_chr.group(1))} hours")
                if c_min.isdigit() and c_hr == "*":
                    return parse_schedule_spec(f"Every hour at :{int(c_min):02d}")
                if c_min.isdigit() and c_hr.isdigit():
                    h, m = int(c_hr), int(c_min)
                    if 0 <= h <= 23 and 0 <= m <= 59:
                        return {"kind": "daily", "times": [(h, m)], "label": f"Daily at {_format_12h(h, m)}"}
            elif c_min.isdigit() and c_hr.isdigit() and c_dow.lower() in _WEEKDAY_TO_INDEX:
                w = _WEEKDAY_TO_INDEX[c_dow.lower()]
                h, m = int(c_hr), int(c_min)
                if 0 <= h <= 23 and 0 <= m <= 59:
                    return {
                        "kind": "weekly",
                        "weekday": w,
                        "hour": h,
                        "minute": m,
                        "label": f"{_INDEX_TO_WEEKDAY_PLURAL[w]} at {_format_12h(h, m)}",
                    }

    raise ValueError(_SCHEDULE_HELP)


def format_plain_schedule(schedule: str | None) -> str | None:
    """Return canonical plain-language schedule string (or None for always-on)."""
    spec = parse_schedule_spec(schedule)
    return None if spec is None else spec["label"]


def next_run_for_schedule(
    schedule: str | None,
    after: float,
    *,
    time_zone: str | None = None,
) -> float | None:
    """Compute the next wall-clock epoch timestamp strictly greater than ``after``."""
    spec = parse_schedule_spec(schedule)
    if spec is None:
        return None
    tz = ZoneInfo(normalize_time_zone(time_zone)) if time_zone else None
    kind = spec["kind"]
    local = datetime.fromtimestamp(after, tz=tz) if tz is not None else datetime.fromtimestamp(after)
    day = local.replace(hour=0, minute=0, second=0, microsecond=0)

    if kind == "every_seconds":
        step = spec["step"]
        return float((int(after) // step + 1) * step)

    if kind == "minutely_at":
        sec = spec["second"]
        stamp = int(after) // 60 * 60 + sec
        if stamp <= after:
            stamp += 60
        return float(stamp)

    if kind == "every_minutes":
        step = spec["step"]
        stamp = (int(after) // 60 + 1) * 60
        while datetime.fromtimestamp(stamp).minute % step:
            stamp += 60
        return float(stamp)

    if kind == "hourly_at":
        minute = spec["minute"]
        stamp = (int(after) // 60 + 1) * 60
        while datetime.fromtimestamp(stamp).minute != minute:
            stamp += 60
        return float(stamp)

    if kind == "hourly_minutes":
        allowed = set(spec["minutes"])
        stamp = (int(after) // 60 + 1) * 60
        while datetime.fromtimestamp(stamp).minute not in allowed:
            stamp += 60
        return float(stamp)

    if kind == "every_hours":
        step = spec["step"]
        hours = list(range(0, 24, step))
        for offset in (0, 1):
            base = day + timedelta(days=offset)
            for h in hours:
                cand = base.replace(hour=h, minute=0, second=0, microsecond=0)
                if cand.timestamp() > after:
                    return cand.timestamp()

    if kind == "daily":
        times = spec["times"]
        for offset in (0, 1):
            base = day + timedelta(days=offset)
            for h, m in times:
                cand = base.replace(hour=h, minute=m, second=0, microsecond=0)
                if cand.timestamp() > after:
                    return cand.timestamp()

    if kind == "weekdays":
        h, m = spec["hour"], spec["minute"]
        for offset in range(0, 8):
            base = day + timedelta(days=offset)
            if base.weekday() < 5:
                cand = base.replace(hour=h, minute=m, second=0, microsecond=0)
                if cand.timestamp() > after:
                    return cand.timestamp()

    if kind == "weekly_days":
        allowed_days = set(spec["weekdays"])
        h, m = spec["hour"], spec["minute"]
        for offset in range(0, 8):
            base = day + timedelta(days=offset)
            if base.weekday() in allowed_days:
                cand = base.replace(hour=h, minute=m, second=0, microsecond=0)
                if cand.timestamp() > after:
                    return cand.timestamp()

    if kind == "weekly":
        w, h, m = spec["weekday"], spec["hour"], spec["minute"]
        delta = (w - day.weekday()) % 7
        cand = (day + timedelta(days=delta)).replace(hour=h, minute=m, second=0, microsecond=0)
        if cand.timestamp() <= after:
            cand += timedelta(days=7)
        return cand.timestamp()

    if kind == "monthly":
        return (day.replace(day=28) + timedelta(days=4)).replace(day=1).timestamp()

    raise ValueError(_SCHEDULE_HELP)


def strip_agent_prefix(value: str | None) -> str:
    raw = (value or "").strip()
    if raw.lower().startswith("agent:"):
        return raw[6:].strip()
    return raw


def canonical_target(target: str | None) -> str | None:
    """Normalize target string so agent:triage and triage map to one canonical identity."""
    if not target:
        return None
    raw = target.strip()
    if not raw:
        return None
    if raw.lower().startswith("thread:"):
        rest = raw[7:].strip()
        return f"thread:{rest}" if rest else None
    if raw.lower().startswith("agent:"):
        rest = raw[6:].strip()
        return f"agent:{rest}" if rest else None
    return f"agent:{raw}"


def canonical_actor_key(value: str | None) -> str:
    raw = strip_agent_prefix(value)
    if not raw:
        return ""
    if _DURABLE_AGENT_ID_RE.fullmatch(raw):
        return raw
    return raw.lower()


def resolve_owner(
    owner_kind: str | None,
    owner_id: str | None,
    target: str | None,
) -> tuple[str, str]:
    """Return canonical (owner_kind, owner_id) respecting D-60 (person / agent / system)."""
    kind = (owner_kind or "").strip().lower()
    ident = (owner_id or "").strip()
    if kind in ("person", "agent", "system"):
        if kind == "system":
            return "system", ident or "system"
        if kind == "person":
            return "person", ident or "operator"
        return "agent", strip_agent_prefix(ident) or "unknown"
    if not target or not target.strip():
        return "system", "system"
    raw = target.strip()
    if raw.lower().startswith("thread:"):
        return "person", "operator"
    return "agent", strip_agent_prefix(raw)


def normalize_allowed_actors(actors: Any) -> list[str]:
    if not actors:
        return []
    if not isinstance(actors, list):
        raise ValueError("allowed_actors must be a list of agent names or IDs.")
    seen: set[str] = set()
    out: list[str] = []
    for item in actors:
        if not isinstance(item, str):
            raise ValueError("Invalid allowed actor.")
        cleaned = item.strip()
        if not cleaned:
            continue
        if len(cleaned) > 128 or any(ord(c) < 32 for c in cleaned) or CREDENTIAL_RE.search(cleaned):
            raise ValueError("Invalid allowed actor.")
        key = "privileged" if cleaned.lower() in ("privileged", "privileged_agents") else canonical_actor_key(cleaned)
        if key and key not in seen:
            seen.add(key)
            out.append("privileged" if key == "privileged" else strip_agent_prefix(cleaned))
    return out


def can_manage_job(record: dict[str, Any], actor: dict[str, Any] | None) -> bool:
    """Enforce T-1415 + D-106: owner, Owner (local operator), or explicitly granted agent."""
    if actor is None:
        return True
    kind = str(actor.get("kind") or "").strip().lower()
    actor_id = str(actor.get("id") or "").strip()
    actor_name = str(actor.get("name") or "").strip()
    privileged = bool(actor.get("privileged"))

    if kind == "person" or canonical_actor_key(actor_id) in _OPERATOR_IDS:
        return True

    caller_keys = {k for k in (canonical_actor_key(actor_id), canonical_actor_key(actor_name)) if k}
    if not caller_keys:
        return False

    owner_kind, owner_id = resolve_owner(record.get("owner_kind"), record.get("owner_id"), record.get("target"))
    if owner_kind == "agent" and canonical_actor_key(owner_id) in caller_keys:
        return True

    allowed = record.get("allowed_actors") or []
    allowed_keys = {canonical_actor_key(item) for item in allowed if isinstance(item, str)}
    if caller_keys & allowed_keys:
        return True
    if privileged and ("privileged" in allowed_keys or "privileged_agents" in allowed_keys):
        return True
    return False


def require_manage_job(record: dict[str, Any], actor: dict[str, Any] | None) -> None:
    if not can_manage_job(record, actor):
        raise ValueError("Only the job owner, Earl, or an agent granted access can change this job.")


def humanize_unit_name(stem: str, target: str | None = None) -> str:
    """Turn a systemd unit stem like triage-review-check-reminder into Review check reminder."""
    cleaned = stem.strip()
    if not re.fullmatch(r"[a-z0-9]+(?:[-_][a-z0-9]+)+", cleaned, re.I):
        return cleaned
    words = re.split(r"[-_]+", cleaned)
    target_key = strip_agent_prefix(target).lower()
    if len(words) > 1 and target_key and words[-1].lower() == target_key:
        words.pop()
    if len(words) > 2 and words[0].lower() in {target_key, "nexus", "lens"}:
        words.pop(0)
    elif len(words) > 1 and words[0].lower() in {"nexus", "lens"}:
        words.pop(0)
    joined = " ".join(words).strip()
    return (joined[:1].upper() + joined[1:]) if joined else cleaned
