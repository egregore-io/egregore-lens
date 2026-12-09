"""Lens Nexus plugin hierarchical agent launch-config store and resolver (T-1103 Phase 2).

The Nexus plugin owns the 4-level cascade (`defaults -> project -> group(s) -> agent`), stored
privately under `<plugin_storage_dir>/agent-config/config.json` (`0700` dir, `0600` atomic file)
without ever mutating global user harness configs (`~/.claude`, `~/.codex`, `~/.gemini`,
`~/.config/opencode`) or shared git repositories.

At launch or resume, the plugin resolves one bounded `launchConfig` v1 payload matching Nexus's
`nexus_contracts::LaunchConfig` and hands it over to the daemon broker.
"""

from __future__ import annotations

import copy
import json
import re
import threading
from collections.abc import Callable
from typing import Any

# Key under the plugin's existing `host.storage` KV store (`storage.json`, locked + atomic 0600).
AGENT_CONFIG_STORAGE_KEY = "agentConfig"

LAUNCH_CONFIG_VERSION = 1
MAX_LAUNCH_SETTINGS_BYTES = 64 * 1024
MAX_LAUNCH_MCP_SERVERS = 32
MAX_LAUNCH_HUB_GRANTS = 64
MAX_LAUNCH_SKILLS = 32
MAX_LAUNCH_SKILL_BYTES = 64 * 1024

SUPPORTED_HARNESSES = ("claude", "agy", "codex", "opencode")

# Agent-safe defaults shipped by the plugin so Owner's global ~/.claude/settings.json
# never needs agent-specific workarounds (T-1099).
SHIPPED_HARNESS_DEFAULTS: dict[str, dict[str, Any]] = {
    "claude": {"promptSuggestionEnabled": False},
}

_MCP_SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_GROUP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_HUB_GRANT_TARGET_RE = re.compile(
    r"^(\*|[A-Za-z0-9_-]{1,64}(/[A-Za-z0-9_-]{1,64})?)$"
)
_SCOPE_ID_RE = re.compile(r"^[^\s/\\\x00-\x1f\x7f-\x9f]{1,128}$")


def _normalized_server_key(name: str) -> str:
    return name.strip().lower().replace("-", "_")


def _validate_mcp_server_name(name: str) -> None:
    if not isinstance(name, str) or not _MCP_SERVER_NAME_RE.fullmatch(name):
        raise ValueError(f"invalid launchConfig.mcpServers name {name!r}")
    if name.lower() == "nexus-bus" or _normalized_server_key(name) == "nexus_bus":
        raise ValueError(
            'launchConfig.mcpServers cannot override reserved server "nexus-bus"'
        )


def _validate_mcp_server_spec(name: str, spec: Any) -> dict[str, Any]:
    if not isinstance(spec, dict):
        raise ValueError(f"launchConfig.mcpServers.{name}.spec must be an object")
    kind = spec.get("type")
    if kind == "stdio":
        command = spec.get("command")
        if not isinstance(command, str) or not command.strip() or "\x00" in command:
            raise ValueError(
                f"launchConfig.mcpServers.{name}.command must be a non-empty executable"
            )
        args = spec.get("args", [])
        if not isinstance(args, list) or len(args) > 64 or not all(isinstance(a, str) for a in args):
            raise ValueError(f"launchConfig.mcpServers.{name}.args must be a string list (<= 64)")
        env = spec.get("env", {})
        if not isinstance(env, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in env.items()
        ):
            raise ValueError(f"launchConfig.mcpServers.{name}.env must be a string map")
        out: dict[str, Any] = {"type": "stdio", "command": command}
        if args:
            out["args"] = list(args)
        if env:
            out["env"] = dict(env)
        return out
    if kind == "http":
        url = spec.get("url")
        if (
            not isinstance(url, str)
            or "\x00" in url
            or not (url.strip().startswith("http://") or url.strip().startswith("https://"))
        ):
            raise ValueError(
                f"launchConfig.mcpServers.{name}.url must be an http:// or https:// URL"
            )
        headers = spec.get("headers", {})
        if not isinstance(headers, dict) or not all(
            isinstance(k, str) and isinstance(v, str) for k, v in headers.items()
        ):
            raise ValueError(f"launchConfig.mcpServers.{name}.headers must be a string map")
        out = {"type": "http", "url": url}
        if headers:
            out["headers"] = dict(headers)
        return out
    raise ValueError(f"launchConfig.mcpServers.{name}.type must be 'stdio' or 'http'")


