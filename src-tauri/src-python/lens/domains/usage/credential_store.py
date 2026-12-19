"""Lens-owned vendor credentials. Only an opaque generation may leave this module's consumers."""
from __future__ import annotations

import base64
import json
import os
import re
import secrets
import sqlite3
import stat
import time
from contextlib import contextmanager
from dataclasses import dataclass

from lens.appspace import resolve_lens_data_home

OAUTH = frozenset({"claude", "codex", "agy"})
KEYS = frozenset({"opencode-go", "glm"})


def check_slot(provider, slot, providers=OAUTH | KEYS):
    if provider not in providers or type(slot) is not int or not 1 <= slot <= 2**31 - 1:
        raise ValueError("Unknown usage account")


@dataclass(frozen=True, repr=False)
class Credential:
    provider: str
    slot: int
    generation: str
    access_token: str
    refresh_token: str | None
    expires_at: int | None
    project_id: str | None
    native: str | None = None

    @property
    def account_id(self):
        if self.provider != "codex":
            return None
        # This is a routing claim from the vendor's TLS token response. It
        # confers no identity or authority when supplied by the renderer.
        try:
            if self.native is not None:
                return json.loads(self.native)["tokens"]["account_id"]
            _, body, _ = self.access_token.split(".")
            claims = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
            account = claims["https://api.openai.com/auth"]["chatgpt_account_id"]
            return account if isinstance(account, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", account) else None
        except (ValueError, UnicodeError, KeyError, TypeError, RecursionError):
            return None


def _path():
    return resolve_lens_data_home() / "usage" / "private" / "credentials.sqlite3"


@contextmanager
def transaction():
    path = _path()
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    if path.parent.is_symlink() or path.is_symlink():
        raise ValueError("Invalid credential store")
    if os.name == "posix":
        if path.parent.stat().st_uid != os.getuid():
            raise ValueError("Invalid credential store")
        path.parent.chmod(0o700)
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("Invalid credential store")
        if os.name == "posix":
            if info.st_uid != os.getuid():
                raise ValueError("Invalid credential store")
            os.fchmod(fd, 0o600)
    finally:
        os.close(fd)
    from lens.plugin.data import open_relational_handle

    handle = open_relational_handle(
        owner_plugin="lens.usage",
        slug="credentials",
        tables=("credentials",),
        durability="product",
        storage_class="durable",
        retention="keep",
        path_override=path,
    )
    db = handle.open(
        mode="rw",
        timeout=20.0,
        isolation_level="",
        journal_mode=None,
    )
    db.row_factory = sqlite3.Row
    try:
        with db:
            db.execute("PRAGMA secure_delete=ON")
            db.execute("""CREATE TABLE IF NOT EXISTS credentials (
                provider TEXT, slot INTEGER, generation TEXT, access_token TEXT, refresh_token TEXT,
                expires_at INTEGER, project_id TEXT, attempt TEXT, native TEXT, PRIMARY KEY(provider,slot))""")
            db.execute("BEGIN IMMEDIATE")
            yield db
    finally:
        db.close()


def _load(db, provider, slot):
    row = db.execute("""SELECT provider,slot,generation,access_token,refresh_token,expires_at,project_id,native
        FROM credentials WHERE provider=? AND slot=? AND access_token IS NOT NULL""", (provider,slot)).fetchone()
    return Credential(**dict(row)) if row is not None else None


def load_credential(provider, slot):
    check_slot(provider, slot)
    with transaction() as db:
        return _load(db, provider, slot)


def generation(provider, slot):
    check_slot(provider, slot)
    with transaction() as db:
        row = db.execute("SELECT generation FROM credentials WHERE provider=? AND slot=? AND access_token IS NOT NULL",
                         (provider, slot)).fetchone()
        return row[0] if row else None


def _token(value):
    return isinstance(value, str) and 0 < len(value) <= 32768 and all("!" <= c <= "~" for c in value)


def _replace(provider, slot, access, refresh=None, expires=None, project=None, *, attempt=None, native=None, deadline=None):
    if not _token(access) or (refresh is not None and not _token(refresh)):
        raise ValueError("Invalid vendor credential")
    stamp = secrets.token_hex(16)
    with transaction() as db:
        if deadline is not None and time.monotonic() >= deadline:
            raise ValueError("Sign-in has expired")
        if attempt is not None and not db.execute("SELECT 1 FROM credentials WHERE provider=? AND slot=? AND attempt=?",
                                                   (provider,slot,attempt)).fetchone():
            raise ValueError("Sign-in has been superseded")
        db.execute("INSERT OR REPLACE INTO credentials VALUES(?,?,?,?,?,?,?,NULL,?)",
                   (provider, slot, stamp, access, refresh, expires, project, json.dumps(native) if native else None))
    return stamp


def replace_oauth(provider, slot, access_token, refresh_token, expires_at, project_id, *, attempt=None, native=None, deadline=None):
    check_slot(provider, slot, OAUTH)
    return _replace(provider, slot, access_token, refresh_token, expires_at, project_id,
                    attempt=attempt, native=native, deadline=deadline)


def save_api_key(provider, slot, key):
    check_slot(provider, slot, KEYS)
    return _replace(provider, slot, key)


def begin_attempt(provider, slot):
    check_slot(provider, slot, OAUTH)
    attempt = secrets.token_hex(16)
    with transaction() as db:
        db.execute("""INSERT INTO credentials(provider,slot,attempt) VALUES (?,?,?)
            ON CONFLICT(provider,slot) DO UPDATE SET attempt=excluded.attempt""", (provider,slot,attempt))
    return attempt


def end_attempt(provider, slot, attempt):
    with transaction() as db:
        db.execute("UPDATE credentials SET attempt=NULL WHERE provider=? AND slot=? AND attempt=?",
                   (provider,slot,attempt))


def attempt_active(provider, slot, attempt, *, deadline=None):
    check_slot(provider, slot, OAUTH)
    with transaction() as db:
        if deadline is not None and time.monotonic() >= deadline:
            return False
        return db.execute("SELECT 1 FROM credentials WHERE provider=? AND slot=? AND attempt=?",
                          (provider, slot, attempt)).fetchone() is not None


def disconnect(provider, slot):
    check_slot(provider, slot)
    with transaction() as db:
        db.execute("DELETE FROM credentials WHERE provider=? AND slot=?", (provider, slot))


def attach_for_removal(db):
    # Initialize and check permissions through the private store's usual path.
    with transaction():
        pass
    db.execute("ATTACH DATABASE ? AS vault", (str(_path()),))
    db.execute("PRAGMA vault.secure_delete=ON")
