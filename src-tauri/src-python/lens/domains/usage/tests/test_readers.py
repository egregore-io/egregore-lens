import json
import subprocess

import pytest

from lens.domains.usage import readers


def by_key(row):
    return {window["key"]: window for window in row["windows"]}


def test_claude_captures_only_present_windows_and_never_persists_raw_stdin(tmp_path):
    payload = {
        "account_id": "private-test-value",
        "rate_limits": {
            "five_hour": {"used_percentage": 0, "resets_at": 2130000000},
            "seven_day": {"used_percentage": 62},
            "seven_day_sonnet": {"used_percentage": 30},
            "seven_day_opus": {"used_percentage": None},
            "spend_limit": {"used_percentage": 32},
        },
    }
    readers.capture_statusline("claude", payload, tmp_path, 1000)
    row = readers.read_subscription("claude", capture_dir=tmp_path)
    assert row["auth_state"] == "ok" and row["observed_at"] == 1000
    windows = by_key(row)
    assert set(windows) == {"five_hour", "seven_day", "seven_day_sonnet"}
    assert windows["five_hour"]["percent_left"] == 100
    assert windows["five_hour"]["resets_at"] == 2130000000
    assert windows["seven_day"]["percent_left"] == 38
    assert windows["seven_day"]["weekly"]
    assert windows["seven_day"]["resets_at"] is None
    assert windows["seven_day_sonnet"]["percent_left"] == 70
    assert "private-test" not in (tmp_path / "claude.json").read_text()
    assert (tmp_path / "claude.json").stat().st_mode & 0o077 == 0
    readers.capture_statusline("claude", {}, tmp_path, 1010)
    assert readers.read_subscription("claude", capture_dir=tmp_path) == row


def test_agy_disabled_and_count_only_buckets(tmp_path):
    readers.capture_statusline("agy", {
        "email": "private-test@example.test", "plan_tier": "Pro",
        "quota": {
            "gemini-weekly": {"remaining_fraction": 0.38, "reset_in_seconds": 80},
            "gemini-daily": {"remaining_amount": 0, "reset_time": "2027-01-01T00:00:00Z"},
            "gemini-hidden": {"disabled": True, "remaining_fraction": 0},
            "bad": {"remaining_fraction": False},
        },
    }, tmp_path, 1000)
    row = readers.read_subscription("agy", capture_dir=tmp_path)
    assert row["plan"] == "Pro"
    assert row["auth_state"] == "ok"
    windows = by_key(row)
    assert set(windows) == {"gemini-weekly", "gemini-daily"}
    assert windows["gemini-weekly"]["resets_at"] == 1080
    assert windows["gemini-weekly"]["percent_left"] == 38
    assert windows["gemini-weekly"]["weekly"] is True
    assert windows["gemini-daily"]["percent_left"] is None
    assert windows["gemini-daily"]["remaining_amount"] == 0
    assert windows["gemini-daily"]["resets_at"] == 1798761600
    assert "@example" not in (tmp_path / "agy.json").read_text()


def test_absent_capture_and_missing_vendor_key_do_not_poll(tmp_path):
    assert readers.read_subscription("claude", capture_dir=tmp_path)["auth_state"] == "not_seen"
    assert readers.read_subscription("opencode-go", auth_path=tmp_path / "missing")["auth_state"] == "not_seen"


@pytest.fixture
def auth_path(tmp_path):
    path = tmp_path / "auth.json"
    path.write_text(json.dumps({
        "opencode-go": {"type": "api", "key": "test-go"},
        "zai-coding-plan": {"type": "api", "key": "test-glm"},
        "zai": {"type": "api", "key": "wrong-test-credential"},
    }))
    return path


