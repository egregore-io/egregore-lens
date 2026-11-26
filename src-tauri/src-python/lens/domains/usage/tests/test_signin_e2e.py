"""End-to-end sign-in tests for Claude and Antigravity with built-in CLIProxyAPI defaults."""
from __future__ import annotations

import base64
import hashlib
import http.client
import logging
import os
import socket
import sqlite3
import stat
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest

from lens.domains.usage import credential_store as vault, oauth, vendor_quota

CLAUDE_DEFAULT_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
CLAUDE_REFRESH_SCOPE = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload"
CLAUDE_AUTHORIZE_SCOPE = "org:create_api_key " + CLAUDE_REFRESH_SCOPE

AGY_DEFAULT_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
AGY_EXPECTED_SCOPES = {
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/aicode",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
}


@pytest.fixture(autouse=True)
def isolated_env(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    for name in ("CLAUDE", "CODEX", "AGY"):
        monkeypatch.delenv(f"LENS_{name}_OAUTH_CLIENT_ID", raising=False)
        monkeypatch.delenv(f"LENS_{name}_OAUTH_CLIENT_SECRET", raising=False)
    monkeypatch.setattr(oauth, "_bind_port", lambda _provider: 0)
    if hasattr(oauth, "_ONBOARD_POLL_DELAY"):
        monkeypatch.setattr(oauth, "_ONBOARD_POLL_DELAY", 0)


def _send_callback(params, *, code="synthetic-code", state=None, error=None):
    redirect = urlsplit(params["redirect_uri"][0])
    client = http.client.HTTPConnection("127.0.0.1", redirect.port, timeout=2)
    peer = None
    if os.environ.get("LENS_PYTEST_NETWORK_MODE") != "loopback":
        client.sock, peer = socket.socketpair()
    query = {"state": params["state"][0] if state is None else state}
    if error is not None:
        query["error"] = error
    elif code is not None:
        query["code"] = code
    try:
        client.request("GET", redirect.path + "?" + urlencode(query), headers={"Host": redirect.netloc})
        if peer:
            server = next(f.server for f in oauth._flows.values() if f.state == params["state"][0])
            with peer:
                oauth._Handler(peer, ("127.0.0.1", 1), server)
        response = client.getresponse()
        body = response.read()
        if code:
            assert code.encode() not in body
        return response.status
    finally:
        client.close()


def test_claude_signin_zero_env_vars_code_fragment_refresh_and_quota(monkeypatch, caplog, capsys):
    caplog.set_level(logging.DEBUG)
    opened = []
    token_calls = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        token_calls.append((url, list(fields.keys()), dict(fields), json_body, token))
        if fields.get("grant_type") == "authorization_code":
            return {"access_token": "claude-access-1", "refresh_token": "claude-refresh-1", "expires_in": 3600}
        assert fields.get("grant_type") == "refresh_token"
        return {"access_token": "claude-access-2", "refresh_token": "claude-refresh-2", "expires_in": 3600}

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    started = oauth.start_login("claude", 2)
    assert started["status"] == "pending" and len(opened) == 1
    auth_url = urlsplit(opened[0])
    params = parse_qs(auth_url.query)

    assert auth_url.scheme == "https" and auth_url.hostname == "claude.ai" and auth_url.path == "/oauth/authorize"
    assert params["client_id"] == [CLAUDE_DEFAULT_CLIENT_ID]
    assert params["code"] == ["true"]
    assert params["response_type"] == ["code"]
    assert params["code_challenge_method"] == ["S256"]
    assert params["scope"] == [CLAUDE_AUTHORIZE_SCOPE]
    assert urlsplit(params["redirect_uri"][0]).path == "/callback"

    # Deliver callback with code#state fragment (matching CLIProxyAPI parseCodeAndState)
    assert _send_callback(params, code="raw-auth-code#fragment-state-xyz") == 200
    assert oauth.finish_login("claude", 2, started["login_id"]) == {"status": "connected"}

    assert len(token_calls) == 1
    url, keys, fields, json_body, token = token_calls[0]
    assert url == "https://platform.claude.com/v1/oauth/token"
    assert json_body is True and token is None
    assert keys == ["grant_type", "code", "redirect_uri", "client_id", "code_verifier", "state"]
    assert fields["grant_type"] == "authorization_code"
    assert fields["code"] == "raw-auth-code"
    assert fields["state"] == "fragment-state-xyz"
    assert fields["client_id"] == CLAUDE_DEFAULT_CLIENT_ID
    assert "client_secret" not in fields
    expected_challenge = base64.urlsafe_b64encode(
        hashlib.sha256(fields["code_verifier"].encode()).digest()
    ).decode().rstrip("=")
    assert params["code_challenge"] == [expected_challenge]

    # Verify private SQLite persistence and owner-only permissions
    cred = vault.load_credential("claude", 2)
    assert cred is not None and cred.access_token == "claude-access-1" and cred.refresh_token == "claude-refresh-1"
    assert cred.project_id is None
    assert "claude-access-1" not in repr(cred) and "claude-refresh-1" not in repr(cred)
    assert stat.S_IMODE(vault._path().parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(vault._path().stat().st_mode) == 0o600

    # Force expiry and verify token refresh rotation includes Claude refresh scope (no org:create_api_key)
    with vault.transaction() as db:
        db.execute("UPDATE credentials SET expires_at=1 WHERE provider='claude' AND slot=2")
    refreshed = oauth.fresh_credential("claude", 2)
    assert refreshed.access_token == "claude-access-2" and refreshed.refresh_token == "claude-refresh-2"
    assert len(token_calls) == 2
    r_url, _r_keys, r_fields, r_json, _r_tok = token_calls[1]
    assert r_url == "https://platform.claude.com/v1/oauth/token" and r_json is True
    assert r_fields == {
        "client_id": CLAUDE_DEFAULT_CLIENT_ID,
        "grant_type": "refresh_token",
        "refresh_token": "claude-refresh-1",
        "scope": CLAUDE_REFRESH_SCOPE,
    }

    # Feed refreshed credential into vendor_quota.read_quota
    def fake_quota_wire(method, q_url, headers, payload=None):
        assert method == "GET" and q_url == vendor_quota._CLAUDE
        assert headers["Authorization"] == "Bearer claude-access-2"
        assert headers["anthropic-beta"] == "oauth-2025-04-20"
        return 200, None, {"seven_day": {"utilization": 25.0, "resets_at": "2026-12-01T00:00:00Z"}}

    monkeypatch.setattr(vendor_quota, "_wire", fake_quota_wire)
    reading = vendor_quota.read_quota("claude", refreshed)
    assert reading.auth_state == "ok"
    assert len(reading.windows) == 1 and reading.windows[0].percent_left == 75.0

    # Verify zero secret/token leakage to stdout/stderr/logs
    captured = capsys.readouterr()
    for secret in ("claude-access-1", "claude-access-2", "claude-refresh-1", "claude-refresh-2"):
        assert secret not in captured.out and secret not in captured.err and secret not in caplog.text


def test_agy_signin_zero_env_vars_load_code_assist_refresh_and_quota(monkeypatch, caplog, capsys):
    caplog.set_level(logging.DEBUG)
    opened = []
    calls = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        calls.append((url, dict(fields), json_body, token))
        if url == "https://oauth2.googleapis.com/token":
            if fields.get("grant_type") == "authorization_code":
                return {"access_token": "agy-access-1", "refresh_token": "agy-refresh-1", "expires_in": 3600}
            return {"access_token": "agy-access-2", "expires_in": 3600}
        assert url == "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"
        assert json_body is True and token == "agy-access-1"
        return {"cloudaicompanionProject": {"id": "agy-proj-42"}}

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    started = oauth.start_login("agy", 1)
    assert started["status"] == "pending" and len(opened) == 1
    auth_url = urlsplit(opened[0])
    params = parse_qs(auth_url.query)

    assert auth_url.scheme == "https" and auth_url.hostname == "accounts.google.com"
    assert params["client_id"] == [AGY_DEFAULT_CLIENT_ID]
    assert params["access_type"] == ["offline"]
    assert params["prompt"] == ["consent"]
    assert params["response_type"] == ["code"]
    assert params["code_challenge_method"] == ["S256"]
    assert set(params["scope"][0].split()) == AGY_EXPECTED_SCOPES
    assert "client_secret" not in params
    assert "GOCSPX-" not in opened[0]
    assert urlsplit(params["redirect_uri"][0]).path == "/oauth-callback"

    assert _send_callback(params, code="agy-code-1") == 200
    assert oauth.finish_login("agy", 1, started["login_id"]) == {"status": "connected"}

    assert len(calls) == 2
    t_url, t_fields, t_json, t_tok = calls[0]
    assert t_url == "https://oauth2.googleapis.com/token" and t_json is False and t_tok is None
    assert t_fields["client_id"] == AGY_DEFAULT_CLIENT_ID
    assert t_fields["client_secret"].startswith("GOCSPX-")
    assert t_fields["grant_type"] == "authorization_code"
    assert t_fields["code"] == "agy-code-1"

    cred = vault.load_credential("agy", 1)
    assert cred is not None and cred.access_token == "agy-access-1" and cred.refresh_token == "agy-refresh-1"
    assert cred.project_id == "agy-proj-42"
    assert stat.S_IMODE(vault._path().parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(vault._path().stat().st_mode) == 0o600

    # Force expiry and verify Google refresh keeps prior refresh_token when omitted in response
    with vault.transaction() as db:
        db.execute("UPDATE credentials SET expires_at=1 WHERE provider='agy' AND slot=1")
    refreshed = oauth.fresh_credential("agy", 1)
    assert refreshed.access_token == "agy-access-2" and refreshed.refresh_token == "agy-refresh-1"
    assert refreshed.project_id == "agy-proj-42"
    assert len(calls) == 3
    r_url, r_fields, r_json, _ = calls[2]
    assert r_url == "https://oauth2.googleapis.com/token" and r_json is False
    assert r_fields["client_id"] == AGY_DEFAULT_CLIENT_ID
    assert r_fields["client_secret"].startswith("GOCSPX-")
    assert r_fields["refresh_token"] == "agy-refresh-1"

    # Feed refreshed credential into vendor_quota.read_quota
    def fake_quota_wire(method, q_url, headers, payload=None):
        assert method == "POST" and q_url == vendor_quota._AGY
        assert headers["Authorization"] == "Bearer agy-access-2"
        assert payload == {"project": "agy-proj-42"}
        return 200, None, {
            "groups": [{
                "displayName": "Gemini Models",
                "buckets": [{"remainingFraction": 0.8, "window": "5h", "resetTime": "2026-12-01T00:00:00Z"}],
            }]
        }

    monkeypatch.setattr(vendor_quota, "_wire", fake_quota_wire)
    reading = vendor_quota.read_quota("agy", refreshed)
    assert reading.auth_state == "ok"
    assert len(reading.windows) == 1 and reading.windows[0].percent_left == 80.0

    captured = capsys.readouterr()
    for secret in ("agy-access-1", "agy-access-2", "agy-refresh-1", t_fields["client_secret"]):
        assert secret not in captured.out and secret not in captured.err and secret not in caplog.text


def test_agy_signin_falls_back_to_onboard_user_when_load_code_assist_omits_project(monkeypatch):
    opened = []
    calls = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        calls.append((url, dict(fields), json_body, token))
        if url.endswith("/token"):
            return {"access_token": "agy-onboard-access", "refresh_token": "agy-onboard-refresh", "expires_in": 3600}
        if url.endswith(":loadCodeAssist"):
            return {"allowedTiers": [{"id": "g1-pro-tier", "isDefault": True}]}
        if url.endswith(":onboardUser"):
            assert fields["tier_id"] == "g1-pro-tier"
            assert fields["metadata"]["ide_type"] == "ANTIGRAVITY"
            onboard_count = sum(1 for u, *_ in calls if u.endswith(":onboardUser"))
            if onboard_count == 1:
                return {"done": False}
            return {"done": True, "response": {"cloudaicompanionProject": {"id": "onboarded-proj-9"}}}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    started = oauth.start_login("agy", 1)
    params = parse_qs(urlsplit(opened[0]).query)
    assert _send_callback(params, code="onboard-code") == 200
    assert oauth.finish_login("agy", 1, started["login_id"]) == {"status": "connected"}
    assert vault.load_credential("agy", 1).project_id == "onboarded-proj-9"
    assert [urlsplit(u).path for u, *_ in calls] == [
        "/token", "/v1internal:loadCodeAssist", "/v1internal:onboardUser", "/v1internal:onboardUser",
    ]


def test_env_override_does_not_leak_default_agy_secret(monkeypatch):
    monkeypatch.setenv("LENS_AGY_OAUTH_CLIENT_ID", "custom-agy-client")
    client, secret = oauth._registration("agy")
    assert client == "custom-agy-client" and secret == ""


@pytest.mark.parametrize("provider", ["claude", "agy"])
def test_negative_paths_bad_state_denied_exchange_failure_and_cancel(monkeypatch, provider):
    opened = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    # 1. Bad state is rejected with 400 and does not finish login; denied callback fails cleanly.
    started = oauth.start_login(provider, 1)
    params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params, state="wrong-state") == 400
    assert oauth.finish_login(provider, 1, started["login_id"]) == {"status": "pending"}
    assert _send_callback(params, error="access_denied") == 200
    denied = oauth.finish_login(provider, 1, started["login_id"])
    assert denied["status"] == "failed" and "declined" in denied["error"].lower()
    assert vault.load_credential(provider, 1) is None

    # 2. Token exchange failure returns safe error without persisting credentials.
    monkeypatch.setattr(oauth, "_request", lambda *_a, **_kw: (_ for _ in ()).throw(
        oauth.AuthorizationRejected("Vendor authorization was refused.")
    ))
    started2 = oauth.start_login(provider, 1)
    params2 = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params2, code="secret-auth-code") == 200
    failed = oauth.finish_login(provider, 1, started2["login_id"])
    assert failed["status"] == "failed" and "secret-auth-code" not in failed["error"]
    assert vault.load_credential(provider, 1) is None

    # 3. Cancel retires flow cleanly and subsequent finish reports expired.
    started3 = oauth.start_login(provider, 1)
    assert oauth.cancel_login(provider, 1, started3["login_id"]) == {"status": "cancelled", "in_flight": False}
    assert oauth.finish_login(provider, 1, started3["login_id"])["status"] == "expired"


def test_agy_cancel_during_load_code_assist_fences_onboard_and_allows_fresh_login(monkeypatch):
    opened = []
    calls = []
    lookup_entered = threading.Event()
    release_lookup = threading.Event()
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        calls.append((urlsplit(url).path, token))
        if url.endswith("/token"):
            code = fields["code"]
            return {"access_token": f"access-{code}", "refresh_token": f"refresh-{code}", "expires_in": 3600}
        if url.endswith(":loadCodeAssist"):
            if token == "access-old-code":
                lookup_entered.set()
                assert release_lookup.wait(timeout=5)
                return {"allowedTiers": [{"id": "g1-pro-tier", "isDefault": True}]}
            return {"cloudaicompanionProject": {"id": "fresh-proj-1"}}
        if url.endswith(":onboardUser"):
            return {"done": True, "response": {"cloudaicompanionProject": {"id": "stale-onboarded-proj"}}}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    old = oauth.start_login("agy", 1)
    old_params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(old_params, code="old-code") == 200

    old_result = {}
    worker = threading.Thread(
        target=lambda: old_result.update(oauth.finish_login("agy", 1, old["login_id"])),
        daemon=True,
    )
    worker.start()
    assert lookup_entered.wait(timeout=5)

    # Cancel while loadCodeAssist is in flight: truthfully reports in_flight=True for the
    # already-admitted lookup, then fences any subsequent onboardUser request.
    assert oauth.cancel_login("agy", 1, old["login_id"]) == {"status": "cancelled", "in_flight": True}
    release_lookup.set()
    worker.join(timeout=5)
    assert not worker.is_alive()

    assert old_result["status"] == "failed"
    assert ("/v1internal:onboardUser", "access-old-code") not in calls
    assert vault.load_credential("agy", 1) is None

    # A fresh sign-in on the same slot still completes normally.
    fresh = oauth.start_login("agy", 1)
    fresh_params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(fresh_params, code="fresh-code") == 200
    assert oauth.finish_login("agy", 1, fresh["login_id"]) == {"status": "connected"}
    saved = vault.load_credential("agy", 1)
    assert saved is not None and saved.access_token == "access-fresh-code" and saved.project_id == "fresh-proj-1"


def test_agy_replacement_during_onboard_retry_wait_fences_next_poll_and_allows_fresh_login(monkeypatch):
    opened = []
    calls = []
    first_onboard_done = threading.Event()
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)
    # Non-zero wait so replacement happens while the old attempt is waiting between retries.
    monkeypatch.setattr(oauth, "_ONBOARD_POLL_DELAY", 0.5)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        calls.append((urlsplit(url).path, token))
        if url.endswith("/token"):
            code = fields["code"]
            return {"access_token": f"access-{code}", "refresh_token": f"refresh-{code}", "expires_in": 3600}
        if url.endswith(":loadCodeAssist"):
            if token == "access-old-code":
                return {"allowedTiers": [{"id": "g1-pro-tier", "isDefault": True}]}
            return {"cloudaicompanionProject": {"id": "fresh-proj-2"}}
        if url.endswith(":onboardUser"):
            if token == "access-old-code":
                first_onboard_done.set()
                return {"done": False}
            return {"done": True, "response": {"cloudaicompanionProject": {"id": "fresh-onboarded-proj"}}}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    old = oauth.start_login("agy", 1)
    old_params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(old_params, code="old-code") == 200

    old_result = {}
    worker = threading.Thread(
        target=lambda: old_result.update(oauth.finish_login("agy", 1, old["login_id"])),
        daemon=True,
    )
    worker.start()
    assert first_onboard_done.wait(timeout=5)
    # Give worker a moment to enter the retry wait, then supersede with a fresh sign-in.
    time.sleep(0.05)
    fresh = oauth.start_login("agy", 1)
    worker.join(timeout=5)
    assert not worker.is_alive()

    assert old_result["status"] == "failed"
    assert calls.count(("/v1internal:onboardUser", "access-old-code")) == 1
    assert vault.load_credential("agy", 1) is None

    # Complete the fresh replacement sign-in normally.
    fresh_params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(fresh_params, code="fresh-code") == 200
    assert oauth.finish_login("agy", 1, fresh["login_id"]) == {"status": "connected"}
    saved = vault.load_credential("agy", 1)
    assert saved is not None and saved.access_token == "access-fresh-code" and saved.project_id == "fresh-proj-2"


