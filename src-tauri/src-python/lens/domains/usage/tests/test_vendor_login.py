import base64
import hashlib
import http.client
import json
import os
import socket
import stat
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import parse_qs, urlencode, urlsplit

import pytest

from lens.domains.usage import credential_store as vault, oauth


@pytest.fixture(autouse=True)
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    for name in ("CLAUDE", "CODEX", "AGY"):
        monkeypatch.setenv(f"LENS_{name}_OAUTH_CLIENT_ID", "fixture-client")
    monkeypatch.setenv("LENS_AGY_OAUTH_CLIENT_SECRET", "fixture-registration")
    monkeypatch.setattr(oauth, "_bind_port", lambda provider: 0)


def test_private_slot_store_isolated_and_rotation_invalidates_generation(tmp_path):
    first = vault.save_api_key("glm", 2, "fixture-secret")
    current = vault.load_credential("glm", 2)
    assert current.access_token == "fixture-secret"
    assert current.generation == first
    assert "fixture-secret" not in repr(current)
    assert vault.load_credential("opencode-go", 2) is None
    assert vault.generation("glm", 2) != vault.save_api_key("glm", 2, "fixture-secret")
    assert stat.S_IMODE(vault._path().stat().st_mode) == 0o600
    assert stat.S_IMODE(vault._path().parent.stat().st_mode) == 0o700
    vault.disconnect("glm", 2)
    assert vault.load_credential("glm", 2) is None


def request_callback(params, code="synthetic", state=None):
    redirect = urlsplit(params["redirect_uri"][0])
    client = http_connection(redirect.port)
    # The default test launcher deliberately disables even loopback routing.
    # Exercise the identical HTTP handler over a socket pair in that mode.
    peer = None
    if os.environ.get("LENS_PYTEST_NETWORK_MODE") != "loopback":
        client.sock, peer = socket.socketpair()
    try:
        client.request("GET", redirect.path + "?" + urlencode({
            "code": code, "state": params["state"][0] if state is None else state,
        }), headers={"Host": redirect.netloc})
        if peer:
            server = next(f.server for f in oauth._flows.values() if f.state == params["state"][0])
            with peer:
                oauth._Handler(peer, ("127.0.0.1", 1), server)
        response = client.getresponse()
        assert code.encode() not in response.read()
        return response.status
    finally:
        client.close()


def http_connection(port):
    return http.client.HTTPConnection("127.0.0.1", port, timeout=2)


def test_start_binds_login_pkce_slot_and_state_before_opening_browser(monkeypatch):
    urls = []
    calls = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: urls.append(url) or True)
    def vendor(url, fields, **kwargs):
        calls.append((url, dict(fields)))
        return {"access_token": "access", "refresh_token": "refresh", "expires_in": 3600}
    monkeypatch.setattr(oauth, "_request", vendor)
    start = oauth.start_login("claude", 2)
    assert start["status"] == "pending"
    params = parse_qs(urlsplit(urls[0]).query)
    assert urlsplit(urls[0]).hostname == "claude.ai"
    assert params["code_challenge_method"] == ["S256"]
    assert request_callback(params, state="wrong") == 400
    assert not calls
    assert request_callback(params) == 200
    assert oauth.finish_login("claude", 2, start["login_id"])["status"] == "connected"
    expected = base64.urlsafe_b64encode(hashlib.sha256(calls[0][1]["code_verifier"].encode()).digest()).decode().rstrip("=")
    assert params["code_challenge"] == [expected]
    assert calls[0][0] == "https://platform.claude.com/v1/oauth/token"
    assert calls[0][1]["state"] == params["state"][0]
    assert vault.load_credential("claude", 1) is None
    assert vault.load_credential("claude", 2).access_token == "access"