@pytest.mark.parametrize("provider,expected_url,expected_auth,response,keys", [
    ("opencode-go", "https://opencode.ai/inference/go/v1/usage", "Bearer test-go",
     {"usage": {"rolling": {"percent": 10, "resetsAt": "2027-01-01T00:00:00Z"},
                "weekly": {"percent": 100}, "monthly": {"percent": 70}}},
     ["five_hour", "seven_day", "monthly"]),
    ("glm", "https://api.z.ai/api/monitor/usage/quota/limit", "test-glm",
     {"data": {"level": "pro", "limits": [
         {"type": "CREDIT_LIMIT", "unit": 3, "number": 5, "percentage": 10, "nextResetTime": 1798761600000},
         {"type": "TOKENS_LIMIT", "unit": 6, "number": 1, "percentage": 100},
         {"type": "TIME_LIMIT", "unit": 5, "number": 1, "percentage": 70}]}},
     ["five_hour", "seven_day", "monthly_tools"]),
])
def test_vendor_projection(provider, expected_url, expected_auth, response, keys, auth_path, monkeypatch):
    def get(url, authorization):
        assert url == expected_url and authorization == expected_auth
        return 200, {}, json.dumps(response).encode()
    monkeypatch.setattr(readers, "_vendor_get", get)
    row = readers.read_subscription(provider, auth_path=auth_path, now=1000)
    assert row["observed_at"] == 1000 and row["auth_state"] == "ok"
    windows = by_key(row)
    assert list(windows) == keys
    assert [w["percent_left"] for w in windows.values()] == [90, 0, 30]
    assert windows["five_hour"]["resets_at"] == 1798761600
    assert "test-" not in json.dumps(row)


@pytest.mark.parametrize("status,state", [(401, "expired"), (403, "no_access")])
def test_vendor_auth_and_transient_failures(auth_path, monkeypatch, status, state):
    monkeypatch.setattr(readers, "_vendor_get", lambda *args: (status, {}, b"sensitive error"))
    row = readers.read_subscription("glm", auth_path=auth_path)
    assert row["auth_state"] == state and row["windows"] == []
    monkeypatch.setattr(readers, "_vendor_get", lambda *args: (429, {"Retry-After": "720"}, b"sensitive error"))
    with pytest.raises(readers.UsageUnavailable) as error:
        readers.read_subscription("glm", auth_path=auth_path, now=1000)
    assert error.value.retry_after == 720 and "sensitive" not in str(error.value)
    monkeypatch.setattr(readers, "_vendor_get", lambda *args: (307, {"Location": "https://other.test"}, b""))
    with pytest.raises(readers.UsageUnavailable):
        readers.read_subscription("glm", auth_path=auth_path)


def test_capture_command_composes_existing_native_display(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    command = readers.capture_command("agy")
    raw = b'{"quota":{"gemini-weekly":{"remaining_fraction":0.5}},"email":"private-test"}'
    native = tmp_path / "existing.sh"
    native.write_text('#!/bin/sh\ncat >/dev/null\nprintf "native display"\nexit 9\n')
    import shlex
    process = subprocess.run(command + " -- sh " + shlex.quote(str(native)), input=raw,
                             shell=True, capture_output=True)
    assert process.stdout == b"native display" and process.returncode == 9
    assert readers.read_subscription("agy")["windows"][0]["percent_left"] == 50
    assert all(b"private-test" not in p.read_bytes() for p in tmp_path.rglob("*.json"))


def test_more_native_profiles_do_not_mix_and_capture_path_is_pinned(tmp_path, monkeypatch):
    import os

    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path / "lens"))
    for slot, used in ((1, 10), (2, 60)):
        command = readers.capture_command("claude", slot=slot)
        payload = {"rate_limits": {"seven_day": {"used_percentage": used}}}
        child_env = dict(os.environ, LENS_DATA_HOME=str(tmp_path / "elsewhere"))
        result = subprocess.run(command, shell=True, input=json.dumps(payload).encode(), capture_output=True, env=child_env)
        assert result.returncode == 0 and not result.stdout and not result.stderr
    assert readers.read_subscription("claude")["windows"][0]["percent_left"] == 90
    assert readers.read_subscription("claude", slot=2)["windows"][0]["percent_left"] == 40
    assert not (tmp_path / "elsewhere").exists()
    for slot in ("../oops", -1, 0, True, 2**31):
        with pytest.raises(ValueError):
            readers.capture_command("agy", slot=slot)


def test_native_sidecar_is_whitelisted_again_before_leaving_the_reader(tmp_path):
    readers.capture_statusline("agy", {"quota": {"gemini-weekly": {"remaining_fraction": 0.5}}},
                               tmp_path, 1000)
    path = tmp_path / "agy.json"
    row = json.loads(path.read_bytes())
    row["extra"] = row["plan"] = row["windows"][0]["label"] = "private-test"
    row["windows"][0]["account_id"] = "private-test"
    row["windows"].append({**row["windows"][0], "key": "private-test@example.test"})
    path.write_text(json.dumps(row))
    secured = readers.read_subscription("agy", capture_dir=tmp_path)
    assert "private-test" not in json.dumps(secured)
    assert secured["windows"][0]["percent_left"] == 50
    assert len(secured["windows"]) == 1
    path.write_text("[]")
    with pytest.raises(readers.UsageUnavailable):
        readers.read_subscription("agy", capture_dir=tmp_path)


