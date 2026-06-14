"""Profile bootstrap — ensure default profiles exist on first run.

``ProfileBootstrap`` takes a ``ProfileStore`` and runs idempotent setup
steps that prepare the on-disk profile tree. No module-level side effects.
"""

from __future__ import annotations

import json
import logging
import time

import lens.appspace as appspace
from lens.domains.profiles.constants import (
    DEFAULT_INSTRUCTIONS_FALLBACK,
    DEFAULT_PROFILE_ID,
    DEFAULT_SCAFFOLD_INSTRUCTIONS,
    DEFAULT_SCAFFOLD_PROFILE_ID,
)
from lens.domains.profiles.store import ProfileStore
from lens.domains.scaffolds.registry import _public_registry_scaffold_ids

logger = logging.getLogger(__name__)


class ProfileBootstrap:
    """Idempotent bootstrap for the Lens profile tree.

    Instantiate with a ``ProfileStore``, then call ``run()`` once at startup.
    """

    def __init__(self, store: ProfileStore) -> None:
        self.store = store

    # ------------------------------------------------------------------
    # Individual bootstrap steps
    # ------------------------------------------------------------------

    def ensure_default_profile(self) -> None:
        """Create ``profiles/default/`` if it doesn't exist.

        Seeds with every public scaffold mounted. ``builtin=True`` and
        undeletable by design — Lens's core feature is a full workspace.
        """
        if (
            self.store.profile_dir(DEFAULT_PROFILE_ID).exists()
            and self.store.profile_json_path(DEFAULT_PROFILE_ID).exists()
        ):
            return
        now = int(time.time() * 1000)
        bundle: dict = {
            "id": DEFAULT_PROFILE_ID,
            "name": "Default",
            "provider": "",
            "instructions": DEFAULT_INSTRUCTIONS_FALLBACK,
            # Every registered public scaffold mounted by default.
            "scaffolds": _public_registry_scaffold_ids(),
            "scaffold_configs": {},
            "scaffold_profile_id": DEFAULT_SCAFFOLD_PROFILE_ID,
            "scaffold_profile_name": "default",
            "scaffold_profile_created_at": now,
            "scaffold_profile_updated_at": now,
            "call_mode": "call",
            "agent_settings": {},
            "builtin": True,
            "created_at": now,
            "updated_at": now,
        }
        self.store.write_profile(DEFAULT_PROFILE_ID, bundle)
        logger.info("[profile] bootstrapped default profile with all scaffolds")

    def ensure_default_scaffold_profile(self) -> None:
        """Create ``scaffold_profiles/default.json`` if it doesn't exist."""
        existing = self.store.read_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID)
        if existing is not None:
            if existing.get("name") != "default":
                existing["name"] = "default"
                existing["updated_at"] = int(time.time() * 1000)
                self.store.write_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID, existing)
            return
        now = int(time.time() * 1000)
        data: dict = {
            "id": DEFAULT_SCAFFOLD_PROFILE_ID,
            "name": "default",
            "scaffolds": _public_registry_scaffold_ids(),
            "scaffold_configs": {},
            "instruction_profile_name": "Default scaffold instructions",
            "instructions": DEFAULT_SCAFFOLD_INSTRUCTIONS,
            "builtin": True,
            "created_at": now,
            "updated_at": now,
        }
        self.store.write_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID, data)
        logger.info("[scaffold-profile] bootstrapped default scaffold profile")

    def heal_default_profile_scaffolds(self) -> None:
        """Repair: if the default profile exists but has empty ``scaffolds``,
        populate it now.

        Skips when the user has clearly customized — non-empty
        ``scaffold_configs`` or a non-empty scaffolds list both count.
        """
        data = self.store.read_profile(DEFAULT_PROFILE_ID)
        if data is None:
            return
        if data.get("scaffolds"):
            return
        if data.get("scaffold_configs"):
            # User has tuned configs but explicitly cleared scaffolds — leave
            # their choice alone.
            return
        data["scaffolds"] = _public_registry_scaffold_ids()
        data["updated_at"] = int(time.time() * 1000)
        try:
            self.store.write_profile(DEFAULT_PROFILE_ID, data)
            logger.info("[profile] healed default — added all scaffolds")
        except Exception:
            logger.exception("Failed to heal default profile scaffolds")

    def recover_session_data_into_default(self) -> None:
        """If the default profile has no scaffold_configs and only the
        fallback instructions, find the freshest session with either and
        copy those slices into the default profile. Idempotent.

        Reads ``sessions/<id>/meta.json`` directly with ``json.loads`` — no
        session_manager or runtime dependency.
        """
        default_data = self.store.read_profile(DEFAULT_PROFILE_ID)
        if default_data is None:
            return
        has_cfgs = bool(default_data.get("scaffold_configs"))
        instr_text = (default_data.get("instructions") or "").strip()
        has_real_instr = bool(instr_text) and instr_text != DEFAULT_INSTRUCTIONS_FALLBACK.strip()
        if has_cfgs and has_real_instr:
            return
        sessions_root = self.store.paths.sessions_root
        if not sessions_root.exists():
            return
        candidates: list[tuple[int, dict, str | None]] = []
        for session_dir in sessions_root.iterdir():
            if not session_dir.is_dir():
                continue
            meta_path = session_dir / "meta.json"
            if not meta_path.exists():
                continue
            try:
                meta = json.loads(meta_path.read_text())
            except Exception:
                continue
            if not isinstance(meta, dict):
                continue
            cfgs = meta.get("scaffold_configs") or {}
            instr_path = session_dir / "instructions.md"
            session_instr: str | None = None
            if instr_path.exists():
                try:
                    session_instr = instr_path.read_text()
                except Exception:
                    session_instr = None
            if not cfgs and not (session_instr and session_instr.strip()):
                continue
            ts = int(meta.get("updated_at") or meta.get("created_at") or 0)
            candidates.append((ts, cfgs if isinstance(cfgs, dict) else {}, session_instr))
        if not candidates:
            return
        candidates.sort(key=lambda x: x[0], reverse=True)
        _, freshest_cfgs, freshest_instr = candidates[0]
        changed = False
        if not has_cfgs and freshest_cfgs:
            default_data["scaffold_configs"] = freshest_cfgs
            changed = True
        if not has_real_instr and freshest_instr and freshest_instr.strip():
            default_data["instructions"] = freshest_instr
            changed = True
        if changed:
            default_data["updated_at"] = int(time.time() * 1000)
            try:
                self.store.write_profile(DEFAULT_PROFILE_ID, default_data)
                logger.info(
                    "[profile] recovered session data into default (cfgs=%s, instr=%s)",
                    bool(freshest_cfgs), bool(freshest_instr and freshest_instr.strip()),
                )
            except Exception:
                logger.exception("Failed to write recovered default profile")

    # ------------------------------------------------------------------
    # Top-level entry point
    # ------------------------------------------------------------------

    def run(self) -> None:
        """Run all bootstrap steps in order."""
        self.ensure_default_profile()
        self.ensure_default_scaffold_profile()
        self.heal_default_profile_scaffolds()
        self.recover_session_data_into_default()