def test_google_discovery_uses_vendor_project_and_keeps_registration_secret_off_browser(monkeypatch):
    urls, requests = [], []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: urls.append(url) or True)
    def vendor(url, fields, **kwargs):
        requests.append((url, fields, kwargs))
        if url.endswith("/token"):
            return {"access_token": "access", "refresh_token": "refresh", "expires_in": 3600}
        return {"cloudaicompanionProject": {"id": "project-123"}}
    monkeypatch.setattr(oauth, "_request", vendor)
    start = oauth.start_login("agy", 1)
    assert "fixture-registration" not in urls[0]
    assert request_callback(parse_qs(urlsplit(urls[0]).query)) == 200
    assert oauth.finish_login("agy", 1, start["login_id"])["status"] == "connected"
    assert vault.load_credential("agy", 1).project_id == "project-123"
    assert requests[0][0] == "https://oauth2.googleapis.com/token"
    assert requests[0][1]["client_secret"] == "fixture-registration"
    assert requests[1][0].endswith("googleapis.com/v1internal:loadCodeAssist")


def test_missing_registration_does_not_open_browser(monkeypatch):
    monkeypatch.delenv("LENS_AGY_OAUTH_CLIENT_ID")
    monkeypatch.setitem(oauth._DEFAULT_CLIENT, "agy", ("", ""))
    monkeypatch.setattr(oauth.webbrowser, "open", lambda *_: pytest.fail("Unexpected browser launch"))
    with pytest.raises(ValueError, match="registration"):
        oauth.start_login("agy", 1)


def test_refresh_rotates_once_in_parallel_and_preserves_generation(monkeypatch):
    old = vault.replace_oauth("claude", 1, "old-token", "refresh-1", 1, None)
    calls = []
    def refresh(url, data, **kwargs):
        calls.append(data["refresh_token"])
        time.sleep(.02)
        return {"access_token": "fresh-token", "refresh_token": "refresh-2", "expires_in": 3600}
    monkeypatch.setattr(oauth, "_request", refresh)
    with ThreadPoolExecutor(3) as pool:
        creds = list(pool.map(lambda _: oauth.fresh_credential("claude", 1), range(3)))
    assert calls == ["refresh-1"]
    assert all(c.generation == old and c.refresh_token == "refresh-2" for c in creds)


def test_disconnect_prevents_pending_callback_from_reconnecting(monkeypatch):
    urls = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: urls.append(url) or True)
    monkeypatch.setattr(oauth, "_request", lambda *_args, **_kwargs: {"access_token": "new", "refresh_token": "r", "expires_in": 3600})
    start = oauth.start_login("claude", 1)
    vault.disconnect("claude", 1)
    assert request_callback(parse_qs(urlsplit(urls[0]).query)) == 200
    assert oauth.finish_login("claude", 1, start["login_id"])["status"] != "connected"
    assert vault.load_credential("claude", 1) is None

def test_codex_uses_native_login_only_in_fresh_lens_owned_home(tmp_path, monkeypatch):
    monkeypatch.delenv("LENS_CODEX_OAUTH_CLIENT_ID")
    monkeypatch.setenv("CODEX_HOME", "/existing-account")
    monkeypatch.setenv("OPENAI_API_KEY", "must-not-forward")
    monkeypatch.setattr(oauth.shutil, "which", lambda _: "/fake/codex")
    claims = {"exp": int(time.time()) + 3600, "https://api.openai.com/auth": {"chatgpt_account_id": "fixture-account"}}
    jwt = "a." + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=") + ".b"
    launch = []
    class Child:
        def poll(self): return 0
        def wait(self, timeout=None): return 0
    def spawn(args, *, env, cwd, **kwargs):
        from pathlib import Path
        home = Path(env["CODEX_HOME"])
        assert home.is_relative_to(tmp_path)
        assert not (home / "auth.json").exists()
        assert "OPENAI_API_KEY" not in env
        assert "login" in args
        assert 'cli_auth_credentials_store="file"' in args
        (home / "auth.json").write_text(json.dumps({"auth_mode":"chatgpt", "tokens":{
            "access_token":jwt, "refresh_token":"fixture-refresh","id_token":jwt,"account_id":"fixture-account"}}))
        launch.append(home)
        return Child()
    monkeypatch.setattr(oauth.subprocess, "Popen", spawn)
    started = oauth.start_login("codex", 3)
    assert oauth.finish_login("codex", 3, started["login_id"])["status"] == "connected"
    retained = vault.load_credential("codex", 3)
    assert retained.account_id == "fixture-account"
    assert json.loads(retained.native)["last_refresh"]
    assert not launch[0].exists()