def test_agy_expiry_during_onboard_retry_wait_fences_next_poll(monkeypatch):
    opened = []
    calls = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)
    monkeypatch.setattr(oauth, "_ONBOARD_POLL_DELAY", 0.05)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        calls.append(urlsplit(url).path)
        if url.endswith("/token"):
            return {"access_token": "access-exp", "refresh_token": "refresh-exp", "expires_in": 3600}
        if url.endswith(":loadCodeAssist"):
            return {"allowedTiers": [{"id": "free-tier", "isDefault": True}]}
        if url.endswith(":onboardUser"):
            # Expire the flow immediately after the first onboard poll.
            for flow in oauth._flows.values():
                flow.deadline = time.monotonic() - 1
            return {"done": False}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    started = oauth.start_login("agy", 1)
    params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params, code="exp-code") == 200
    result = oauth.finish_login("agy", 1, started["login_id"])
    assert result["status"] == "failed"
    assert calls == ["/token", "/v1internal:loadCodeAssist", "/v1internal:onboardUser"]
    assert vault.load_credential("agy", 1) is None


def test_agy_cancel_during_retry_wait_reports_no_in_flight_and_blocks_next_poll(monkeypatch):
    opened = []
    calls = []
    first_onboard_done = threading.Event()
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)
    monkeypatch.setattr(oauth, "_ONBOARD_POLL_DELAY", 0.5)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        calls.append(urlsplit(url).path)
        if url.endswith("/token"):
            return {"access_token": "access-wait", "refresh_token": "refresh-wait", "expires_in": 3600}
        if url.endswith(":loadCodeAssist"):
            return {"allowedTiers": [{"id": "free-tier", "isDefault": True}]}
        if url.endswith(":onboardUser"):
            first_onboard_done.set()
            return {"done": False}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    started = oauth.start_login("agy", 1)
    params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params, code="wait-code") == 200

    result = {}
    worker = threading.Thread(
        target=lambda: result.update(oauth.finish_login("agy", 1, started["login_id"])),
        daemon=True,
    )
    worker.start()
    assert first_onboard_done.wait(timeout=5)
    time.sleep(0.05)

    # Cancel while sleeping between retries (no request reserved): in_flight is False and no next poll starts.
    assert oauth.cancel_login("agy", 1, started["login_id"]) == {"status": "cancelled", "in_flight": False}
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert result["status"] == "failed"
    assert calls == ["/token", "/v1internal:loadCodeAssist", "/v1internal:onboardUser"]
    assert vault.load_credential("agy", 1) is None


