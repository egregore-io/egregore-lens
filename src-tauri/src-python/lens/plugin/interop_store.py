"""Lens-owned installation identities and explicit operation decisions.

Never plugin storage. No wildcard grants: interface decisions expand to the
currently consumed operations. Export/consumption fingerprints invalidate rows.
"""
from __future__ import annotations

import secrets
import sqlite3
from pathlib import Path


class InteropStore:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS installations (
                plugin TEXT PRIMARY KEY, source TEXT NOT NULL, identity TEXT NOT NULL,
                present INTEGER NOT NULL, discovery TEXT NOT NULL DEFAULT 'pending');
            CREATE TABLE IF NOT EXISTS decisions (
                caller TEXT NOT NULL, provider TEXT NOT NULL, contract TEXT NOT NULL,
                version INTEGER NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
                decision TEXT NOT NULL, PRIMARY KEY(caller,provider,contract,version,operation));
        """)
        self.db.commit()

    def install(self, plugin: str, source: str) -> str:
        row = self.db.execute("SELECT source,identity,present FROM installations WHERE plugin=?", (plugin,)).fetchone()
        if row and row[0] == source and row[2]:
            return row[1]
        if row:
            self.retire(plugin)
        identity = secrets.token_urlsafe(24)
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO installations VALUES (?,?,?,1,'pending')", (plugin, source, identity))
        return identity

    def retire(self, plugin: str) -> None:
        row = self.db.execute("SELECT identity FROM installations WHERE plugin=?", (plugin,)).fetchone()
        if row:
            with self.db:
                self.db.execute("DELETE FROM decisions WHERE caller=? OR provider=?", (row[0], row[0]))
                self.db.execute("UPDATE installations SET present=0,discovery='pending' WHERE plugin=?", (plugin,))

    def reconcile(self, installed: set[str]) -> None:
        for (plugin,) in self.db.execute("SELECT plugin FROM installations WHERE present=1").fetchall():
            if plugin not in installed:
                self.retire(plugin)

    def discovery(self, identity: str, decision: str | None = None) -> str:
        if decision is not None:
            with self.db:
                self.db.execute("UPDATE installations SET discovery=? WHERE identity=?", (decision, identity))
        row = self.db.execute("SELECT discovery FROM installations WHERE identity=? AND present=1", (identity,)).fetchone()
        return row[0] if row else "pending"

    def decision(self, key: tuple, fingerprint: str, decision: str | None = None) -> str:
        if decision is not None:
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO decisions VALUES (?,?,?,?,?,?,?)", (*key, fingerprint, decision))
        row = self.db.execute("SELECT fingerprint,decision FROM decisions WHERE caller=? AND provider=? AND contract=? AND version=? AND operation=?", key).fetchone()
        return row[1] if row and row[0] == fingerprint else "pending"

    def prune(self, fingerprints: dict[tuple, str], identities: set[str]) -> None:
        # Only evaluate pairs present in the current catalog; startup installs
        # one manifest at a time. Unknown pairs are handled by reconcile().
        with self.db:
            for row in self.db.execute("SELECT caller,provider,contract,version,operation,fingerprint FROM decisions").fetchall():
                key = tuple(row[:5])
                if key[0] in identities and key[1] in identities and fingerprints.get(key) != row[5]:
                    self.db.execute("DELETE FROM decisions WHERE caller=? AND provider=? AND contract=? AND version=? AND operation=?", key)

    def close(self) -> None:
        self.db.close()
