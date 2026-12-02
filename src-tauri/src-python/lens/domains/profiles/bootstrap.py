"""Profile bootstrap — ensure default profiles exist on first run.

``ProfileBootstrap`` takes a ``ProfileStore`` and runs idempotent setup
steps that prepare the on-disk profile tree. No module-level side effects.
"""

from __future__ import annotations

import json
import logging
import sys
import time
import uuid

import lens.appspace as appspace
from lens.domains.profiles.constants import (
    DEFAULT_INSTRUCTIONS_FALLBACK,
    DEFAULT_PROFILE_ID,
    DEFAULT_SCAFFOLD_INSTRUCTIONS,
    DEFAULT_SCAFFOLD_PROFILE_ID,
)
from lens.domains.profiles.store import ProfileStore
from lens.domains.scaffolds.registry import _public_registry_scaffold_ids
from lens.session_meta import SessionMetaStore

logger = logging.getLogger(__name__)

MANAGED_SHELL_CONFIG = {"tool_management": "managed"}
QWEN_VISION_PROFILE_ID = "qwen36-plus-vision"
QWEN_VISION_PROFILE_NAME = "Qwen 3.6 Plus Vision"
QWEN_VISION_PROVIDER = "opencode-go:qwen3.6-plus"
QWEN_VISION_CAPABILITIES = {
    "multimodal": True,
    "vision": True,
}


def _managed_shell_scaffold_configs() -> dict:
    return {"shell": dict(MANAGED_SHELL_CONFIG)}


def _shell_is_mounted(data: dict) -> bool:
    scaffolds = data.get("scaffolds")
    if isinstance(scaffolds, list) and "shell" in scaffolds:
        return True
    configs = data.get("scaffold_configs")
    return isinstance(configs, dict) and "shell" in configs


def _ensure_shell_tool_management(data: dict) -> bool:
    """Backfill shell.tool_management only when the user has not set it."""
    if not _shell_is_mounted(data):
        return False
    configs = data.get("scaffold_configs")
    if configs is None:
        configs = {}
        data["scaffold_configs"] = configs
    if not isinstance(configs, dict):
        return False
    shell_config = configs.get("shell")
    if shell_config is None:
        shell_config = {}
        configs["shell"] = shell_config
    if not isinstance(shell_config, dict):
        return False
    if "tool_management" in shell_config:
        return False
    shell_config["tool_management"] = "managed"
    return True


