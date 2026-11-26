"""User-initiated desktop sign-in for a single Lens-owned usage account."""
from __future__ import annotations

import asyncio
import base64
import contextlib
from datetime import datetime, timezone
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import logging
import os
from pathlib import Path
import re
import secrets
import shutil
import ssl
import subprocess
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlencode, urlsplit
import webbrowser

from . import credential_store as vault

# Public installed-app registrations matching CLIProxyAPI rev 38fe929. Env vars
# override these defaults for custom deployments and synthetic test servers.
# The native Codex CLI owns its browser consent, listeners, and client ID.
_AUTHORIZE = {"claude": "https://claude.ai/oauth/authorize", "agy": "https://accounts.google.com/o/oauth2/v2/auth"}
_TOKEN = {"claude": "https://platform.claude.com/v1/oauth/token", "agy": "https://oauth2.googleapis.com/token"}
_PROJECT = "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist"
_ONBOARD = "https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser"
_DEFAULT_CLIENT = {
    "claude": ("9d1c250a-e61b-44d9-88ed-5944d1962f5e", ""),
    "agy": (
        "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com",
        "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",
    ),
}
_CLAUDE_REFRESH_SCOPE = "user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload"
_SCOPE = {
    "claude": "org:create_api_key " + _CLAUDE_REFRESH_SCOPE,
    "agy": " ".join((
        "https://www.googleapis.com/auth/cloud-platform",
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/userinfo.profile",
        "https://www.googleapis.com/auth/aicode",
        "https://www.googleapis.com/auth/cclog",
        "https://www.googleapis.com/auth/experimentsandconfigs",
    )),
}
_REFRESH_SCOPE = {"claude": _CLAUDE_REFRESH_SCOPE}
_PATH = {"claude": "/callback", "agy": "/oauth-callback"}
_LIMIT = 256 * 1024
_SECRET_LIMIT = 64 * 1024
_TTL = 300
_ONBOARD_POLL_DELAY = 2.0
_ONBOARD_MAX_ATTEMPTS = 5
_AGY_VERSION = "2.35.1"
_AGY_UA = "antigravity/hub/2.35.1 (aidev_client; os_type=darwin; arch=arm64; cl=1029194470)"
_AGY_ONBOARD_UA = _AGY_UA + " google-api-nodejs-client/10.3.0"
_AGY_GOOG_API_CLIENT = "gl-node/22.21.1"
_SAFE_DETAIL = re.compile(r"^[A-Za-z0-9 _.:-]{1,64}$")
_lock = threading.RLock()
_flows = {}
logger = logging.getLogger(__name__)


class LoginError(ValueError):
    """Safe for the account UI, including on malformed vendor responses."""

    def __init__(self, message: str, *, step: str | None = None, detail: str | None = None):
        super().__init__(message)
        self.step = step
        self.detail = detail


class MissingRegistration(LoginError):
    """This deployment has no vendor-authorized Lens client configured."""


class AuthorizationRejected(LoginError):
    """The vendor explicitly rejected the token grant."""


def _safe_detail(value: str | None, fallback: str = "error") -> str:
    if isinstance(value, str) and _SAFE_DETAIL.fullmatch(value):
        return value
    return fallback


def _bind_port(provider):
    return {"claude": 54545, "agy": 51121}[provider]


def _registration(provider):
    default_client, default_secret = _DEFAULT_CLIENT.get(provider, ("", ""))
    client = os.environ.get(f"LENS_{provider.upper()}_OAUTH_CLIENT_ID", "").strip()
    secret = os.environ.get(f"LENS_{provider.upper()}_OAUTH_CLIENT_SECRET", "").strip()
    if client:
        return client, secret
    if default_client:
        return default_client, secret or default_secret
    raise MissingRegistration("A vendor-authorized Lens OAuth client registration is required.")


