"""Authorize, redirect, redeem, refresh and read quota against a synthetic TLS server in a loopback-only namespace."""
from __future__ import annotations

import base64
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import secrets
import socket
import ssl
import subprocess
import threading
from urllib.parse import parse_qsl, urlencode, urlsplit

import pytest

from lens.domains.usage import credential_store, oauth, vendor_quota

pytestmark = pytest.mark.skipif(
    os.environ.get("LENS_PYTEST_NETWORK_MODE") != "loopback",
    reason="Use LENS_TEST_NETWORK=loopback scripts/test-python to exercise real OAuth sockets.",
)

HOST = "lens-oauth-fixture.invalid"
CLAUDE_DEFAULT_CLIENT = "9d1c250a-e61b-44d9-88ed-5944d1962f5e"
AGY_DEFAULT_CLIENT = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
ACCESS = "synthetic-access"
ACCESS_REFRESHED = "synthetic-access-refreshed"


class AuthorizationServer(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, data):
        payload = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def do_GET(self):
        route = urlsplit(self.path)
        if route.path == "/usage":
            if self.headers.get("Authorization") != "Bearer " + ACCESS_REFRESHED:
                self.reply(401, {})
                return
            self.server.events.append("quota")
            self.reply(200, {"seven_day": {"utilization": 30.0, "resets_at": "2026-12-01T00:00:00Z"}})
            return

        params = dict(parse_qsl(route.query))
        provider = self.server.provider
        expected_client = CLAUDE_DEFAULT_CLIENT if provider == "claude" else AGY_DEFAULT_CLIENT
        expected_callback = "/callback" if provider == "claude" else "/oauth-callback"
        redirect = urlsplit(params.get("redirect_uri", ""))
        if not (
            route.path == "/authorize" and params.get("client_id") == expected_client
            and "client_secret" not in params and "code_verifier" not in params
            and params.get("response_type") == "code" and params.get("code_challenge_method") == "S256"
            and params.get("state") and params.get("code_challenge")
            and redirect.hostname == "localhost" and redirect.scheme == "http"
            and redirect.path == expected_callback
        ):
            self.reply(400, {"error": "invalid_request"})
            return
        self.server.grant = dict(params, code=secrets.token_urlsafe(20))
        self.send_response(302)
        if self.server.deny:
            query = urlencode({"error": "access_denied", "state": params["state"]})
        else:
            query = urlencode({"code": self.server.grant["code"], "state": params["state"]})
        self.send_header("Location", params["redirect_uri"] + "?" + query)
        self.end_headers()

    def do_POST(self):
        grant = self.server.grant
        provider = self.server.provider
        expected_client = CLAUDE_DEFAULT_CLIENT if provider == "claude" else AGY_DEFAULT_CLIENT
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/project":
            if (provider != "agy" or self.headers.get("Authorization") != "Bearer " + ACCESS
                    or json.loads(body) != {"metadata": {"ideType": "ANTIGRAVITY"}}):
                self.reply(403, {})
                return
            self.server.events.append("project")
            self.reply(200, {"cloudaicompanionProject": {"id": "fixture-project"}})
            return
        if self.path == "/agy-quota":
            if (provider != "agy" or self.headers.get("Authorization") != "Bearer " + ACCESS_REFRESHED
                    or json.loads(body) != {"project": "fixture-project"}):
                self.reply(401, {})
                return
            self.server.events.append("quota")
            self.reply(200, {
                "groups": [{
                    "displayName": "Gemini Models",
                    "buckets": [{"remainingFraction": 0.75, "window": "5h", "resetTime": "2026-12-01T00:00:00Z"}],
                }]
            })
            return
        if self.path != "/token":
            self.reply(400, {"error": "invalid_grant"})
            return
        content_type = self.headers.get_content_type()
        fields = json.loads(body) if content_type == "application/json" else dict(parse_qsl(body.decode()))
        if fields.get("grant_type") == "refresh_token":
            provider_ok = (
                content_type == "application/json" and bool(fields.get("scope"))
                if provider == "claude" else
                content_type == "application/x-www-form-urlencoded"
                and fields.get("client_secret", "").startswith("GOCSPX-")
            )
            if not (provider_ok and fields.get("client_id") == expected_client
                    and fields.get("refresh_token") == "fixture-refresh"):
                self.server.events.append("refresh-rejected")
                self.reply(400, {"error": "invalid_grant"})
                return
            self.server.events.append("refresh")
            self.reply(200, {"access_token": ACCESS_REFRESHED, "refresh_token": "fixture-refresh-2", "expires_in": 3600})
            return

        if not grant:
            self.reply(400, {"error": "invalid_grant"})
            return
        digest = hashlib.sha256(fields.get("code_verifier", "").encode()).digest()
        challenge = base64.urlsafe_b64encode(digest).decode().rstrip("=")
        provider_fields_ok = (
            content_type == "application/json" and fields.get("state") == grant["state"]
            if provider == "claude" else
            content_type == "application/x-www-form-urlencoded"
            and fields.get("client_secret", "").startswith("GOCSPX-")
        )
        if not (provider_fields_ok and fields.get("client_id") == expected_client
                and fields.get("code") == grant["code"] and fields.get("grant_type") == "authorization_code"
                and fields.get("redirect_uri") == grant["redirect_uri"] and challenge == grant["code_challenge"]):
            self.server.events.append("rejected")
            self.reply(400, {"error": "invalid_grant"})
            return
        self.server.grant = None  # The authorization code is single use.
        self.server.events.append("token")
        self.reply(200, {"access_token": ACCESS, "refresh_token": "fixture-refresh", "expires_in": 3600})


