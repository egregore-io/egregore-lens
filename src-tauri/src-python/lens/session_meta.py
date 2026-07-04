"""Shared ``sessions/<id>/meta.json`` persistence primitive."""

from __future__ import annotations

import json
import logging
import time
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger(__name__)


MetaMutator = Callable[[dict[str, Any]], dict[str, Any] | None]


class SessionMetaStore:
    """Read and write Lens session metadata from one policy surface."""

    def __init__(self, sessions_root: str | Path) -> None:
        self.sessions_root = Path(sessions_root)

    def session_dir(self, session_id: str) -> Path:
        return self.sessions_root / str(session_id)

    def path(self, session_id: str) -> Path:
        return self.session_dir(session_id) / "meta.json"

    def read_optional(self, session_id: str, *, log_context: str = "session-meta") -> dict[str, Any] | None:
        return self.read_optional_path(self.path(session_id), log_context=log_context)

    def read_optional_dir(self, session_dir: Path, *, log_context: str = "session-meta") -> dict[str, Any] | None:
        return self.read_optional_path(Path(session_dir) / "meta.json", log_context=log_context)

    def read_optional_path(self, meta_path: Path, *, log_context: str = "session-meta") -> dict[str, Any] | None:
        if not meta_path.exists():
            return None
        try:
            loaded = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            logger.debug("[%s] failed to read session meta at %s", log_context, meta_path, exc_info=True)
            return None
        if not isinstance(loaded, dict):
            logger.debug("[%s] session meta at %s is not a JSON object", log_context, meta_path)
            return None
        return dict(loaded)

    def read_safe(self, session_id: str, *, log_context: str = "session-meta") -> dict[str, Any]:
        return self.read_optional(session_id, log_context=log_context) or {}

    def read_safe_dir(self, session_dir: Path, *, log_context: str = "session-meta") -> dict[str, Any]:
        return self.read_optional_dir(session_dir, log_context=log_context) or {}

    def read_strict(self, session_id: str) -> dict[str, Any]:
        meta_path = self.path(session_id)
        loaded = json.loads(meta_path.read_text(encoding="utf-8"))
        if not isinstance(loaded, dict):
            raise ValueError(f"session meta must be a JSON object: {meta_path}")
        return dict(loaded)

    def write(self, session_id: str, meta: dict[str, Any]) -> dict[str, Any]:
        meta_path = self.path(session_id)
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        payload = dict(meta)
        meta_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
        return payload

    def update(
        self,
        session_id: str,
        patch: dict[str, Any] | None = None,
        *,
        mutate: MetaMutator | None = None,
        touch_updated_at: bool = False,
        now_ms: int | None = None,
        create: bool = False,
        malformed_as_empty: bool = False,
        log_context: str = "session-meta",
    ) -> dict[str, Any] | None:
        meta_path = self.path(session_id)
        meta = self.read_optional_path(meta_path, log_context=log_context)
        if meta is None:
            if meta_path.exists() and not malformed_as_empty:
                return None
            if not create and not meta_path.exists():
                return None
            meta = {}
        if patch:
            meta.update(patch)
        if mutate is not None:
            mutated = mutate(meta)
            if mutated is not None:
                meta = dict(mutated)
        if touch_updated_at:
            meta["updated_at"] = int(now_ms if now_ms is not None else time.time() * 1000)
        return self.write(session_id, meta)


def default_session_meta_store() -> SessionMetaStore:
    from lens.appspace import SESSIONS_ROOT

    return SessionMetaStore(SESSIONS_ROOT)