@pytest.mark.parametrize("provider", ["claude", "agy"])
def test_late_final_reply_after_deadline_with_delayed_timer_preserves_prior_slot(monkeypatch, provider):
    prior_project = "prior-proj" if provider == "agy" else None
    prior_gen = vault.replace_oauth(provider, 1, "prior-access", "prior-refresh", int(time.time()) + 3600, prior_project)
    opened = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        if url.endswith("/token"):
            if provider == "claude":
                # Simulate deadline passing while final vendor reply is in flight and timer has not run.
                for flow in oauth._flows.values():
                    flow.deadline = time.monotonic() - 1
            return {"access_token": "late-access", "refresh_token": "late-refresh", "expires_in": 3600}
        if url.endswith(":loadCodeAssist"):
            for flow in oauth._flows.values():
                flow.deadline = time.monotonic() - 1
            return {"cloudaicompanionProject": {"id": "late-proj"}}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    started = oauth.start_login(provider, 1)
    # Prevent timer cleanup from running so expiry enforcement at publication is tested directly.
    for flow in oauth._flows.values():
        if flow.timer:
            flow.timer.cancel()
    params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params, code="late-code") == 200

    result = oauth.finish_login(provider, 1, started["login_id"])
    assert result["status"] == "failed"
    preserved = vault.load_credential(provider, 1)
    assert preserved is not None
    assert preserved.generation == prior_gen
    assert preserved.access_token == "prior-access"
    assert preserved.project_id == prior_project