def _request(url, fields, *, json_body=False, token=None):
    if url not in {*_TOKEN.values(), _PROJECT, _ONBOARD} or (token is not None) != (url in (_PROJECT, _ONBOARD)):
        raise LoginError("Invalid OAuth destination.", detail="invalid_destination")
    target = urlsplit(url)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.load_default_certs()
    timeout = 30 if url == _ONBOARD else 15
    client = http.client.HTTPSConnection(target.hostname, timeout=timeout, context=context)
    client.set_debuglevel(0)
    headers = {"Accept": "application/json", "Content-Type": "application/json" if json_body else "application/x-www-form-urlencoded"}
    if token is not None:
        headers["Authorization"] = "Bearer " + token
    if url == _PROJECT:
        headers["User-Agent"] = _AGY_UA
    elif url == _ONBOARD:
        headers["Accept"] = "*/*"
        headers["User-Agent"] = _AGY_ONBOARD_UA
        headers["X-Goog-Api-Client"] = _AGY_GOOG_API_CLIENT
    try:
        payload = json.dumps(fields) if json_body else urlencode(fields)
        client.request("POST", target.path, payload.encode(), headers)
        response = client.getresponse()
        if response.status in (400, 401, 403):
            raise AuthorizationRejected("Vendor authorization was refused.", detail=f"HTTP {response.status}")
        if response.status != 200:
            raise LoginError("The vendor could not complete authorization.", detail=f"HTTP {response.status}")
        body = response.read(_LIMIT + 1)
        if len(body) <= _LIMIT:
            value = json.loads(body)
            if isinstance(value, dict):
                return value
        raise LoginError("The vendor could not complete authorization.", detail="invalid_response")
    except (OSError, ValueError, http.client.HTTPException, RecursionError) as error:
        if isinstance(error, LoginError):
            raise
        raise LoginError("The vendor could not complete authorization.", detail=type(error).__name__) from None
    finally:
        client.close()


def _secret(value):
    if (not isinstance(value, str) or not 0 < len(value) <= _SECRET_LIMIT
            or not value.isascii() or not all(32 < ord(c) < 127 for c in value)):
        raise LoginError("The vendor returned an invalid credential.")
    return value


def _tokens(answer, prior_refresh=None):
    access = _secret(answer.get("access_token"))
    refresh = _secret(answer.get("refresh_token") or prior_refresh)
    lifetime = answer.get("expires_in")
    if type(lifetime) is not int or not 0 < lifetime <= 366 * 86400:
        raise LoginError("The vendor returned an invalid token expiry.")
    return access, refresh, int(time.time()) + lifetime


def _extract_project(reply):
    if not isinstance(reply, dict):
        return None
    for field in ("cloudaicompanionProject", "projectId", "project"):
        project = reply.get(field)
        if isinstance(project, dict):
            project = project.get("id")
        if isinstance(project, str):
            trimmed = project.strip()
            if re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", trimmed):
                return trimmed
    return None


def _default_tier(reply):
    tiers = reply.get("allowedTiers") if isinstance(reply, dict) else None
    if isinstance(tiers, list):
        for tier in tiers:
            if isinstance(tier, dict) and tier.get("isDefault") is True:
                tier_id = tier.get("id")
                if isinstance(tier_id, str) and tier_id.strip():
                    return tier_id.strip()
    current = reply.get("currentTier") if isinstance(reply, dict) else None
    if isinstance(current, dict):
        tier_id = current.get("id")
        if isinstance(tier_id, str) and tier_id.strip():
            return tier_id.strip()
    return "free-tier"


@contextlib.contextmanager
def _reserve_request(key, flow):
    # Serialize request admission with retirement/expiry under _lock so every
    # vendor call is either prevented before start or truthfully reported as
    # in_flight on cancellation. Recheck deadline after acquiring the vault writer.
    with _lock:
        if (flow.closed or _flows.get(key) is not flow
                or time.monotonic() >= flow.deadline
                or not vault.attempt_active(flow.provider, flow.slot, flow.attempt, deadline=flow.deadline)
                or time.monotonic() >= flow.deadline):
            raise LoginError("Sign-in has been superseded.")
        flow.inflight += 1
    try:
        yield
    finally:
        with _lock:
            flow.inflight -= 1


def _publish_oauth(key, flow, access, refresh, expires, project, *, native=None):
    with _lock:
        if flow.closed or _flows.get(key) is not flow or time.monotonic() >= flow.deadline:
            raise LoginError("Sign-in has expired.")
        vault.replace_oauth(
            flow.provider, flow.slot, access, refresh, expires, project,
            attempt=flow.attempt, native=native, deadline=flow.deadline,
        )