def _validate_hub_grant_target(target: str) -> str:
    if not isinstance(target, str):
        raise ValueError(f"invalid launchConfig.hubGrants target {target!r}")
    trimmed = target.strip()
    if not _HUB_GRANT_TARGET_RE.fullmatch(trimmed):
        raise ValueError(f"invalid launchConfig.hubGrants target {target!r}")
    return trimmed


def _validate_skill_name(name: str) -> None:
    if not isinstance(name, str) or not _SKILL_NAME_RE.fullmatch(name):
        raise ValueError(f"invalid launchConfig.skills skill name {name!r}")
    if name == "nexus-bus":
        raise ValueError(
            'launchConfig.skills cannot override reserved skill "nexus-bus"'
        )


def _validate_skill_content(name: str, content: Any) -> str:
    if not isinstance(content, str):
        raise ValueError(f"launchConfig.skills[{name!r}].content must be a string")
    if len(content.encode("utf-8")) > MAX_LAUNCH_SKILL_BYTES:
        raise ValueError(
            f"launchConfig.skills[{name!r}] exceeds {MAX_LAUNCH_SKILL_BYTES} byte limit"
        )
    return content


def _validate_settings_size(settings: dict[str, Any]) -> None:
    encoded = json.dumps(settings, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_LAUNCH_SETTINGS_BYTES:
        raise ValueError(
            f"launchConfig.settings exceeds {MAX_LAUNCH_SETTINGS_BYTES} byte limit ({len(encoded)} bytes)"
        )


def _validate_scope_key(scope: str) -> str:
    if scope == "defaults":
        return scope
    for prefix in ("project:", "group:", "agent:"):
        if scope.startswith(prefix):
            ident = scope[len(prefix) :]
            if prefix == "group:":
                if not _GROUP_ID_RE.fullmatch(ident):
                    raise ValueError(f"invalid group scope id {scope!r}")
            elif not _SCOPE_ID_RE.fullmatch(ident):
                raise ValueError(f"invalid scope id {scope!r}")
            return scope
    raise ValueError(
        f"unsupported scope {scope!r}; expected 'defaults', 'project:<id>', 'group:<id>', or 'agent:<id>'"
    )


def _empty_scope_layer() -> dict[str, Any]:
    return {
        "settings": {},
        "mcpServers": {},
        "hubGrants": {},
        "skills": {},
    }


def _default_document() -> dict[str, Any]:
    return {
        "version": LAUNCH_CONFIG_VERSION,
        "multiGroupMode": False,
        "groups": {},
        "agentGroups": {},
        "scopes": {},
    }


def _deep_merge_settings(
    base: dict[str, Any],
    patch: dict[str, Any],
) -> dict[str, Any]:
    """Deep-merge `patch` onto `base`; explicit `None` deletes an inherited key."""
    merged = copy.deepcopy(base)
    for key, value in patch.items():
        if value is None:
            merged.pop(key, None)
        elif isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = _deep_merge_settings(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


def _merge_scope_patch(
    base: dict[str, Any],
    patch: dict[str, Any],
    *,
    keep_nulls: bool,
) -> dict[str, Any]:
    """Merge a settings patch into one stored scope layer, preserving None tombstones when requested."""
    merged = copy.deepcopy(base)
    for k, v in patch.items():
        if not isinstance(k, str) or not k or "\x00" in k:
            raise ValueError(f"invalid settings key {k!r}")
        if v is None:
            if keep_nulls:
                merged[k] = None
            else:
                merged.pop(k, None)
        elif isinstance(v, dict) and isinstance(merged.get(k), dict):
            merged[k] = _merge_scope_patch(merged[k], v, keep_nulls=keep_nulls)
        else:
            merged[k] = copy.deepcopy(v)
    return merged


def _normalize_document(raw: Any) -> dict[str, Any]:
    if raw is None:
        return _default_document()
    if not isinstance(raw, dict):
        raise ValueError("corrupt agent-config store: root must be a JSON object")
    doc = _default_document()
    doc["multiGroupMode"] = bool(raw.get("multiGroupMode", False))
    if isinstance(raw.get("groups"), dict):
        doc["groups"] = copy.deepcopy(raw["groups"])
    if isinstance(raw.get("agentGroups"), dict):
        doc["agentGroups"] = copy.deepcopy(raw["agentGroups"])
    if isinstance(raw.get("scopes"), dict):
        doc["scopes"] = copy.deepcopy(raw["scopes"])
    return doc


class AgentConfigStore:
    """Plugin-owned hierarchical agent configuration store (`defaults -> project -> group(s) -> agent`),
    persisted under `host.storage` key `"agentConfig"` (reusing `_Storage`'s lock and atomic 0600 writes)."""

    def __init__(self, storage: Any):
        self._storage = storage
        # Fallback lock only for lightweight test stubs lacking `storage.update(...)`.
        self._fallback_lock = threading.RLock()

    def _load(self) -> dict[str, Any]:
        return _normalize_document(self._storage.get(AGENT_CONFIG_STORAGE_KEY))

    def _mutate(self, mutator: Callable[[dict[str, Any]], Any]) -> Any:
        result_box: list[Any] = []

        def _apply(raw: Any) -> dict[str, Any]:
            doc = _normalize_document(raw)
            result_box.append(mutator(doc))
            return doc

        update_fn = getattr(self._storage, "update", None)
        if callable(update_fn):
            update_fn(AGENT_CONFIG_STORAGE_KEY, _apply, None)
        else:
            with self._fallback_lock:
                updated = _apply(self._storage.get(AGENT_CONFIG_STORAGE_KEY))
                self._storage.set(AGENT_CONFIG_STORAGE_KEY, updated)
        return result_box[0]

    def snapshot(self) -> dict[str, Any]:
        """Return a copy of the stored hierarchy document (groups, assignments, scopes, multiGroupMode)."""
        return self._load()

    def set_multi_group_mode(self, enabled: bool) -> dict[str, Any]:
        if not isinstance(enabled, bool):
            raise ValueError("multiGroupMode must be a boolean")

        def _mut(doc: dict[str, Any]) -> dict[str, Any]:
            doc["multiGroupMode"] = enabled
            return copy.deepcopy(doc)

        return self._mutate(_mut)

    def upsert_group(self, group_id: str, *, label: str | None = None) -> dict[str, Any]:
        if not isinstance(group_id, str) or not _GROUP_ID_RE.fullmatch(group_id):
            raise ValueError(f"invalid group id {group_id!r}")
        clean_label = (label or group_id).strip()
        if not clean_label or len(clean_label) > 80:
            raise ValueError("group label must be 1..80 non-whitespace characters")

        def _mut(doc: dict[str, Any]) -> dict[str, Any]:
            entry = {"id": group_id, "label": clean_label}
            doc["groups"][group_id] = entry
            return copy.deepcopy(entry)

        return self._mutate(_mut)

    def delete_group(self, group_id: str) -> bool:
        if not isinstance(group_id, str) or not _GROUP_ID_RE.fullmatch(group_id):
            raise ValueError(f"invalid group id {group_id!r}")

        def _mut(doc: dict[str, Any]) -> bool:
            existed = group_id in doc["groups"]
            doc["groups"].pop(group_id, None)
            doc["scopes"].pop(f"group:{group_id}", None)
            for agent_id, assigned in list(doc["agentGroups"].items()):
                filtered = [g for g in assigned if g != group_id]
                if filtered:
                    doc["agentGroups"][agent_id] = filtered
                else:
                    doc["agentGroups"].pop(agent_id, None)
            return existed

        return self._mutate(_mut)

    @staticmethod
    def _validate_group_ids_in_doc(doc: dict[str, Any], group_ids: list[str]) -> list[str]:
        if not isinstance(group_ids, list):
            raise ValueError("group_ids must be a list")
        deduped: list[str] = []
        for gid in group_ids:
            if not isinstance(gid, str) or not _GROUP_ID_RE.fullmatch(gid):
                raise ValueError(f"invalid group id {gid!r}")
            if gid not in doc["groups"]:
                raise ValueError(f"unknown group id {gid!r}")
            if gid not in deduped:
                deduped.append(gid)
        if not doc["multiGroupMode"] and len(deduped) > 1:
            raise ValueError(
                "multiGroupMode is disabled; an agent may belong to at most one group"
            )
        return deduped

    def validate_group_ids(self, group_ids: list[str]) -> list[str]:
        """Validate explicit group ids against stored groups and `multiGroupMode` fail-closed."""
        return self._validate_group_ids_in_doc(self._load(), group_ids)

    def assign_agent_groups(self, agent_id: str, group_ids: list[str]) -> list[str]:
        if not isinstance(agent_id, str) or not _SCOPE_ID_RE.fullmatch(agent_id):
            raise ValueError(f"invalid agentId {agent_id!r}")

        def _mut(doc: dict[str, Any]) -> list[str]:
            deduped = self._validate_group_ids_in_doc(doc, group_ids)
            if deduped:
                doc["agentGroups"][agent_id] = deduped
            else:
                doc["agentGroups"].pop(agent_id, None)
            return list(deduped)

        return self._mutate(_mut)

    def set_scope(
        self,
        scope: str,
        *,
        settings: dict[str, dict[str, Any]] | None = None,
        mcp_servers: dict[str, dict[str, Any] | None] | None = None,
        hub_grants: dict[str, str | None] | None = None,
        skills: dict[str, dict[str, Any] | None] | None = None,
        reset: bool = False,
    ) -> dict[str, Any]:
        scope_key = _validate_scope_key(scope)

        def _mut(doc: dict[str, Any]) -> dict[str, Any]:
            if reset:
                doc["scopes"].pop(scope_key, None)
                return _empty_scope_layer()

            layer = copy.deepcopy(doc["scopes"].get(scope_key, _empty_scope_layer()))

            if settings is not None:
                if not isinstance(settings, dict):
                    raise ValueError("settings must be a harness-keyed object")
                layer_settings = layer.setdefault("settings", {})
                for harness, patch in settings.items():
                    if harness not in SUPPORTED_HARNESSES:
                        raise ValueError(
                            f"unsupported harness {harness!r}; expected one of {SUPPORTED_HARNESSES}"
                        )
                    if patch is None:
                        layer_settings.pop(harness, None)
                        continue
                    if not isinstance(patch, dict):
                        raise ValueError(f"settings.{harness} must be an object")
                    existing_h = layer_settings.get(harness, {})
                    merged_h = _merge_scope_patch(
                        existing_h, patch, keep_nulls=(scope_key != "defaults")
                    )
                    _validate_settings_size(merged_h)
                    if merged_h:
                        layer_settings[harness] = merged_h
                    else:
                        layer_settings.pop(harness, None)

            if mcp_servers is not None:
                if not isinstance(mcp_servers, dict):
                    raise ValueError("mcp_servers must be an object")
                layer_mcp = layer.setdefault("mcpServers", {})
                for name, entry in mcp_servers.items():
                    _validate_mcp_server_name(name)
                    if entry is None:
                        layer_mcp.pop(name, None)
                        continue
                    if not isinstance(entry, dict):
                        raise ValueError(f"mcpServers.{name} must be an object")
                    existing_entry = copy.deepcopy(layer_mcp.get(name, {}))
                    if "enabled" in entry:
                        if not isinstance(entry["enabled"], bool):
                            raise ValueError(f"mcpServers.{name}.enabled must be a boolean")
                        existing_entry["enabled"] = entry["enabled"]
                    if "spec" in entry and entry["spec"] is not None:
                        existing_entry["spec"] = _validate_mcp_server_spec(name, entry["spec"])
                    elif "spec" not in existing_entry and existing_entry.get("enabled", True):
                        if entry.get("enabled") is not False:
                            raise ValueError(
                                f"mcpServers.{name}.spec is required when enabling a new server"
                            )
                    layer_mcp[name] = existing_entry
                if len(layer_mcp) > MAX_LAUNCH_MCP_SERVERS:
                    raise ValueError(
                        f"launchConfig.mcpServers exceeds limit of {MAX_LAUNCH_MCP_SERVERS}"
                    )

            if hub_grants is not None:
                if not isinstance(hub_grants, dict):
                    raise ValueError("hub_grants must be an object")
                layer_grants = layer.setdefault("hubGrants", {})
                for raw_target, effect in hub_grants.items():
                    target = _validate_hub_grant_target(raw_target)
                    if effect is None:
                        layer_grants.pop(target, None)
                        continue
                    if effect not in ("allow", "deny"):
                        raise ValueError(
                            f"hubGrants.{target} effect must be 'allow', 'deny', or null"
                        )
                    layer_grants[target] = effect
                if len(layer_grants) > MAX_LAUNCH_HUB_GRANTS:
                    raise ValueError(
                        f"launchConfig.hubGrants exceeds limit of {MAX_LAUNCH_HUB_GRANTS}"
                    )

            if skills is not None:
                if not isinstance(skills, dict):
                    raise ValueError("skills must be an object")
                layer_skills = layer.setdefault("skills", {})
                for name, entry in skills.items():
                    _validate_skill_name(name)
                    if entry is None:
                        layer_skills.pop(name, None)
                        continue
                    if not isinstance(entry, dict):
                        raise ValueError(f"skills.{name} must be an object")
                    existing_skill = copy.deepcopy(layer_skills.get(name, {}))
                    if "enabled" in entry:
                        if not isinstance(entry["enabled"], bool):
                            raise ValueError(f"skills.{name}.enabled must be a boolean")
                        existing_skill["enabled"] = entry["enabled"]
                    if "content" in entry and entry["content"] is not None:
                        existing_skill["content"] = _validate_skill_content(name, entry["content"])
                    layer_skills[name] = existing_skill
                if len(layer_skills) > MAX_LAUNCH_SKILLS:
                    raise ValueError(f"launchConfig.skills exceeds limit of {MAX_LAUNCH_SKILLS}")

            doc["scopes"][scope_key] = layer
            return copy.deepcopy(layer)

        return self._mutate(_mut)

    def _cascade_scopes(
        self,
        doc: dict[str, Any],
        *,
        project: str | None = None,
        group_ids: list[str] | None = None,
        agent_id: str | None = None,
    ) -> list[str]:
        chain = ["defaults"]
        if project and _SCOPE_ID_RE.fullmatch(project):
            chain.append(f"project:{project}")
        effective_groups: list[str]
        if group_ids is not None:
            effective_groups = list(group_ids)
        elif agent_id:
            effective_groups = list(doc["agentGroups"].get(agent_id, []))
        else:
            effective_groups = []
        if not doc["multiGroupMode"] and len(effective_groups) > 1:
            effective_groups = effective_groups[:1]
        for gid in effective_groups:
            if gid in doc["groups"] or f"group:{gid}" in doc["scopes"]:
                scope_key = f"group:{gid}"
                if scope_key not in chain:
                    chain.append(scope_key)
        if agent_id and _SCOPE_ID_RE.fullmatch(agent_id):
            chain.append(f"agent:{agent_id}")
        return chain

    def resolve_effective_view(
        self,
        *,
        harness: str,
        project: str | None = None,
        group_ids: list[str] | None = None,
        agent_id: str | None = None,
    ) -> dict[str, Any]:
        """Resolve both the wire `launchConfig` v1 payload and per-item cascade provenance."""
        doc = self._load()
        chain = self._cascade_scopes(
            doc, project=project, group_ids=group_ids, agent_id=agent_id
        )
        target_scope = chain[-1]

        # 1. Settings (shipped harness defaults -> cascade layers)
        settings_val: dict[str, Any] = {}
        settings_prov: dict[str, dict[str, Any]] = {}
        shipped = SHIPPED_HARNESS_DEFAULTS.get(harness, {})
        for k, v in shipped.items():
            settings_val[k] = copy.deepcopy(v)
            settings_prov[k] = {"source": "shipped", "overridden": False}

        for scope_key in chain:
            layer = doc["scopes"].get(scope_key, {})
            h_patch = (layer.get("settings") or {}).get(harness)
            if isinstance(h_patch, dict):
                settings_val = _deep_merge_settings(settings_val, h_patch)
                for k, v in h_patch.items():
                    if v is None:
                        settings_prov.pop(k, None)
                    else:
                        settings_prov[k] = {
                            "source": scope_key,
                            "overridden": scope_key == target_scope and target_scope != "defaults",
                        }

        # 2. Custom non-Hub MCP servers
        mcp_merged: dict[str, dict[str, Any]] = {}
        mcp_prov: dict[str, dict[str, Any]] = {}
        for scope_key in chain:
            layer = doc["scopes"].get(scope_key, {})
            for name, entry in (layer.get("mcpServers") or {}).items():
                cur = copy.deepcopy(mcp_merged.get(name, {}))
                if "spec" in entry and entry["spec"] is not None:
                    cur["spec"] = copy.deepcopy(entry["spec"])
                if "enabled" in entry:
                    cur["enabled"] = bool(entry["enabled"])
                elif "enabled" not in cur:
                    cur["enabled"] = True
                mcp_merged[name] = cur
                mcp_prov[name] = {
                    "source": scope_key,
                    "overridden": scope_key == target_scope and target_scope != "defaults",
                    "enabled": bool(cur.get("enabled", True)),
                }

        resolved_mcp: dict[str, dict[str, Any]] = {}
        for name in sorted(mcp_merged):
            entry = mcp_merged[name]
            if entry.get("enabled", True) and isinstance(entry.get("spec"), dict):
                _validate_mcp_server_name(name)
                resolved_mcp[name] = _validate_mcp_server_spec(name, entry["spec"])

        # 3. Shared MCP Hub grants (higher tier wins; within same tier, deny wins over allow)
        grants_val: dict[str, str] = {}
        grants_prov: dict[str, dict[str, Any]] = {}
        for scope_key in chain:
            layer = doc["scopes"].get(scope_key, {})
            for target, effect in (layer.get("hubGrants") or {}).items():
                if effect in ("allow", "deny"):
                    grants_val[target] = effect
                    grants_prov[target] = {
                        "source": scope_key,
                        "effect": effect,
                        "overridden": scope_key == target_scope and target_scope != "defaults",
                    }
        resolved_grants = [
            {"target": target, "effect": grants_val[target]}
            for target in sorted(grants_val)
        ]

        # 4. Launch-local skills
        skills_merged: dict[str, dict[str, Any]] = {}
        skills_prov: dict[str, dict[str, Any]] = {}
        for scope_key in chain:
            layer = doc["scopes"].get(scope_key, {})
            for name, entry in (layer.get("skills") or {}).items():
                cur = copy.deepcopy(skills_merged.get(name, {}))
                if "content" in entry and entry["content"] is not None:
                    cur["content"] = entry["content"]
                if "enabled" in entry:
                    cur["enabled"] = bool(entry["enabled"])
                elif "enabled" not in cur:
                    cur["enabled"] = True
                skills_merged[name] = cur
                skills_prov[name] = {
                    "source": scope_key,
                    "enabled": bool(cur.get("enabled", True)),
                    "overridden": scope_key == target_scope and target_scope != "defaults",
                }

        resolved_skills: list[dict[str, str]] = []
        for name in sorted(skills_merged):
            entry = skills_merged[name]
            if entry.get("enabled", True) and isinstance(entry.get("content"), str):
                _validate_skill_name(name)
                content = _validate_skill_content(name, entry["content"])
                resolved_skills.append({"name": name, "content": content})

        # Fail-closed final merged bounds check (matching Phase 1 Rust/Zod).
        if settings_val:
            _validate_settings_size(settings_val)
        if len(resolved_mcp) > MAX_LAUNCH_MCP_SERVERS:
            raise ValueError(
                f"launchConfig.mcpServers exceeds limit of {MAX_LAUNCH_MCP_SERVERS}"
            )
        if len(resolved_grants) > MAX_LAUNCH_HUB_GRANTS:
            raise ValueError(
                f"launchConfig.hubGrants exceeds limit of {MAX_LAUNCH_HUB_GRANTS}"
            )
        if len(resolved_skills) > MAX_LAUNCH_SKILLS:
            raise ValueError(
                f"launchConfig.skills exceeds limit of {MAX_LAUNCH_SKILLS}"
            )

        launch_config: dict[str, Any] | None = None
        if settings_val or resolved_mcp or resolved_grants or resolved_skills:
            launch_config = {"version": LAUNCH_CONFIG_VERSION}
            if settings_val:
                launch_config["settings"] = settings_val
            if resolved_mcp:
                launch_config["mcpServers"] = resolved_mcp
            if resolved_grants:
                launch_config["hubGrants"] = resolved_grants
            if resolved_skills:
                launch_config["skills"] = resolved_skills

        return {
            "harness": harness,
            "cascade": chain,
            "launchConfig": launch_config,
            "provenance": {
                "settings": settings_prov,
                "mcpServers": mcp_prov,
                "hubGrants": grants_prov,
                "skills": skills_prov,
            },
        }

    def resolve_launch_config(
        self,
        *,
        harness: str,
        project: str | None = None,
        group_ids: list[str] | None = None,
        agent_id: str | None = None,
    ) -> dict[str, Any] | None:
        """Resolve one bounded wire `launchConfig` v1 dict, or `None` when empty."""
        return self.resolve_effective_view(
            harness=harness,
            project=project,
            group_ids=group_ids,
            agent_id=agent_id,
        )["launchConfig"]