def test_registered_cancel_command_surfaces_in_flight_for_both_cases(monkeypatch):
    import asyncio
    from lens.domains.usage import service
    from lens.runtime.command import dispatch

    service.UsageService()
    opened = []
    lookup_entered = threading.Event()
    release_lookup = threading.Event()
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        if url.endswith("/token"):
            return {"access_token": "cmd-access", "refresh_token": "cmd-refresh", "expires_in": 3600}
        if url.endswith(":loadCodeAssist"):
            lookup_entered.set()
            assert release_lookup.wait(timeout=5)
            return {"cloudaicompanionProject": {"id": "cmd-proj"}}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    # Case 1: Idle cancel via registered command -> in_flight is False.
    idle = oauth.start_login("agy", 1)
    idle_res = asyncio.run(dispatch("usage.cancel_sign_in", {
        "provider": "agy", "slot": 1, "login_id": idle["login_id"],
    }, None))
    assert idle_res.status == "cancelled" and idle_res.in_flight is False

    # Case 2: In-flight cancel via registered command -> in_flight is True.
    active = oauth.start_login("agy", 1)
    params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params, code="cmd-code") == 200
    worker = threading.Thread(target=oauth.finish_login, args=("agy", 1, active["login_id"]), daemon=True)
    worker.start()
    assert lookup_entered.wait(timeout=5)

    inflight_res = asyncio.run(dispatch("usage.cancel_sign_in", {
        "provider": "agy", "slot": 1, "login_id": active["login_id"],
    }, None))
    release_lookup.set()
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert inflight_res.status == "cancelled" and inflight_res.in_flight is True
    assert vault.load_credential("agy", 1) is None