class ProfileBootstrap:
    """Idempotent bootstrap for the Lens profile tree.

    Instantiate with a ``ProfileStore``, then call ``run()`` once at startup.
    """

    def __init__(self, store: ProfileStore) -> None:
        self.store = store

    def _write_profile_lazy_sync(self, profile_id: str, data: dict) -> None:
        """Persist a bootstrapped profile without eagerly importing egregore at startup.

        If ``egregore`` is not yet loaded and ``store.sync_to_egregore`` is enabled,
        defer syncing into Egregore's profile store until Egregore first boots.
        """
        if self.store.sync_to_egregore and "egregore" not in sys.modules:
            self.store.write_profile(profile_id, data, sync_to_egregore=False)
            store = self.store

            def _sync() -> None:
                latest = store.read_profile(profile_id)
                if latest is not None:
                    store.sync_agent_profile(profile_id, latest)

            appspace.register_on_egregore_configured(_sync)
            return
        self.store.write_profile(profile_id, data)

    def _write_scaffold_profile_lazy_sync(self, profile_id: str, data: dict) -> None:
        if self.store.sync_to_egregore and "egregore" not in sys.modules:
            self.store.write_scaffold_profile(profile_id, data, sync_to_egregore=False)
            store = self.store

            def _sync() -> None:
                latest = store.read_scaffold_profile(profile_id)
                if latest is not None:
                    store.sync_scaffold_profile(profile_id, latest)

            appspace.register_on_egregore_configured(_sync)
            return
        self.store.write_scaffold_profile(profile_id, data)

    # ------------------------------------------------------------------
    # Starter-profile seeding (replaces the old ensure_default_profile)
    # ------------------------------------------------------------------

    def _make_starter_bundle(self, profile_id: str) -> dict:
        """Return a fully-formed starter profile bundle for *profile_id*."""
        now = int(time.time() * 1000)
        return {
            "id": profile_id,
            "name": "Default",
            "provider": "opencode-go:deepseek-v4-flash",
            "instructions": DEFAULT_INSTRUCTIONS_FALLBACK,
            "scaffolds": _public_registry_scaffold_ids(),
            "scaffold_configs": _managed_shell_scaffold_configs(),
            "scaffold_profile_id": DEFAULT_SCAFFOLD_PROFILE_ID,
            "call_mode": "call",
            "agent_settings": {},
            "builtin": True,
            "created_at": now,
            "updated_at": now,
        }

    def _make_qwen_vision_bundle(self) -> dict:
        """Return the built-in multimodal profile used for image-path validation."""
        now = int(time.time() * 1000)
        return {
            "id": QWEN_VISION_PROFILE_ID,
            "name": QWEN_VISION_PROFILE_NAME,
            "provider": QWEN_VISION_PROVIDER,
            "instructions": DEFAULT_INSTRUCTIONS_FALLBACK,
            "scaffolds": _public_registry_scaffold_ids(),
            "scaffold_configs": _managed_shell_scaffold_configs(),
            "scaffold_profile_id": DEFAULT_SCAFFOLD_PROFILE_ID,
            "call_mode": "stream",
            "agent_settings": {},
            "builtin": True,
            "extra": {
                "org": "egregore-lens.v1",
                "origin": "user",
                "capabilities": dict(QWEN_VISION_CAPABILITIES),
            },
            "created_at": now,
            "updated_at": now,
        }

    def ensure_starter_profile(self) -> None:
        """Seed ONE real starter profile when the profile store is empty.

        Creates a profile under a fresh UUID (never ``"default"``), sets
        ``active_profile_id`` in durable state to point at it.  If at least
        one profile already exists this is a no-op.
        """
        if self.store.profile_ids():
            return
        new_id = uuid.uuid4().hex
        bundle = self._make_starter_bundle(new_id)
        self._write_profile_lazy_sync(new_id, bundle)
        state = self.store.read_state()
        state["active_profile_id"] = new_id
        self.store.write_state(state)
        logger.info("[profile] bootstrapped starter profile id=%s", new_id)

    def ensure_multimodal_test_profile(self) -> None:
        """Seed the selectable vision-capable opencode-go profile for E2E checks."""
        if self.store.read_profile(QWEN_VISION_PROFILE_ID) is not None:
            return
        self._write_profile_lazy_sync(QWEN_VISION_PROFILE_ID, self._make_qwen_vision_bundle())
        logger.info("[profile] bootstrapped multimodal test profile id=%s", QWEN_VISION_PROFILE_ID)

    # ------------------------------------------------------------------
    # One-time migration: eliminate the legacy ``profiles/default/`` dir
    # ------------------------------------------------------------------

    def migrate_legacy_default(self) -> None:
        """Remove ``profiles/default/`` and repoint the active-profile pointer.

        If the legacy directory does not exist this is a no-op (idempotent).

        Replacement preference:
        1. A profile whose ``name == "DS Flash"`` AND whose ``provider`` ends
           with ``"deepseek-v4-flash"``.
        2. The most-recently-updated profile whose ``id != "default"``.
        3. If no real profile exists at all: create a fresh starter (uuid,
           flash provider) and point at it.

        After picking the replacement the legacy dir is deleted.
        """
        default_dir = self.store.profile_dir(DEFAULT_PROFILE_ID)
        if not default_dir.exists():
            return

        real_ids = [pid for pid in self.store.profile_ids() if pid != DEFAULT_PROFILE_ID]

        replacement_id: str | None = None

        # Preference 1 — named "DS Flash" with flash provider.
        for pid in real_ids:
            data = self.store.read_profile(pid)
            if data is None:
                continue
            provider = data.get("provider") or ""
            if data.get("name") == "DS Flash" and provider.endswith("deepseek-v4-flash"):
                replacement_id = pid
                break

        # Preference 2 — most-recently-updated real profile.
        if replacement_id is None and real_ids:
            best_ts = -1
            for pid in real_ids:
                data = self.store.read_profile(pid)
                if data is None:
                    continue
                ts = int(data.get("updated_at") or 0)
                if ts > best_ts:
                    best_ts = ts
                    replacement_id = pid

        # Preference 3 — no real profile at all; create a starter.
        if replacement_id is None:
            replacement_id = uuid.uuid4().hex
            bundle = self._make_starter_bundle(replacement_id)
            self.store.write_profile(replacement_id, bundle)
            logger.info("[profile] migrate_legacy_default created starter id=%s", replacement_id)

        # Point the durable pointer at the replacement.
        state = self.store.read_state()
        state["active_profile_id"] = replacement_id
        self.store.write_state(state)

        # Remove the legacy dir.
        self.store.delete_profile_dir(DEFAULT_PROFILE_ID)
        logger.info(
            "[profile] migrate_legacy_default: deleted profiles/default/, active -> %s",
            replacement_id,
        )

    # ------------------------------------------------------------------
    # Deduplicate profiles with identical (name, provider)
    # ------------------------------------------------------------------

    def dedupe_profiles(self) -> None:
        """Collapse profiles with identical ``(name, provider)`` pairs.

        Keeps the profile with the smallest ``created_at`` (the original);
        deletes the rest via ``delete_profile_dir``.  If ``active_profile_id``
        pointed at a removed duplicate, repoints it to the kept one. Runs ONCE
        ever — guarded by a ``profiles_deduped_v1`` state marker — so a normal
        boot never deletes profiles (a user may legitimately keep two profiles
        with the same name+provider but different instructions/scaffolds).
        """
        if self.store.read_state().get("profiles_deduped_v1"):
            return
        all_ids = self.store.profile_ids()
        # Group by (name, provider).
        groups: dict[tuple[str, str], list[tuple[int, str]]] = {}
        for pid in all_ids:
            data = self.store.read_profile(pid)
            if data is None:
                continue
            name: str = data.get("name") or ""
            provider: str = data.get("provider") or ""
            key = (name, provider)
            created_at = int(data.get("created_at") or 0)
            groups.setdefault(key, []).append((created_at, pid))

        state = self.store.read_state()
        active_id: str = state.get("active_profile_id") or ""
        state_changed = False

        for entries in groups.values():
            if len(entries) <= 1:
                continue
            # Sort by created_at ascending; keep the first (oldest).
            entries.sort(key=lambda t: t[0])
            _keep_ts, keep_id = entries[0]
            for _ts, dup_id in entries[1:]:
                if active_id == dup_id:
                    active_id = keep_id
                    state_changed = True
                self.store.delete_profile_dir(dup_id)
                logger.info("[profile] dedupe_profiles: deleted duplicate id=%s kept=%s", dup_id, keep_id)

        if state_changed:
            state["active_profile_id"] = active_id
            logger.info("[profile] dedupe_profiles: repointed active_profile_id -> %s", active_id)
        state["profiles_deduped_v1"] = True  # mark done so this never runs again
        self.store.write_state(state)

    def ensure_default_scaffold_profile(self) -> None:
        """Create ``scaffold_profiles/default.json`` if it doesn't exist."""
        existing = self.store.read_scaffold_profile(DEFAULT_SCAFFOLD_PROFILE_ID)
        if existing is not None:
            if existing.get("name") != "default":
                existing["name"] = "default"
                existing["updated_at"] = int(time.time() * 1000)
                self._write_scaffold_profile_lazy_sync(DEFAULT_SCAFFOLD_PROFILE_ID, existing)
            return
        now = int(time.time() * 1000)
        data: dict = {
            "id": DEFAULT_SCAFFOLD_PROFILE_ID,
            "name": "default",
            "scaffolds": _public_registry_scaffold_ids(),
            "scaffold_configs": _managed_shell_scaffold_configs(),
            "instruction_profile_name": "Default scaffold instructions",
            "instructions": DEFAULT_SCAFFOLD_INSTRUCTIONS,
            "builtin": True,
            "created_at": now,
            "updated_at": now,
        }
        self._write_scaffold_profile_lazy_sync(DEFAULT_SCAFFOLD_PROFILE_ID, data)
        logger.info("[scaffold-profile] bootstrapped default scaffold profile")

    def heal_shell_tool_management(self) -> None:
        """Backfill missing shell.tool_management without overwriting user choice."""
        now = int(time.time() * 1000)
        profile_count = 0
        scaffold_profile_count = 0
        for profile_id in self.store.profile_ids():
            data = self.store.read_profile(profile_id)
            if data is None:
                continue
            if not _ensure_shell_tool_management(data):
                continue
            data["updated_at"] = now
            try:
                self.store.write_profile(profile_id, data)
                profile_count += 1
            except Exception:
                logger.exception("[profile] failed to heal shell tool_management id=%s", profile_id)
        for profile_id in self.store.scaffold_profile_ids():
            data = self.store.read_scaffold_profile(profile_id)
            if data is None:
                continue
            if not _ensure_shell_tool_management(data):
                continue
            data["updated_at"] = now
            try:
                self.store.write_scaffold_profile(profile_id, data)
                scaffold_profile_count += 1
            except Exception:
                logger.exception(
                    "[scaffold-profile] failed to heal shell tool_management id=%s",
                    profile_id,
                )
        if profile_count or scaffold_profile_count:
            logger.info(
                "[profile] healed shell tool_management profile_count=%d scaffold_profile_count=%d",
                profile_count,
                scaffold_profile_count,
            )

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

        Reads ``sessions/<id>/meta.json`` through SessionMetaStore — no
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
        meta_store = SessionMetaStore(sessions_root)
        for session_dir in sessions_root.iterdir():
            if not session_dir.is_dir():
                continue
            meta = meta_store.read_optional_dir(
                session_dir,
                log_context="profile-bootstrap",
            )
            if meta is None:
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
        # Migration must run before the empty-check seeding so that a store
        # containing only ``profiles/default/`` is never treated as "empty".
        self.migrate_legacy_default()
        self.dedupe_profiles()
        self.ensure_starter_profile()
        # Scaffold/heal steps are kept as-is; they no-op when default is gone.
        self.ensure_default_scaffold_profile()
        self.ensure_multimodal_test_profile()
        self.heal_shell_tool_management()
        self.heal_default_profile_scaffolds()
        self.recover_session_data_into_default()
        self._schedule_missing_egregore_sync()

    def _schedule_missing_egregore_sync(self) -> None:
        """Ensure bootstrapped Lens profiles project to Egregore even after a cold restart."""
        if not self.store.sync_to_egregore or "egregore" in sys.modules:
            return
        store = self.store

        def _sync_missing() -> None:
            try:
                eg_profiles = store._egregore_profiles()
            except Exception:
                logger.debug("[profile] deferred egregore sync unavailable", exc_info=True)
                return
            for sp_id in store.scaffold_profile_ids():
                try:
                    eg_profiles.scaffold_profile.get(sp_id)
                except FileNotFoundError:
                    data = store.read_scaffold_profile(sp_id)
                    if data is not None:
                        store.sync_scaffold_profile(sp_id, data)
            for pid in store.profile_ids():
                try:
                    eg_profiles.agent_profile.get(pid)
                except FileNotFoundError:
                    data = store.read_profile(pid)
                    if data is not None:
                        store.sync_agent_profile(pid, data)

        appspace.register_on_egregore_configured(_sync_missing)