def test_model_weekly_limit_is_distinct_from_account_weekly_alert(tmp_path):
    readers.capture_statusline("claude", {"rate_limits": {
        "seven_day": {"used_percentage": 20}, "seven_day_fable_5": {"used_percentage": 96},
    }}, tmp_path, 1000)
    row = readers.read_subscription("claude", capture_dir=tmp_path)
    buckets = by_key(row)
    assert buckets["seven_day"]["weekly"]
    assert buckets["seven_day_fable_5"]["percent_left"] == 4
    assert not buckets["seven_day_fable_5"]["weekly"]


def test_vendor_auth_reader_skips_unrelated_values_without_decoding_or_bulk_read(tmp_path, monkeypatch):
    # Structurally similar unrelated values occur both before and after the selected entry.
    path = tmp_path / "auth.json"
    sentinel = "unrelated-synthetic-value"
    path.write_text(json.dumps({
        "opencode": {"key": sentinel, "label": "é界🌙", "nested": [{"opencode-go": {"key": sentinel}}]},
        "opencode-go": {"type": "api", "metadata": [sentinel, {"key": sentinel}], "key": "synthetic-selected"},
        "zai-coding-plan": {"type": "api", "key": sentinel},
    }, ensure_ascii=False).replace('"opencode-go"', '"opencode-\\u0067o"'))
    original_open = type(path).open
    original_loads = json.loads

    class GuardedStream:
        def __init__(self, stream):
            self.stream = stream

        def __getattr__(self, name):
            return getattr(self.stream, name)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return self.stream.__exit__(*args)

        def read(self, n=-1):
            # The scalar selector can only inspect individual bytes or its selected strings.
            assert n > 0 and n < 100, "bulk credential read"
            chunk = self.stream.read(n)
            if sentinel.encode() in chunk:
                pytest.fail("unrelated credential was copied")
            return chunk

    def checked_loads(data, *args, **kwargs):
        if sentinel in (data if isinstance(data, str) else data.decode()):
            pytest.fail("unrelated credential reached a value decoder")
        return original_loads(data, *args, **kwargs)

    def open_guard(p, *args, **kwargs):
        stream = original_open(p, *args, **kwargs)
        return GuardedStream(stream) if p == path else stream

    monkeypatch.setattr(type(path), "open", open_guard)
    monkeypatch.setattr(json, "loads", checked_loads)
    def vendor(url, auth):
        assert url == readers.VENDOR_SOURCES["opencode-go"][1]
        if auth != "Bearer synthetic-selected":
            pytest.fail("wrong provider credential")
        return 200, {}, b'{"usage":{"weekly":{"percent":88}}}'
    monkeypatch.setattr(readers, "_vendor_get", vendor)
    result = readers.read_subscription("opencode-go", auth_path=path)
    assert result["windows"][0]["percent_left"] == 12


@pytest.mark.parametrize(("provider", "unusable"), [
    ("opencode-go", {"usage": {}}),
    ("opencode-go", {"usage": {"unknown": {"percent": 99}, "weekly": {"percent": False}}}),
    ("opencode-go", {"usage": {"weekly": {"percent": -1}}}),
    ("glm", {"data": {"limits": [{"type": "TOKENS_LIMIT", "unit": 6, "percentage": 101}]}}),
    ("glm", {"data": {"limits": []}}),
    ("glm", {"data": {"limits": [{"type": "UNKNOWN", "percentage": 99}]}}),
])
def test_vendor_200_without_usable_quota_preserves_the_last_observation(provider, unusable, auth_path, monkeypatch, tmp_path):
    from lens.domains.usage.monitor import UsageMonitor

    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "native-data"))
    successful = ({"usage": {"weekly": {"percent": 88}}} if provider == "opencode-go" else
                  {"data": {"limits": [{"type": "TOKENS_LIMIT", "unit": 6, "number": 1, "percentage": 88}]}})
    response = unusable
    monkeypatch.setattr(readers, "_vendor_get", lambda *_: (200, {}, json.dumps(response).encode()))
    monitor = UsageMonitor(tmp_path / "usage.sqlite3")
    def read(p, _slot):
        return readers.read_subscription(p, auth_path=auth_path, now=1000)
    def account():
        return next(a for a in monitor.snapshot().accounts if a.provider == provider)

    assert not monitor.poll(provider, 1, read, now=400)
    assert account().stale and not account().windows and account().observed_at is None
    response = successful
    assert monitor.poll(provider, 1, read, now=1000)
    response = unusable
    assert not monitor.poll(provider, 1, read, now=1600)
    row = account()
    assert row.stale and row.observed_at == 1000 and row.windows[0].percent_left == 12