def _hold_vault_writer(lock_acquired: threading.Event, release_after_s: float):
    conn = sqlite3.connect(vault._path(), timeout=20, isolation_level=None)
    try:
        conn.execute("BEGIN IMMEDIATE")
        lock_acquired.set()
        time.sleep(release_after_s)
    finally:
        conn.execute("ROLLBACK")
        conn.close()


def test_writer_wait_past_deadline_blocks_request_admission_and_preserves_prior_slot(monkeypatch):
    prior_gen = vault.replace_oauth("agy", 1, "prior-access", "prior-refresh", int(time.time()) + 3600, "prior-proj")
    opened = []
    calls = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)
    monkeypatch.setattr(oauth, "_request", lambda url, *a, **kw: calls.append(urlsplit(url).path) or {})

    started = oauth.start_login("agy", 1)
    flow = next(iter(oauth._flows.values()))
    if flow.timer:
        flow.timer.cancel()
    params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params, code="writer-admit-code") == 200

    # Hold the SQLite vault writer across the flow deadline so _reserve_request passes
    # its pre-wait check, waits on BEGIN IMMEDIATE, and wakes up AFTER deadline.
    locked = threading.Event()
    holder = threading.Thread(target=_hold_vault_writer, args=(locked, 0.25), daemon=True)
    holder.start()
    assert locked.wait(timeout=5)
    flow.deadline = time.monotonic() + 0.1

    result = oauth.finish_login("agy", 1, started["login_id"])
    holder.join(timeout=5)

    assert result["status"] == "failed"
    assert calls == []
    preserved = vault.load_credential("agy", 1)
    assert preserved is not None and preserved.generation == prior_gen and preserved.access_token == "prior-access"