@pytest.fixture(scope="module")
def local_tls(tmp_path_factory):
    folder = tmp_path_factory.mktemp("oauth-test-ca")
    cert, key = folder / "fixture.pem", folder / "fixture.key"
    subprocess.run([
        "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
        "-subj", "/CN=" + HOST, "-addext", "subjectAltName=DNS:" + HOST,
        "-keyout", str(key), "-out", str(cert),
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    return cert, context


@pytest.fixture
def local_vendor(tmp_path, local_tls, monkeypatch):
    cert, tls = local_tls
    monkeypatch.setenv("SSL_CERT_FILE", str(cert))
    monkeypatch.setenv("LENS_DATA_HOME", str(tmp_path))
    monkeypatch.setattr(oauth, "_bind_port", lambda _: 0)
    monkeypatch.setattr(oauth, "_PROJECT", f"https://{HOST}/project")
    for name in ("CLAUDE", "AGY"):
        monkeypatch.delenv(f"LENS_{name}_OAUTH_CLIENT_ID", raising=False)
        monkeypatch.delenv(f"LENS_{name}_OAUTH_CLIENT_SECRET", raising=False)
    for provider in ("claude", "agy"):
        monkeypatch.setitem(oauth._AUTHORIZE, provider, f"https://{HOST}/authorize")
        monkeypatch.setitem(oauth._TOKEN, provider, f"https://{HOST}/token")

    claude_usage = f"https://{HOST}/usage"
    agy_usage = f"https://{HOST}/agy-quota"
    monkeypatch.setattr(vendor_quota, "_CLAUDE", claude_usage)
    monkeypatch.setattr(vendor_quota, "_AGY", agy_usage)
    monkeypatch.setitem(vendor_quota._URLS, "claude", claude_usage)
    monkeypatch.setitem(vendor_quota._URLS, "agy", agy_usage)
    monkeypatch.setattr(vendor_quota, "_READ_ENDPOINTS", vendor_quota._READ_ENDPOINTS | {claude_usage})
    monkeypatch.setattr(vendor_quota, "_WRITE_ENDPOINTS", vendor_quota._WRITE_ENDPOINTS | {agy_usage})

    with ThreadingHTTPServer(("127.0.0.1", 0), AuthorizationServer) as server:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        server.grant = None
        server.deny = False
        server.events = []
        connect = socket.create_connection

        def connect_locally(address, *args, **kwargs):
            host, port = address
            if host == HOST and port == 443:
                address = ("127.0.0.1", server.server_port)
            elif host != "localhost":
                raise AssertionError("Unexpected OAuth destination")
            return connect(address, *args, **kwargs)

        monkeypatch.setattr(socket, "create_connection", connect_locally)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def browser_get(url):
    destination = urlsplit(url)
    target = destination.path + "?" + destination.query
    if destination.scheme == "https" and destination.hostname == HOST:
        client = http.client.HTTPSConnection(HOST, timeout=3)
    else:
        assert destination.scheme == "http" and destination.hostname == "localhost"
        client = http.client.HTTPConnection("localhost", destination.port, timeout=3)
    try:
        client.request("GET", target)
        result = client.getresponse()
        return result.status, result.getheader("Location")
    finally:
        client.close()


@pytest.mark.parametrize(("provider", "wrong_challenge"), [("claude", False), ("agy", False), ("agy", True)])
def test_browser_callback_token_refresh_and_quota_zero_env(local_vendor, monkeypatch, provider, wrong_challenge):
    local_vendor.provider = provider
    opened = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)
    started = oauth.start_login(provider, 2)
    login_id = started["login_id"]
    try:
        assert started["status"] == "pending" and len(opened) == 1
        status, callback = browser_get(opened[0])
        assert status == 302
        grant = local_vendor.grant
        # An unrelated browser navigation cannot complete the pending grant.
        wrong_state = urlencode({"code": grant["code"], "state": "other-session"})
        assert browser_get(grant["redirect_uri"] + "?" + wrong_state)[0] == 400
        assert oauth.finish_login(provider, 2, login_id)["status"] == "pending"
        assert not local_vendor.events
        if wrong_challenge:
            grant["code_challenge"] = "different-request"
        assert browser_get(callback)[0] == 200
        result = oauth.finish_login(provider, 2, login_id)
        saved = credential_store.load_credential(provider, 2)
        if wrong_challenge:
            assert result["status"] == "failed" and saved is None
            assert local_vendor.events == ["rejected"]
        else:
            assert result == {"status": "connected"}
            assert saved.access_token == ACCESS and saved.refresh_token == "fixture-refresh"
            assert saved.project_id == ("fixture-project" if provider == "agy" else None)
            assert local_vendor.events == (["token", "project"] if provider == "agy" else ["token"])

            # Force expiry, rotate over real TLS, and feed into vendor_quota.read_quota over real TLS
            with credential_store.transaction() as db:
                db.execute("UPDATE credentials SET expires_at=1 WHERE provider=? AND slot=2", (provider,))
            refreshed = oauth.fresh_credential(provider, 2)
            assert refreshed.access_token == ACCESS_REFRESHED and refreshed.refresh_token == "fixture-refresh-2"
            reading = vendor_quota.read_quota(provider, refreshed)
            assert reading.auth_state == "ok" and len(reading.windows) == 1
            assert local_vendor.events[-2:] == ["refresh", "quota"]
        assert credential_store.load_credential(provider, 1) is None
    finally:
        oauth.cancel_login(provider, 2, login_id)


@pytest.mark.parametrize("provider", ["claude", "agy"])
def test_denied_callback_over_loopback(local_vendor, monkeypatch, provider):
    local_vendor.provider = provider
    local_vendor.deny = True
    opened = []
    monkeypatch.setattr(oauth.webbrowser, "open", lambda url: opened.append(url) or True)
    started = oauth.start_login(provider, 1)
    login_id = started["login_id"]
    try:
        status, callback = browser_get(opened[0])
        assert status == 302
        assert browser_get(callback)[0] == 200
        result = oauth.finish_login(provider, 1, login_id)
        assert result["status"] == "failed"
        assert credential_store.load_credential(provider, 1) is None
        assert not local_vendor.events
    finally:
        oauth.cancel_login(provider, 1, login_id)