def test_stale_ui_cannot_cancel_or_finish_replacement_flow(monkeypatch):
    monkeypatch.setattr(oauth.webbrowser, "open", lambda *_: True)
    first = oauth.start_login("claude", 1)
    second = oauth.start_login("claude", 1)
    assert first["login_id"] != second["login_id"]
    assert oauth.finish_login("claude", 1, first["login_id"])["status"] == "expired"
    oauth.cancel_login("claude", 1, first["login_id"])
    assert oauth.finish_login("claude", 1, second["login_id"])["status"] == "pending"
    oauth.cancel_login("claude", 1, second["login_id"])


def test_native_codex_refresh_cannot_replace_the_authorized_account(monkeypatch):
    def bundle(account, expiry):
        auth = {"https://api.openai.com/auth": {"chatgpt_account_id": account}, "exp": expiry}
        token = "x." + base64.urlsafe_b64encode(json.dumps(auth).encode()).decode().rstrip("=") + ".y"
        return {"auth_mode":"chatgpt","tokens":{
            "id_token":token,"access_token":token,"refresh_token":"native-refresh","account_id":account}}
    first = bundle("first-account", 1)
    stamp = vault.replace_oauth("codex", 1, first["tokens"]["access_token"], "native-refresh", 1, None, native=first)
    async def pretend_native_refresh(folder):
        assert json.loads((folder / "auth.json").read_text()) == first
        (folder / "auth.json").write_text(json.dumps(bundle("different-account", int(time.time()) + 3600)))
    monkeypatch.setattr(oauth, "_refresh_codex_account", pretend_native_refresh)
    with pytest.raises(oauth.LoginError):
        oauth.fresh_credential("codex", 1)
    old = vault.load_credential("codex", 1)
    assert old.account_id == "first-account" and old.generation == stamp


def test_token_transport_never_follows_a_redirect_or_echoes_vendor_body(monkeypatch):
    visited = []
    class Redirect:
        status = 302
        def read(self, *_): pytest.fail("Should not read redirect body")
    class Transport:
        def __init__(self, host, **kwargs):
            visited.append(host)
        def set_debuglevel(self, level):
            assert level == 0
        def request(self, *args): pass
        def getresponse(self): return Redirect()
        def close(self): pass
    monkeypatch.setattr(oauth.http.client, "HTTPSConnection", Transport)
    with pytest.raises(oauth.LoginError, match="destination"):
        oauth._request("https://invalid.example/token", {"refresh_token":"fixture"})
    with pytest.raises(oauth.LoginError, match="vendor"):
        oauth._request("https://oauth2.googleapis.com/token", {"refresh_token":"fixture"})
    assert visited == ["oauth2.googleapis.com"]

def test_codex_refresh_with_unchanged_expired_native_file_requires_reauth(monkeypatch):
    jwt = "x." + base64.urlsafe_b64encode(json.dumps({"exp": 1}).encode()).decode().rstrip("=") + ".y"
    doc = {"auth_mode":"chatgpt", "last_refresh":"2000-01-01T00:00:00Z", "tokens":{
        "access_token":jwt,"id_token":jwt,"account_id":"test-account","refresh_token":"old-refresh"}}
    stamp = vault.replace_oauth("codex", 1, jwt, "old-refresh", 1, None, native=doc)
    async def unchanged(folder):
        assert json.loads((folder / "auth.json").read_text()) == doc
    # A successful account/read response can accompany a failed refresh.
    monkeypatch.setattr(oauth, "_refresh_codex_account", unchanged)
    with pytest.raises(oauth.LoginError):
        oauth.fresh_credential("codex", 1)
    assert vault.generation("codex", 1) == stamp