def test_writer_wait_past_deadline_blocks_credential_publication_and_allows_fresh_login(monkeypatch):
    prior_gen = vault.replace_oauth("claude", 1, "prior-access", "prior-refresh", int(time.time()) + 3600, None)
    opened = []
    holder_ref = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    def fake_oauth_request(url, fields, *, json_body=False, token=None):
        if fields.get("code") == "contended-code":
            locked = threading.Event()
            holder = threading.Thread(target=_hold_vault_writer, args=(locked, 0.25), daemon=True)
            holder.start()
            assert locked.wait(timeout=5)
            holder_ref.append(holder)
            # Still valid BEFORE replace_oauth waits on BEGIN IMMEDIATE; expires DURING the writer wait.
            for flow in oauth._flows.values():
                flow.deadline = time.monotonic() + 0.1
            return {"access_token": "expired-after-wait", "refresh_token": "r-exp", "expires_in": 3600}
        return {"access_token": "fresh-access", "refresh_token": "fresh-refresh", "expires_in": 3600}

    monkeypatch.setattr(oauth, "_request", fake_oauth_request)

    started = oauth.start_login("claude", 1)
    for flow in oauth._flows.values():
        if flow.timer:
            flow.timer.cancel()
    params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(params, code="contended-code") == 200

    result = oauth.finish_login("claude", 1, started["login_id"])
    for holder in holder_ref:
        holder.join(timeout=5)

    assert result["status"] == "failed"
    preserved = vault.load_credential("claude", 1)
    assert preserved is not None and preserved.generation == prior_gen and preserved.access_token == "prior-access"

    # Uncontended fresh sign-in still succeeds normally.
    fresh = oauth.start_login("claude", 1)
    fresh_params = parse_qs(urlsplit(opened[-1]).query)
    assert _send_callback(fresh_params, code="fresh-code") == 200
    assert oauth.finish_login("claude", 1, fresh["login_id"]) == {"status": "connected"}
    updated = vault.load_credential("claude", 1)
    assert updated is not None and updated.generation != prior_gen and updated.access_token == "fresh-access"