def test_dated_retry_after_is_relative_to_response_receipt(auth_path, monkeypatch):
    from email.utils import formatdate

    clock = [1000]
    monkeypatch.setattr(readers.time, "time", lambda: clock[0])
    def delayed_response(*_):
        clock[0] = 1030
        return 429, {"Retry-After": formatdate(1600, usegmt=True)}, b""
    monkeypatch.setattr(readers, "_vendor_get", delayed_response)
    with pytest.raises(readers.UsageUnavailable) as error:
        readers.read_subscription("glm", auth_path=auth_path)
    assert error.value.retry_after == 570


def test_wrong_auth_type_does_not_decode_even_its_key_or_contact_the_vendor(tmp_path, monkeypatch):
    from lens.domains.usage.provider_key import _Selector

    path = tmp_path / "auth.json"
    path.write_text('{"opencode-go":{"key":"synthetic","type":"oauth"}}')
    monkeypatch.setattr(_Selector, "decode", lambda *_: pytest.fail("decoded a non-API credential"))
    monkeypatch.setattr(readers, "_vendor_get", lambda *_: pytest.fail("attempted a vendor request"))
    with pytest.raises(readers.UsageUnavailable):
        readers.read_subscription("opencode-go", auth_path=path)


@pytest.mark.parametrize("raw", [
    b'{"opencode-go":{"type":"api","key":"a"},"opencode-go":{"type":"api","key":"b"}}',
    b'{"opencode-go":{"type":"api","key":"a","key":"b"}}',
    b'{"opencode-go":{"type":"api","key":"a"},"other":{"unexpected":tru}}',
    b'{"opencode-go":{"type":"api","key":"a"}} trailing',
    b'{"opencode-go":{"type":"api","key":"a","extra":"\xc0\xaf"}}',
    b'{"unrelated":"\xf4\x90\x80\x80"}',
])
def test_ambiguous_or_malformed_auth_file_fails_closed(tmp_path, monkeypatch, raw):
    path = tmp_path / "auth.json"
    path.write_bytes(raw)
    monkeypatch.setattr(readers, "_vendor_get", lambda *_: pytest.fail("attempted a vendor request"))
    with pytest.raises(readers.UsageUnavailable) as error:
        readers.read_subscription("opencode-go", auth_path=path)
    assert str(error.value) == "Usage check unavailable" and error.value.__context__ is None


def test_missing_transport_dependency_is_not_a_logout(tmp_path, monkeypatch):
    auth = tmp_path / "auth.json"
    auth.write_text('{"opencode-go":{"type":"api","key":"synthetic"}}')

    def unavailable_transport(*args):
        raise FileNotFoundError()

    monkeypatch.setattr(readers, "_vendor_get", unavailable_transport)
    with pytest.raises(readers.UsageUnavailable):
        readers.read_subscription("opencode-go", auth_path=auth)

@pytest.mark.parametrize("entry", [
    None, False, 42, [], "", {}, {"key": "synthetic"}, {"type": None},
    {"type": 13, "key": "synthetic"}, {"type": "unknown", "key": "synthetic"},
    {"type": "api"}, {"type": "api", "key": {}}, {"type": "api", "key": []},
    {"type": "api", "key": None}, {"type": "api", "key": False},
    {"type": "api", "key": 42}, {"type": "api", "key": ""}, {"type": "api", "key": "   "},
    {"type": "api", "key": "synthetic\r\nvalue"},
])
def test_present_unusable_credential_never_proves_logout(tmp_path, monkeypatch, entry):
    path = tmp_path / "auth.json"
    path.write_text(json.dumps({"zai-coding-plan": entry}))
    monkeypatch.setattr(readers, "_vendor_get", lambda *_: pytest.fail("invalid credential reached transport"))
    with pytest.raises(readers.UsageUnavailable) as error:
        readers.read_subscription("glm", auth_path=path)
    assert str(error.value) == "Usage check unavailable" and error.value.__context__ is None