def _onboard_project(access, tier_id, *, key, flow):
    body = {
        "tier_id": tier_id,
        "metadata": {"ide_type": "ANTIGRAVITY", "ide_version": _AGY_VERSION, "ide_name": "antigravity"},
    }
    for attempt in range(1, _ONBOARD_MAX_ATTEMPTS + 1):
        try:
            with _reserve_request(key, flow):
                reply = _request(_ONBOARD, body, json_body=True, token=access)
        except LoginError as exc:
            raise LoginError(str(exc), step=exc.step or "project_onboard", detail=exc.detail) from None
        if reply.get("done") is True:
            if reply.get("error"):
                raise LoginError("Google could not complete Antigravity onboarding.",
                                 step="project_onboard", detail="onboard_error")
            return _extract_project(reply.get("response"))
        if attempt < _ONBOARD_MAX_ATTEMPTS:
            remaining = flow.deadline - time.monotonic()
            if remaining <= 0:
                raise LoginError("Sign-in has expired.", step="expired", detail="expired")
            wait = min(_ONBOARD_POLL_DELAY, remaining)
            if wait > 0:
                flow.retired.wait(wait)
    raise LoginError("Google did not complete Antigravity onboarding.",
                     step="project_onboard", detail="onboard_incomplete")


def _project(access, *, key, flow):
    try:
        with _reserve_request(key, flow):
            reply = _request(_PROJECT, {"metadata": {"ideType": "ANTIGRAVITY"}}, json_body=True, token=access)
    except LoginError as exc:
        raise LoginError(str(exc), step=exc.step or "project_lookup", detail=exc.detail) from None
    project = _extract_project(reply)
    if project is not None:
        return project
    project = _onboard_project(access, _default_tier(reply), key=key, flow=flow)
    if project is not None:
        return project
    raise LoginError("Google did not return an authorized Antigravity project.",
                     step="project_onboard", detail="missing_project")


def _claims(token):
    try:
        raw = _secret(token).split(".")[1]
        result = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
        if isinstance(result, dict):
            return result
    except (ValueError, IndexError, UnicodeError, RecursionError):
        pass
    return {}


def _codex_document(folder):
    with (folder / "auth.json").open("rb") as src:
        raw = src.read(_LIMIT + 1)
    if len(raw) > _LIMIT:
        raise LoginError("Codex returned an invalid account.")
    record = json.loads(raw)
    if record.get("auth_mode", "chatgpt") != "chatgpt":
        raise LoginError("Sign in to Codex with a ChatGPT account.")
    tokens = record.get("tokens") or {}
    access = _secret(tokens.get("access_token"))
    refresh = _secret(tokens.get("refresh_token"))
    id_token = _secret(tokens.get("id_token"))
    claims = _claims(access)
    account = tokens.get("account_id")
    if not isinstance(account, str) or not re.fullmatch(r"[\w-]{1,128}", account, flags=re.ASCII):
        raise LoginError("Codex did not return an account binding.")
    for jwt_claims in (claims, _claims(id_token)):
        auth = jwt_claims.get("https://api.openai.com/auth", {})
        if not isinstance(auth, dict) or auth.get("chatgpt_account_id", account) != account:
            raise LoginError("Codex returned conflicting account bindings.")
    expires = claims.get("exp")
    if type(expires) is not int or expires <= time.time() + 10:
        raise LoginError("Codex did not return a current access token.")
    # Persist only the native fields needed to rehydrate this slot's CLI
    # refresh. Never include native config, environment or other accounts.
    doc = {"auth_mode": "chatgpt", "last_refresh": datetime.now(timezone.utc).isoformat(), "tokens": {
        "access_token": access, "refresh_token": refresh, "id_token": id_token, "account_id": account}}
    return access, refresh, expires, doc