@pytest.mark.parametrize(("scenario", "expected_step", "expected_detail"), [
    ("callback_denied", "callback_denied", "access_denied"),
    ("token_400", "token_exchange", "HTTP 400"),
    ("project_403", "project_lookup", "HTTP 403"),
    ("project_500", "project_lookup", "HTTP 500"),
    ("onboard_timeout", "project_onboard", "TimeoutError"),
    ("expired", "expired", "expired"),
])
def test_complete_sign_in_returns_sanitized_step_diagnostics_with_zero_secret_leakage(
    monkeypatch, caplog, scenario, expected_step, expected_detail,
):
    import asyncio
    from lens.domains.usage import service
    from lens.runtime.command import dispatch

    caplog.set_level(logging.WARNING)
    service.UsageService()
    opened = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)

    sentinels = (
        "SECRET_AUTH_CODE_999",
        "SECRET_ACCESS_TOK_888",
        "SECRET_REFRESH_TOK_777",
        "user-secret@example.invalid",
        "acct-secret-id-666",
    )

    class FakeResp:
        def __init__(self, status, body=b"{}"):
            self.status = status
            self._body = body
        def read(self, _limit=-1):
            return self._body

    class FakeHTTPS:
        def __init__(self, host, timeout=8, context=None):
            self.host = host
            self.path = ""
            self.headers = {}
        def set_debuglevel(self, _lvl):
            pass
        def request(self, method, path, body, headers):
            self.path = path
            self.headers = headers
        def getresponse(self):
            if self.path == "/token":
                if scenario == "token_400":
                    return FakeResp(400, f'{{"error":"invalid_grant","email":"{sentinels[3]}"}}'.encode())
                return FakeResp(200, json.dumps({
                    "access_token": sentinels[1], "refresh_token": sentinels[2], "expires_in": 3600,
                }).encode())
            if self.path.endswith(":loadCodeAssist"):
                assert self.headers.get("User-Agent", "").startswith("antigravity/hub/")
                if scenario == "project_403":
                    return FakeResp(403, f'{{"error":"forbidden","account":"{sentinels[4]}"}}'.encode())
                if scenario == "project_500":
                    return FakeResp(500, b'{"error":"internal"}')
                return FakeResp(200, b'{"allowedTiers":[{"id":"free-tier","isDefault":true}]}')
            if self.path.endswith(":onboardUser"):
                assert self.headers.get("User-Agent", "").startswith("antigravity/hub/")
                assert self.headers.get("X-Goog-Api-Client") == "gl-node/22.21.1"
                raise TimeoutError(f"timed out for {sentinels[1]}")
            return FakeResp(404, b"{}")
        def close(self):
            pass

    import json
    monkeypatch.setattr(oauth.http.client, "HTTPSConnection", FakeHTTPS)

    started = oauth.start_login("agy", 1)
    params = parse_qs(urlsplit(opened[-1]).query)

    if scenario == "expired":
        oauth.cancel_login("agy", 1, started["login_id"])
    elif scenario == "callback_denied":
        assert _send_callback(params, error="access_denied") == 200
    else:
        assert _send_callback(params, code=sentinels[0]) == 200

    res = asyncio.run(dispatch("usage.complete_sign_in", {
        "provider": "agy", "slot": 1, "login_id": started["login_id"],
    }, None))

    expected_status = "expired" if scenario == "expired" else "failed"
    assert res.status == expected_status
    assert res.step == expected_step
    assert res.detail == expected_detail

    # Verify zero secret/token/code/email/account_id leakage in returned diagnostics and logs.
    combined = f"{res.model_dump_json()} {caplog.text}"
    for secret in sentinels:
        assert secret not in combined
    assert expected_step in caplog.text


def test_agy_string_cloudaicompanion_project_and_lazy_backfill_on_fresh_credential(monkeypatch):
    # 1. Existing saved agy credential with missing project_id lazily backfills via loadCodeAssist.
    stamp = vault.replace_oauth("agy", 1, "saved-agy-access", "saved-agy-refresh", int(time.time()) + 3600, None)
    calls = []

    def fake_request(url, fields, *, json_body=False, token=None):
        calls.append((url, dict(fields), json_body, token))
        if url.endswith(":loadCodeAssist"):
            return {"cloudaicompanionProject": "string-proj-7"}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake_request)
    refreshed = oauth.fresh_credential("agy", 1)
    assert refreshed is not None
    assert refreshed.generation == stamp
    assert refreshed.project_id == "string-proj-7"
    assert vault.load_credential("agy", 1).project_id == "string-proj-7"
    assert len(calls) == 1 and calls[0][0].endswith(":loadCodeAssist")

    # 2. Second call does NOT re-query loadCodeAssist once project_id is persisted.
    again = oauth.fresh_credential("agy", 1)
    assert again.project_id == "string-proj-7"
    assert len(calls) == 1


def test_project_failure_must_not_lose_rotated_refresh(monkeypatch):
    generation = vault.replace_oauth("agy", 1, "fake-old-a", "fake-old-r", 1, None)

    def fake(url, *args, **kwargs):
        if url == oauth._TOKEN["agy"]:
            return dict(access_token="fake-new-a", refresh_token="fake-new-r", expires_in=3600)
        assert url == oauth._PROJECT
        raise oauth.LoginError("Synthetic discovery failure.")

    monkeypatch.setattr(oauth, "_request", fake)
    with pytest.raises(oauth.LoginError):
        oauth.fresh_credential("agy", 1)
    saved = vault.load_credential("agy", 1)
    assert saved is not None
    assert saved.generation == generation
    assert saved.access_token == "fake-new-a"
    assert saved.refresh_token == "fake-new-r"


@pytest.mark.parametrize("intervening", ["logout", "relink"])
def test_project_backfill_does_not_hold_vault_writer_and_refuses_stale_write(monkeypatch, intervening):
    old_gen = vault.replace_oauth("agy", 1, "old-access", "old-refresh", int(time.time()) + 3600, None)
    entered = threading.Event()
    release = threading.Event()

    def fake(url, *args, **kwargs):
        assert url == oauth._PROJECT
        entered.set()
        assert release.wait(timeout=5)
        return {"cloudaicompanionProject": "stale-proj"}

    monkeypatch.setattr(oauth, "_request", fake)
    errors = []

    def run_backfill():
        try:
            oauth.fresh_credential("agy", 1)
        except Exception as exc:
            errors.append(exc)

    worker = threading.Thread(target=run_backfill, daemon=True)
    worker.start()
    assert entered.wait(timeout=5)

    # Vault writer MUST NOT be held during project discovery: logout/relink completes immediately!
    new_gen = None
    if intervening == "logout":
        vault.disconnect("agy", 1)
    else:
        new_gen = vault.replace_oauth("agy", 1, "new-access", "new-refresh", int(time.time()) + 3600, "new-proj")
    release.set()
    worker.join(timeout=5)
    assert not worker.is_alive()
    assert errors and isinstance(errors[0], oauth.LoginError)

    current = vault.load_credential("agy", 1)
    if intervening == "logout":
        assert current is None
    else:
        assert current is not None and current.generation == new_gen and current.project_id == "new-proj"


@pytest.mark.parametrize("replace", [False, True], ids=["disconnect", "replace"])
@pytest.mark.parametrize("boundary", ["lookup", "poll"])
def test_project_backfill_fences_each_outbound_onboard_request_against_retirement(monkeypatch, replace, boundary):
    vault.replace_oauth("agy", 1, "old-access", "old-refresh", int(time.time()) + 3600, None)
    calls = []
    retired_at = None

    def retire():
        if replace:
            vault.replace_oauth("agy", 1, "new-access", "new-refresh", int(time.time()) + 3600, "new-proj")
        else:
            vault.disconnect("agy", 1)

    def fake(url, *args, **kwargs):
        nonlocal retired_at
        calls.append(url)
        if url == oauth._PROJECT:
            if boundary == "lookup":
                retire()
                retired_at = len(calls)
            return {"allowedTiers": [{"id": "free-tier", "isDefault": True}]}
        if url == oauth._ONBOARD:
            if boundary == "poll" and retired_at is None:
                retire()
                retired_at = len(calls)
            return {"done": False}
        raise AssertionError(f"Unexpected URL {url}")

    monkeypatch.setattr(oauth, "_request", fake)
    with pytest.raises(oauth.LoginError):
        oauth.fresh_credential("agy", 1)

    assert retired_at is not None
    # Zero additional outbound requests after the account was disconnected or replaced.
    assert len(calls) == retired_at
    saved = vault.load_credential("agy", 1)
    if replace:
        assert saved is not None and saved.project_id == "new-proj"
    else:
        assert saved is None