def _codex_args(folder, command):
    program = shutil.which("codex")
    if not program:
        raise LoginError("Install Codex CLI to sign in with ChatGPT.")
    allowed = ("PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "APPDATA", "LOCALAPPDATA", "DISPLAY",
               "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "LANG")
    env = {k: os.environ[k] for k in allowed if k in os.environ}
    env.update({"CODEX_HOME": str(folder), "RUST_LOG": "off"})
    args = [program, "-c", 'cli_auth_credentials_store="file"', "-c", 'forced_login_method="chatgpt"',
            "-c", 'chatgpt_base_url="https://chatgpt.com/backend-api"', "-c", "analytics.enabled=false"]
    return args + command, env


def _private_folder():
    return tempfile.TemporaryDirectory(prefix="codex-", dir=vault._path().parent)


class _Callback(HTTPServer):
    def get_request(self):
        connection, peer = super().get_request()
        connection.settimeout(2)
        return connection, peer

    def handle_error(self, request, client_address):
        pass


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        flow = self.server.flow
        parsed = urlsplit(self.path)
        valid = False
        try:
            params = parse_qs(parsed.query, max_num_fields=8)
            code = params.get("code", [])
            state = params.get("state", [])
            if (self.headers.get("Host") == urlsplit(flow.redirect).netloc
                    and parsed.path == _PATH[flow.provider] and not parsed.scheme and not parsed.netloc
                    and len(state) == 1 and state[0].isascii() and secrets.compare_digest(state[0], flow.state)):
                with _lock:
                    if not flow.closed and not flow.code:
                        if len(code) == 1 and 0 < len(code[0]) <= 4096 and code[0].isascii():
                            flow.code, valid = code[0], True
                        elif params.get("error"):
                            flow.denied, valid = True, True
        except ValueError:
            pass
        body = b"Return to Lens to finish sign-in." if valid else b"Invalid sign-in callback."
        self.send_response(200 if valid else 400)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class _Flow:
    def __init__(self, provider, slot, attempt):
        self.provider, self.slot, self.attempt = provider, slot, attempt
        self.id = secrets.token_urlsafe(24)
        self.state, self.verifier = secrets.token_urlsafe(32), secrets.token_urlsafe(64)
        self.code, self.denied, self.closed, self.finishing = "", False, False, False
        self.inflight = 0
        self.retired = threading.Event()
        self.deadline = time.monotonic() + _TTL
        self.server = self.folder = self.child = self.timer = None

    def close(self):
        self.closed = True
        self.retired.set()
        if self.timer:
            self.timer.cancel()
        if self.server:
            self.server.server_close()
        if self.child and self.child.poll() is None:
            self.child.terminate()
            try:
                self.child.wait(timeout=1)
            except subprocess.TimeoutExpired:
                self.child.kill()
                self.child.wait()
        if self.folder:
            self.folder.cleanup()

    def listen(self):
        while not self.closed and not self.code and not self.denied and time.monotonic() < self.deadline:
            try:
                self.server.handle_request()
            except (OSError, ValueError):
                break


def _retire(key, flow):
    if _flows.get(key) is flow:
        del _flows[key]
    flow.close()
    vault.end_attempt(flow.provider, flow.slot, flow.attempt)


def start_login(provider, slot):
    vault.check_slot(provider, slot, vault.OAUTH)
    client = None if provider == "codex" else _registration(provider)[0]
    key = (vault._path(), provider, slot)
    with _lock:
        if key in _flows:
            _retire(key, _flows[key])
        flow = _Flow(provider, slot, vault.begin_attempt(provider, slot))
        _flows[key] = flow
        try:
            if provider == "codex":
                flow.folder = _private_folder()
                folder = Path(flow.folder.name)
                args, env = _codex_args(folder, ["login"])
                flow.child = subprocess.Popen(args, env=env, cwd=folder, stdin=subprocess.DEVNULL,
                                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                flow.server = _Callback(("127.0.0.1", _bind_port(provider)), _Handler)
                flow.server.timeout = .25
                flow.server.flow = flow
                flow.redirect = f"http://localhost:{flow.server.server_port}{_PATH[provider]}"
                challenge = base64.urlsafe_b64encode(hashlib.sha256(flow.verifier.encode()).digest()).decode().rstrip("=")
                params = {"client_id": client, "scope": _SCOPE[provider], "redirect_uri": flow.redirect,
                          "response_type": "code", "state": flow.state, "code_challenge": challenge,
                          "code_challenge_method": "S256"}
                params.update({"access_type":"offline", "prompt":"consent"} if provider == "agy" else {"code":"true"})
                threading.Thread(target=flow.listen, daemon=True).start()
                if not webbrowser.open(_AUTHORIZE[provider] + "?" + urlencode(params)):
                    raise LoginError("Could not open the system browser.")
            # Even an abandoned UI must release the listener or native login.
            def expire():
                with _lock:
                    if _flows.get(key) is flow:
                        _retire(key, flow)
            flow.timer = threading.Timer(_TTL, expire)
            flow.timer.daemon = True
            flow.timer.start()
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            _retire(key, flow)
            if isinstance(exc, LoginError):
                raise
            raise LoginError("Could not start vendor sign-in.") from None
    return {"status":"pending", "login_id":flow.id}


def _flow(provider, slot, login_id):
    vault.check_slot(provider, slot, vault.OAUTH)
    key = (vault._path(), provider, slot)
    flow = _flows.get(key)
    if not flow or flow.id != login_id:
        return key, None
    return key, flow


def finish_login(provider, slot, login_id):
    with _lock:
        key, flow = _flow(provider, slot, login_id)
        if not flow:
            logger.warning("usage.oauth[%s:%d] expired step=expired detail=expired", provider, slot)
            return {"status": "expired", "step": "expired", "detail": "expired", "error": "Sign-in timed out."}
        if flow.finishing or not (flow.code or flow.denied or (flow.child and flow.child.poll() is not None)):
            return {"status": "pending"}
        flow.finishing = True
    current_step = "callback_denied"
    try:
        if flow.denied or (flow.child and flow.child.poll() != 0):
            raise LoginError("Vendor sign-in was declined.", step="callback_denied", detail="access_denied")
        if provider == "codex":
            current_step = "storage_publish"
            access, refresh, expires, document = _codex_document(Path(flow.folder.name))
            _publish_oauth(key, flow, access, refresh, expires, None, native=document)
        else:
            current_step = "token_exchange"
            client, secret = _registration(provider)
            if provider == "claude":
                code, _, fragment_state = flow.code.partition("#")
                if not code:
                    raise LoginError("Vendor sign-in returned an empty authorization code.",
                                     step="token_exchange", detail="empty_code")
                fields = {"grant_type": "authorization_code", "code": code, "redirect_uri": flow.redirect,
                          "client_id": client, "code_verifier": flow.verifier, "state": fragment_state or flow.state}
            else:
                fields = {"grant_type": "authorization_code", "client_id": client, "code": flow.code,
                          "redirect_uri": flow.redirect, "code_verifier": flow.verifier}
                if secret:
                    fields["client_secret"] = secret
            with _reserve_request(key, flow):
                token_reply = _request(_TOKEN[provider], fields, json_body=provider == "claude")
            access, refresh, expires = _tokens(token_reply)
            if provider == "agy":
                current_step = "project_lookup"
                project = _project(access, key=key, flow=flow)
            else:
                project = None
            current_step = "storage_publish"
            _publish_oauth(key, flow, access, refresh, expires, project)
        return {"status": "connected"}
    except (OSError, ValueError, TypeError, AttributeError, KeyError, RecursionError) as exc:
        step = (exc.step if isinstance(exc, LoginError) and exc.step else current_step)
        raw_detail = exc.detail if isinstance(exc, LoginError) and exc.detail else type(exc).__name__
        detail = _safe_detail(raw_detail, type(exc).__name__)
        logger.warning("usage.oauth[%s:%d] failed step=%s detail=%s", provider, slot, step, detail)
        return {
            "status": "failed",
            "step": step,
            "detail": detail,
            "error": str(exc) if isinstance(exc, LoginError) else "Could not complete vendor sign-in.",
        }
    finally:
        with _lock:
            _retire(key, flow)


def cancel_login(provider, slot, login_id):
    in_flight = False
    with _lock:
        key, flow = _flow(provider, slot, login_id)
        if flow:
            in_flight = flow.inflight > 0
            _retire(key, flow)
    return {"status": "cancelled", "in_flight": in_flight}


async def _refresh_codex_account(folder):
    args, env = _codex_args(folder, ["app-server", "--listen", "stdio://"])
    proc = await asyncio.create_subprocess_exec(*args, cwd=folder, env=env, stdin=asyncio.subprocess.PIPE,
                                                 stdout=asyncio.subprocess.PIPE, stderr=subprocess.DEVNULL, limit=_LIMIT)
    async def send(frame):
        proc.stdin.write(json.dumps(frame).encode() + b"\n")
        await proc.stdin.drain()

    async def receive(req):
        while raw := await proc.stdout.readline():
            frame = json.loads(raw)
            if frame.get("id") == req and "method" not in frame:
                if "error" in frame or not isinstance(frame.get("result"), dict):
                    raise LoginError("Codex could not refresh this account.")
                return
        raise LoginError("Codex could not refresh this account.")

    try:
        async with asyncio.timeout(12):
            await send({"id":1, "method":"initialize", "params":{
                "clientInfo":{"name":"egregore-lens","title":"Egregore Lens","version":"1"}, "capabilities":{}}})
            await receive(1)
            await send({"method":"initialized"})
            await send({"id":2, "method":"account/read", "params":{"refreshToken":True}})
            await receive(2)
    finally:
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError):
                proc.kill()
        await proc.wait()


def discover_project(access, *, ensure_active=None):
    """Discover an Antigravity project_id for an already-authorized access token."""
    if ensure_active is not None:
        ensure_active()
    reply = _request(_PROJECT, {"metadata": {"ideType": "ANTIGRAVITY"}}, json_body=True, token=access)
    project = _extract_project(reply)
    if project is not None:
        return project
    body = {
        "tier_id": _default_tier(reply),
        "metadata": {"ide_type": "ANTIGRAVITY", "ide_version": _AGY_VERSION, "ide_name": "antigravity"},
    }
    for attempt in range(1, _ONBOARD_MAX_ATTEMPTS + 1):
        if ensure_active is not None:
            ensure_active()
        onboard = _request(_ONBOARD, body, json_body=True, token=access)
        if onboard.get("done") is True:
            if onboard.get("error"):
                raise LoginError("Google could not complete Antigravity onboarding.",
                                 step="project_onboard", detail="onboard_error")
            project = _extract_project(onboard.get("response"))
            if project is not None:
                return project
            break
        if attempt < _ONBOARD_MAX_ATTEMPTS and _ONBOARD_POLL_DELAY > 0:
            if ensure_active is not None:
                ensure_active()
            time.sleep(_ONBOARD_POLL_DELAY)
    raise LoginError("Google did not return an authorized Antigravity project.",
                     step="project_onboard", detail="missing_project")


def fresh_credential(provider, slot):
    vault.check_slot(provider, slot)
    # Phase 1: A write lock spans ONLY token rotation so two bridge processes
    # cannot rotate the same single-use refresh token, or publish over a new
    # login. Commit rotated tokens before any optional project backfill so a
    # later discovery failure can never roll back a committed refresh rotation.
    with vault.transaction() as db:
        old = vault._load(db, provider, slot)
        if old is None or provider in vault.KEYS:
            return old
        needs_refresh = old.expires_at is not None and old.expires_at <= time.time() + 60
        if needs_refresh:
            native = None
            if provider == "codex":
                if not old.native:
                    raise LoginError("Sign in to Codex again.")
                try:
                    with _private_folder() as temp:
                        folder = Path(temp)
                        with (folder / "auth.json").open("w", opener=lambda path, flags: os.open(path, flags, 0o600)) as fp:
                            fp.write(old.native)
                        asyncio.run(_refresh_codex_account(folder))
                        access, refresh, expires, document = _codex_document(folder)
                        if document["tokens"]["account_id"] != old.account_id:
                            raise LoginError("Codex account changed. Sign in again.")
                        native = json.dumps(document)
                except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
                    raise LoginError("Codex could not refresh this account.") from None
            else:
                client, secret = _registration(provider)
                if provider == "claude":
                    fields = {"client_id": client, "grant_type": "refresh_token", "refresh_token": old.refresh_token,
                              "scope": _REFRESH_SCOPE["claude"]}
                else:
                    fields = {"grant_type": "refresh_token", "client_id": client, "refresh_token": old.refresh_token}
                if secret:
                    fields["client_secret"] = secret
                access, refresh, expires = _tokens(_request(_TOKEN[provider], fields, json_body=provider == "claude"),
                                                    old.refresh_token)
            db.execute("""UPDATE credentials SET access_token=?,refresh_token=?,expires_at=?,native=?
                WHERE provider=? AND slot=? AND generation=?""",
                       (access, refresh, expires, native, provider, slot, old.generation))
            current = vault._load(db, provider, slot)
        else:
            current = old

    # Phase 2: Optional Antigravity project_id backfill runs OUTSIDE the vault
    # writer lock so discovery/onboarding retries never block other slots,
    # fences every outbound discovery/onboarding request to the original
    # generation, and writes back ONLY if that exact generation is still installed.
    if provider == "agy" and current is not None and not current.project_id:
        def ensure_active():
            if vault.generation(provider, slot) != current.generation:
                raise LoginError("Account changed during project discovery.")

        project_id = discover_project(current.access_token, ensure_active=ensure_active)
        with vault.transaction() as db:
            updated = db.execute(
                """UPDATE credentials SET project_id=?
                   WHERE provider=? AND slot=? AND generation=? AND access_token IS NOT NULL""",
                (project_id, provider, slot, current.generation),
            )
            if updated.rowcount != 1:
                raise LoginError("Account changed during project discovery.")
            return vault._load(db, provider, slot)
    return current
