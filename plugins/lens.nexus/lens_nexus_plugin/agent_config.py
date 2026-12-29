"""Lens Nexus plugin hierarchical agent launch-config store and resolver.

The Nexus plugin owns the revision 2 cascade matching Operator's layering order (later wins):
`defaults -> role:<id> -> project:<pid>/role:<rid> -> [legacy group:<gid>] -> agent:<aid> -> project:<pid> -> project:<pid>/agent:<aid>`,
stored privately inside `host.storage` (`storage.json`, `0700` dir, `0600` atomic file)
without ever mutating global user harness configs (`~/.claude`, `~/.codex`, `~/.gemini`,
`~/.config/opencode`) or shared git repositories.

At launch or resume, the plugin resolves one bounded `launchConfig` revision 1 payload matching Nexus's
`nexus_contracts::LaunchConfig` and hands it over to the daemon broker.
"""

from __future__ import annotations

import copy
import getpass
import hashlib
import json
import os
import re
import threading
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from lens_nexus_plugin.agent_skills import parse_skill_metadata

# Key under the plugin's existing `host.storage` KV store (`storage.json`, locked + atomic 0600).
AGENT_CONFIG_STORAGE_KEY = "agentConfig"
AGENT_CONFIG_LEGACY_BACKUP_KEY = "agentConfigLegacyBackup"

# Stored document schema version (revision 2: Role -> Agent -> Project layering + multi-project members).
AGENT_CONFIG_SCHEMA_VERSION = 2

# Wire `LaunchConfig` contract version handed to Nexus (remains revision 1; Nexus is unopinionated).
LAUNCH_CONFIG_VERSION = 1
MAX_LAUNCH_SETTINGS_BYTES = 64 * 1024
MAX_LAUNCH_MCP_SERVERS = 32
MAX_LAUNCH_HUB_GRANTS = 64
MAX_LAUNCH_SKILLS = 32
MAX_LAUNCH_SKILL_BYTES = 64 * 1024
MAX_LAUNCH_INSTRUCTIONS_BYTES = 64 * 1024
MAX_INSTRUCTIONS_HISTORY = 50
MAX_INSTRUCTIONS_AUTHOR_LEN = 120

TEAM_RULES_FILENAME = "team-rules.md"
BASE_SKILL_NAME = "lens-projects"
#: Stands for an agent that has no id yet.
_UNBORN_AGENT_ID = "new-agent"
GLOBAL_ROLE_DEFAULTS_FILENAME = "role-defaults.json"
PROJECT_ROLES_FILENAME = "roles.json"
TEAM_ROLES_FILENAME = "team-roles.json"
DEFAULT_PROJECT_BASE_SKILLS = ("nexus-bus", "lens-commands")
#: Single registry of bundled Lens skills delivered to every agent via `launchConfig.skills`.
#: Add a new skill directory under `plugins/lens.nexus/skills/` and one entry here.
BUNDLED_LENS_SKILLS: tuple[str, ...] = (
    "lens-commands",
    "lens-pages",
    "lens-mockups",
)
BUNDLED_SKILLS_DIR = Path(__file__).resolve().parents[1] / "skills"
HARNESS_HOME_SKILL_DIRS: dict[str, tuple[str, ...]] = {
    "claude": (".claude/skills",),
    "codex": (".codex/skills", ".agents/skills"),
    "agy": (".agents/skills", ".gemini/skills"),
    "opencode": (".opencode/skills", ".config/opencode/skills", ".agents/skills"),
    "hermes": (".hermes/skills",),
}
MAX_ROLE_BUNDLE_FILE_BYTES = 256 * 1024

SUPPORTED_HARNESSES = ("claude", "agy", "codex", "opencode", "hermes")
LOCKED_MCP_SERVERS = frozenset({"nexus-bus", "nexus_bus"})
LOCKED_SKILLS = frozenset({"nexus-bus"})

BUILTIN_ROLE_METADATA: dict[str, tuple[str, str]] = {
    "pm": ("PM", "Hands out the work and answers for the plan."),
    "designer": ("Designer", "Draws first, builds after a yes."),
    "builder-backend": ("Builder backend", "Builds backend changes on a branch of their own."),
    "builder-ui": ("Builder UI", "Builds interface changes on a branch of their own."),
    "reviewer": (
        "Reviewer",
        "Checks the code and the builder's change document, edits where needed, and passes or stops it.",
    ),
    "evaluator": ("Evaluator", "Tests behaviour and checks quality before release."),
    "integrator": ("Integrator", "Brings passed changes into main and nothing else."),
    "researcher": ("Researcher", "Finds out, with sources, and says what is not known."),
    "assistant": ("Assistant", "Helps across project work as asked."),
}

# Agent-safe defaults shipped by the plugin so Operator's global ~/.claude/settings.json
# never needs agent-specific workarounds.
SHIPPED_HARNESS_DEFAULTS: dict[str, dict[str, Any]] = {
    "claude": {"promptSuggestionEnabled": False},
}

_MCP_SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_SKILL_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_GROUP_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
_ROLE_ID_RE = re.compile(r"^(?:[a-z0-9][a-z0-9_-]{0,63}|[a-z0-9][a-z0-9._-]{0,48}:[a-z0-9][a-z0-9_-]{0,48})$")
_SAFE_PROJECT_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,96}$")
_HUB_GRANT_TARGET_RE = re.compile(
    r"^(\*|[A-Za-z0-9_-]{1,64}(/[A-Za-z0-9_-]{1,64})?)$"
)
_SCOPE_ID_RE = re.compile(r"^[^\s/\\\x00-\x1f\x7f-\x9f]{1,128}$")


class ProjectMemberRoleConflict(ValueError):
    """Optimistic concurrency mismatch on a per-project member role write."""


def _normalized_server_key(name: str) -> str:
    return name.strip().lower().replace("-", "_")


def _validate_scope_segment(ident: str, label: str) -> str:
    if (
        not isinstance(ident, str)
        or not _SCOPE_ID_RE.fullmatch(ident)
        or ident in (".", "..")
    ):
        raise ValueError(f"invalid {label} {ident!r}")
    return ident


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


def _user_skill_search_dirs(harness: str | None, home: Path) -> tuple[Path, ...]:
    """Return the home skill folders the given harness actually reads."""
    key = (harness or "").strip().lower()
    if key == "antigravity":
        key = "agy"
    dirs: list[Path] = [home / rel for rel in HARNESS_HOME_SKILL_DIRS.get(key, ())]
    if key == "codex":
        codex_home = os.environ.get("CODEX_HOME", "").strip()
        if codex_home:
            dirs.append(Path(codex_home) / "skills")
    elif key == "opencode":
        xdg = os.environ.get("XDG_CONFIG_HOME", "").strip()
        if xdg:
            dirs.append(Path(xdg) / "opencode" / "skills")
    return tuple(dirs)


def _user_has_skill(name: str, search_dirs: tuple[Path, ...]) -> bool:
    for root in search_dirs:
        if os.path.lexists(root / name):
            return True
    return False


def load_bundled_lens_skills(
    harness: str | None,
    *,
    home: Path | None = None,
    skills_dir: Path | None = None,
) -> list[dict[str, str]]:
    """Load bundled Lens skills for `launchConfig.skills`, skipping any name the user already owns."""
    if not harness:
        return []
    key = harness.strip().lower()
    if key == "antigravity":
        key = "agy"
    if key not in HARNESS_HOME_SKILL_DIRS:
        return []
    base_dir = skills_dir if skills_dir is not None else BUNDLED_SKILLS_DIR
    user_home = home if home is not None else Path.home()
    search_dirs = _user_skill_search_dirs(key, user_home)
    loaded: list[dict[str, str]] = []
    for name in BUNDLED_LENS_SKILLS:
        if _user_has_skill(name, search_dirs):
            continue
        skill_md = base_dir / name / "SKILL.md"
        if not skill_md.is_file():
            continue
        raw = skill_md.read_text(encoding="utf-8")
        content = _validate_skill_content(name, raw)
        loaded.append({"name": name, "content": content})
    return loaded


def _validate_skill_from(name: str, said: Any) -> str:
    """Where the page was taken from: an address or a few words. Agents never get it."""
    if not isinstance(said, str) or not said.strip() or len(said) > 2048 or not said.isprintable():
        raise ValueError(f"skills.{name}.from must be one short line")
    return said.strip()


def _validate_settings_size(settings: dict[str, Any]) -> None:
    encoded = json.dumps(settings, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_LAUNCH_SETTINGS_BYTES:
        raise ValueError(
            f"launchConfig.settings exceeds {MAX_LAUNCH_SETTINGS_BYTES} byte limit ({len(encoded)} bytes)"
        )


def _validate_instructions_text(text: Any, *, field_name: str = "instructions") -> str:
    if not isinstance(text, str):
        raise ValueError(f"{field_name} must be a string")
    if "\x00" in text:
        raise ValueError(f"{field_name} cannot contain NUL bytes")
    if len(text.encode("utf-8")) > MAX_LAUNCH_INSTRUCTIONS_BYTES:
        raise ValueError(
            f"{field_name} exceeds {MAX_LAUNCH_INSTRUCTIONS_BYTES} byte limit"
        )
    return text


def _default_instructions_author() -> str:
    try:
        user = getpass.getuser().strip()
        if user:
            return user[:MAX_INSTRUCTIONS_AUTHOR_LEN]
    except Exception:
        pass
    return "user"


def _normalize_instructions_author(author: str | None) -> str:
    if author is None:
        return _default_instructions_author()
    if not isinstance(author, str):
        raise ValueError("instructionsAuthor must be a string")
    cleaned = author.strip()
    if not cleaned:
        return _default_instructions_author()
    if len(cleaned) > MAX_INSTRUCTIONS_AUTHOR_LEN or any(
        ord(ch) < 0x20 or ord(ch) == 0x7F for ch in cleaned
    ):
        raise ValueError(
            f"instructionsAuthor must be a single line up to {MAX_INSTRUCTIONS_AUTHOR_LEN} characters"
        )
    return cleaned


def _normalize_instructions_history(raw: Any) -> list[dict[str, Any]]:
    """Sanitize a stored chronological instructions version list (`{id, seq, at, by, size, body}`)."""
    if not isinstance(raw, list):
        return []
    entries: list[dict[str, Any]] = []
    last_seq = 0
    for item in raw:
        if not isinstance(item, dict):
            continue
        vid = item.get("id")
        seq = item.get("seq")
        at = item.get("at")
        by = item.get("by")
        body = item.get("body")
        if (
            not isinstance(vid, str)
            or not vid.strip()
            or isinstance(seq, bool)
            or not isinstance(seq, int)
            or seq <= last_seq
            or isinstance(at, bool)
            or not isinstance(at, int)
            or at < 0
            or not isinstance(by, str)
            or not by.strip()
            or not isinstance(body, str)
            or "\x00" in body
        ):
            continue
        body_bytes = body.encode("utf-8")
        if len(body_bytes) > MAX_LAUNCH_INSTRUCTIONS_BYTES:
            continue
        last_seq = seq
        entries.append(
            {
                "id": vid.strip(),
                "seq": seq,
                "at": at,
                "by": by.strip()[:MAX_INSTRUCTIONS_AUTHOR_LEN],
                "size": len(body_bytes),
                "body": body,
            }
        )
    if len(entries) > MAX_INSTRUCTIONS_HISTORY:
        entries = entries[-MAX_INSTRUCTIONS_HISTORY:]
    return entries


def _validate_role_id(role_id: str) -> str:
    if not isinstance(role_id, str):
        raise ValueError(f"invalid role id {role_id!r}")
    clean = role_id.strip().lower()
    if not _ROLE_ID_RE.fullmatch(clean):
        raise ValueError(f"invalid role id {role_id!r}")
    return clean


def _scope_kind(scope_key: str) -> str:
    if scope_key == "shipped":
        return "shipped"
    if scope_key == "defaults":
        return "defaults"
    if scope_key.startswith("role:"):
        return "role"
    if scope_key.startswith("group:"):
        return "group"
    if scope_key.startswith("agent:"):
        return "agent"
    if scope_key.startswith("project:"):
        rest = scope_key[len("project:") :]
        if "/role:" in rest:
            return "project_role"
        if "/agent:" in rest:
            return "project_agent"
        return "project"
    return "unknown"


def _is_project_override_scope(scope_key: str) -> bool:
    return _scope_kind(scope_key) in ("project", "project_agent")


def _scope_layer_is_empty(layer: dict[str, Any] | None) -> bool:
    if not isinstance(layer, dict):
        return True
    for bucket in ("settings", "mcpServers", "hubGrants", "skills"):
        if layer.get(bucket):
            return False
    inst = layer.get("instructions")
    return not (isinstance(inst, str) and bool(inst.strip()))


def summarize_mcp_server_spec(spec: dict[str, Any]) -> tuple[str, str]:
    """Return `(type, muted_summary)` for a custom MCP server spec without exposing secrets,
    env vars, headers, args, userinfo, paths, or query parameters."""
    server_type = "http" if spec.get("type") == "http" or "url" in spec else "stdio"
    if server_type == "http":
        raw_url = spec.get("url")
        if isinstance(raw_url, str) and raw_url.strip():
            try:
                parsed = urlsplit(raw_url.strip())
                scheme = (parsed.scheme or "https").lower()
                host = parsed.hostname or ""
                if host:
                    port_part = f":{parsed.port}" if parsed.port is not None else ""
                    return "http", f"{scheme}://{host}{port_part}"
            except ValueError:
                pass
        return "http", ""
    raw_cmd = spec.get("command")
    cmd = raw_cmd.strip() if isinstance(raw_cmd, str) else ""
    return "stdio", cmd


def evaluate_skill_warnings(
    effective_view: dict[str, Any],
    *,
    discovered_skills: Iterable[dict[str, Any]] | None = None,
    known_hub_providers: Iterable[str] | None = None,
    known_custom_mcp_servers: Iterable[str] | None = None,
    agent_id: str | None = None,
) -> list[dict[str, Any]]:
    """Compute non-blocking skill tool requirement warnings (D-120a).

    Inspects every effectively enabled skill's `allowed-tools` / `requiredMcpServers` and flags
    any required MCP server that is not currently enabled, returning a structured one-click
    `Turn on` action when the server is a known Hub provider or configured custom MCP server.
    Never auto-enables anything silently.
    """
    provenance = effective_view.get("provenance") or {}
    skills_prov: dict[str, dict[str, Any]] = provenance.get("skills") or {}
    mcp_prov: dict[str, dict[str, Any]] = provenance.get("mcpServers") or {}
    grants_prov: dict[str, dict[str, Any]] = provenance.get("hubGrants") or {}
    role_bundle = effective_view.get("roleBundle") or {}
    launch_config = effective_view.get("launchConfig") or {}

    # 1. Determine effectively enabled skills (preserving canonical casing)
    enabled_skills: dict[str, str] = {}
    for name, info in skills_prov.items():
        if isinstance(name, str) and isinstance(info, dict) and info.get("enabled") is True:
            enabled_skills[name.lower()] = name
    for name in role_bundle.get("effectiveSkills") or []:
        if not isinstance(name, str) or not name.strip():
            continue
        key = name.strip().lower()
        prov_entry = skills_prov.get(name.strip())
        if prov_entry is not None and prov_entry.get("enabled") is False:
            continue
        enabled_skills.setdefault(key, name.strip())

    if not enabled_skills:
        return []

    # 2. Index required MCP servers per skill from inline content and local discovered skills
    required_by_skill: dict[str, set[str]] = {}
    for item in launch_config.get("skills") or []:
        if not isinstance(item, dict):
            continue
        sname = item.get("name")
        content = item.get("content")
        if isinstance(sname, str) and isinstance(content, str):
            parsed = parse_skill_metadata(content, sname)
            if parsed.required_mcp_servers:
                required_by_skill.setdefault(sname.lower(), set()).update(
                    parsed.required_mcp_servers
                )

    for item in discovered_skills or ():
        if not isinstance(item, dict):
            continue
        sname = item.get("name")
        reqs = item.get("requiredMcpServers") or ()
        if isinstance(sname, str) and reqs:
            bucket = required_by_skill.setdefault(sname.lower(), set())
            for srv in reqs:
                if isinstance(srv, str) and srv.strip():
                    bucket.add(srv.strip())

    # 3. Compute currently active servers/providers and known libraries
    active_custom_mcp = {
        name.lower()
        for name, info in mcp_prov.items()
        if isinstance(info, dict) and info.get("enabled") is True
    }
    hub_grant_effects = {
        target.lower(): info.get("effect")
        for target, info in grants_prov.items()
        if isinstance(target, str) and isinstance(info, dict)
    }
    hub_wildcard_allow = hub_grant_effects.get("*") == "allow"

    known_hub_map: dict[str, str] = {}
    for pid in known_hub_providers or ():
        if isinstance(pid, str) and pid.strip():
            clean_pid = pid.strip().split("/", 1)[0].split("__", 1)[0].strip()
            if clean_pid and clean_pid != "*":
                known_hub_map[clean_pid.lower()] = clean_pid
    for target in grants_prov:
        if isinstance(target, str) and target.strip() and target != "*":
            pid = target.strip().split("/", 1)[0].split("__", 1)[0].strip()
            if pid and pid != "*":
                known_hub_map.setdefault(pid.lower(), pid)

    known_custom_map: dict[str, str] = {}
    for cname in known_custom_mcp_servers or ():
        if isinstance(cname, str) and cname.strip():
            known_custom_map[cname.strip().lower()] = cname.strip()
    for cname in mcp_prov:
        if isinstance(cname, str) and cname.strip():
            known_custom_map.setdefault(cname.strip().lower(), cname.strip())

    eff_project = effective_view.get("projectId")
    eff_role = effective_view.get("roleId")
    if isinstance(eff_project, str) and eff_project and isinstance(agent_id, str) and agent_id:
        action_scope = f"project:{eff_project}/agent:{agent_id}"
    elif isinstance(agent_id, str) and agent_id:
        action_scope = f"agent:{agent_id}"
    elif isinstance(eff_role, str) and eff_role:
        action_scope = f"role:{eff_role}"
    else:
        action_scope = "defaults"

    def _is_server_enabled(srv_lower: str) -> bool:
        if srv_lower in LOCKED_MCP_SERVERS:
            return True
        if srv_lower in active_custom_mcp:
            return True
        direct = hub_grant_effects.get(srv_lower)
        if direct == "allow":
            return True
        if direct == "deny":
            return False
        if hub_grant_effects.get(f"{srv_lower}__*") == "allow":
            return True
        slash_prefix = f"{srv_lower}/"
        dunder_prefix = f"{srv_lower}__"
        if any(
            (t.startswith(slash_prefix) or t.startswith(dunder_prefix)) and eff == "allow"
            for t, eff in hub_grant_effects.items()
        ):
            return True
        return hub_wildcard_allow

    warnings: list[dict[str, Any]] = []
    for skill_key in sorted(enabled_skills):
        skill_name = enabled_skills[skill_key]
        reqs = required_by_skill.get(skill_key)
        if not reqs:
            continue
        for srv in sorted(reqs):
            srv_lower = srv.lower()
            if _is_server_enabled(srv_lower):
                continue
            if srv_lower in known_hub_map:
                target_id = known_hub_map[srv_lower]
                reason = (
                    "denied_by_hub_grant"
                    if hub_grant_effects.get(srv_lower) == "deny"
                    else "not_enabled"
                )
                warnings.append(
                    {
                        "skill": skill_name,
                        "server": target_id,
                        "kind": "hub_provider",
                        "reason": reason,
                        # Hub grants are owned exclusively by Nexus MCP Hub
                        # (`nexus.mcp_grants_*`), never written to agentConfig scopes.
                        "action": None,
                    }
                )
            elif srv_lower in known_custom_map:
                target_name = known_custom_map[srv_lower]
                reason = (
                    "disabled_in_scope"
                    if target_name in mcp_prov and mcp_prov[target_name].get("enabled") is False
                    else "not_enabled"
                )
                warnings.append(
                    {
                        "skill": skill_name,
                        "server": target_name,
                        "kind": "custom_mcp",
                        "reason": reason,
                        "action": {
                            "scope": action_scope,
                            "field": "mcpServers",
                            "target": target_name,
                            "value": {"enabled": True},
                        },
                    }
                )
            else:
                warnings.append(
                    {
                        "skill": skill_name,
                        "server": srv,
                        "kind": "unknown",
                        "reason": "not_configured",
                        "action": None,
                    }
                )
    return warnings


def _read_disk_json(path: Path) -> dict[str, Any] | None:
    """Read one bounded JSON object from disk without following symlinks."""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        for parent in (path.parent, path.parent.parent):
            if parent.is_symlink():
                return None
        raw = path.read_bytes()
        if len(raw) > MAX_ROLE_BUNDLE_FILE_BYTES:
            return None
        parsed = json.loads(raw.decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return None


def _extract_durable_role_scope(bundle: Any) -> dict[str, Any]:
    """Extract validated MCP server and Hub grant entries from one durable role bundle."""
    if not isinstance(bundle, dict):
        return {}
    out: dict[str, Any] = {}
    raw_mcp = bundle.get("mcpServers")
    if isinstance(raw_mcp, dict) and raw_mcp:
        mcp_clean: dict[str, dict[str, Any]] = {}
        for name, entry in raw_mcp.items():
            if not isinstance(name, str) or not isinstance(entry, dict):
                continue
            try:
                _validate_mcp_server_name(name)
            except ValueError:
                continue
            item: dict[str, Any] = {}
            if "enabled" in entry and isinstance(entry["enabled"], bool):
                item["enabled"] = entry["enabled"]
            if "spec" in entry and isinstance(entry["spec"], dict):
                try:
                    item["spec"] = _validate_mcp_server_spec(name, entry["spec"])
                except ValueError:
                    continue
            if item:
                mcp_clean[name] = item
        if mcp_clean:
            out["mcpServers"] = mcp_clean

    raw_grants = bundle.get("hubGrants")
    if isinstance(raw_grants, dict) and raw_grants:
        grants_clean: dict[str, str] = {}
        for target, effect in raw_grants.items():
            if not isinstance(target, str) or effect not in ("allow", "deny"):
                continue
            try:
                clean_target = _validate_hub_grant_target(target)
            except ValueError:
                continue
            grants_clean[clean_target] = effect
        if grants_clean:
            out["hubGrants"] = grants_clean

    skills_clean: dict[str, dict[str, Any]] = {}
    for raw_name in bundle.get("disabledSkills") or []:
        if not isinstance(raw_name, str):
            continue
        clean_name = raw_name.strip().lower()
        if _SKILL_NAME_RE.fullmatch(clean_name):
            skills_clean[clean_name] = {"enabled": False}
    for raw_name in bundle.get("skills") or []:
        if not isinstance(raw_name, str):
            continue
        clean_name = raw_name.strip().lower()
        if _SKILL_NAME_RE.fullmatch(clean_name):
            skills_clean[clean_name] = {"enabled": True}
    if skills_clean:
        out["skills"] = skills_clean
    return out


def _resolve_team_roles_doc_from_disk(
    home: Path,
    project_id: str,
    global_doc: dict[str, Any] | None,
) -> tuple[bool, list[str], dict[str, dict[str, Any]], dict[str, str]]:
    """Read effective project roles from ``team-roles.json`` when present, falling back to ``roles.json``.

    Returns ``(is_team_roles, base_skills, bundles_by_role_id, labels_by_role_id)``.
    When ``is_team_roles`` is True, each bundle in ``bundles_by_role_id`` is ALREADY
    the full effective bundle (global defaults + project delta, with disabled jobs excluded).
    """
    team_doc = _read_disk_json(home / "projects" / project_id / TEAM_ROLES_FILENAME)
    if isinstance(team_doc, dict):
        base_raw = team_doc.get("base") if isinstance(team_doc.get("base"), dict) else {}
        base_add = [s.strip() for s in (base_raw.get("skillsAdd") or []) if isinstance(s, str) and s.strip()]
        base_rm = {s.strip() for s in (base_raw.get("skillsRemove") or []) if isinstance(s, str) and s.strip()}
        base_skills = [s for s in DEFAULT_PROJECT_BASE_SKILLS if s not in base_rm]
        for s in base_add:
            if s not in base_skills:
                base_skills.append(s)

        global_roles = (
            global_doc.get("roles")
            if isinstance(global_doc, dict) and isinstance(global_doc.get("roles"), dict)
            else {}
        )
        raw_deltas = team_doc.get("roles") if isinstance(team_doc.get("roles"), dict) else {}
        local_roles = team_doc.get("localRoles") if isinstance(team_doc.get("localRoles"), dict) else {}
        uses_list = team_doc.get("uses") if isinstance(team_doc.get("uses"), list) else []

        role_ids: list[str] = []
        for candidate in list(uses_list) + list(raw_deltas.keys()) + list(global_roles.keys()):
            if isinstance(candidate, str) and candidate.strip():
                rid = candidate.strip().lower()
                if rid not in role_ids:
                    role_ids.append(rid)

        bundles: dict[str, dict[str, Any]] = {}
        labels: dict[str, str] = {}
        for rid in role_ids:
            g_bundle = global_roles.get(rid) if isinstance(global_roles.get(rid), dict) else {}
            delta = raw_deltas.get(rid) if isinstance(raw_deltas.get(rid), dict) else {}
            loc = local_roles.get(rid) if isinstance(local_roles.get(rid), dict) else {}

            lbl = delta.get("label") or loc.get("label")
            if not lbl and isinstance(delta.get("knownAs"), dict):
                lbl = delta["knownAs"].get("label")
            if isinstance(lbl, str) and lbl.strip():
                labels[rid] = lbl.strip()

            skills_rm = {s.strip() for s in (delta.get("skillsRemove") or []) if isinstance(s, str) and s.strip()}
            eff_skills = [
                s.strip()
                for s in (g_bundle.get("skills") or [])
                if isinstance(s, str) and s.strip() and s.strip() not in skills_rm
            ]
            for s in (delta.get("skillsAdd") or []):
                if isinstance(s, str) and s.strip() and s.strip() not in eff_skills:
                    eff_skills.append(s.strip())

            dis_rm = {s.strip() for s in (delta.get("disabledSkillsRemove") or []) if isinstance(s, str) and s.strip()}
            eff_dis = [
                s.strip()
                for s in (g_bundle.get("disabledSkills") or [])
                if isinstance(s, str) and s.strip() and s.strip() not in dis_rm
            ]
            for s in (delta.get("disabledSkillsAdd") or []):
                if isinstance(s, str) and s.strip() and s.strip() not in eff_dis:
                    eff_dis.append(s.strip())
            dis_set = set(eff_dis)
            eff_skills = [s for s in eff_skills if s not in dis_set]

            eff_grants: dict[str, Any] = {}
            if isinstance(g_bundle.get("hubGrants"), dict):
                eff_grants.update(g_bundle["hubGrants"])
            for k in (delta.get("hubGrantsRemove") or []):
                eff_grants.pop(k, None)
            if isinstance(delta.get("hubGrants"), dict):
                eff_grants.update(delta["hubGrants"])

            eff_mcp: dict[str, Any] = {}
            if isinstance(g_bundle.get("mcpServers"), dict):
                eff_mcp.update(g_bundle["mcpServers"])
            for k in (delta.get("mcpServersRemove") or []):
                eff_mcp.pop(k, None)
            if isinstance(delta.get("mcpServers"), dict):
                eff_mcp.update(delta["mcpServers"])

            jobs_map: dict[str, str] = {}
            for j in (g_bundle.get("jobs") or []):
                if isinstance(j, dict) and isinstance(j.get("name"), str) and j["name"].strip():
                    jobs_map[j["name"].strip()] = "one" if j.get("run") == "one" else "each"
            for jname in (delta.get("jobsRemove") or []):
                if isinstance(jname, str):
                    jobs_map.pop(jname.strip(), None)
            for j in (delta.get("jobsAdd") or []):
                if isinstance(j, dict) and isinstance(j.get("name"), str) and j["name"].strip():
                    jobs_map[j["name"].strip()] = "one" if j.get("run") == "one" else "each"
            if isinstance(delta.get("jobsRun"), dict):
                for jname, rmode in delta["jobsRun"].items():
                    if isinstance(jname, str) and jname.strip() in jobs_map:
                        jobs_map[jname.strip()] = "one" if rmode == "one" else "each"
            disabled_jobs = {j.strip() for j in (delta.get("jobsDisabled") or []) if isinstance(j, str) and j.strip()}
            eff_jobs = [
                {"name": jname, "run": rmode}
                for jname, rmode in jobs_map.items()
                if jname not in disabled_jobs
            ]

            bundles[rid] = {
                "skills": eff_skills,
                "disabledSkills": eff_dis,
                "hubGrants": eff_grants,
                "mcpServers": eff_mcp,
                "jobs": eff_jobs,
            }
        return True, base_skills, bundles, labels

    proj_doc = _read_disk_json(home / "projects" / project_id / PROJECT_ROLES_FILENAME)
    if not isinstance(proj_doc, dict):
        return False, list(DEFAULT_PROJECT_BASE_SKILLS), {}, {}
    base_skills = list(DEFAULT_PROJECT_BASE_SKILLS)
    if isinstance(proj_doc.get("baseSkills"), list):
        base_skills = [s.strip() for s in proj_doc["baseSkills"] if isinstance(s, str) and s.strip()]
    bundles = {}
    if isinstance(proj_doc.get("roles"), dict):
        for rid, b in proj_doc["roles"].items():
            if isinstance(rid, str) and isinstance(b, dict):
                bundles[rid] = b
    labels = {}
    for key in ("definitions", "customRoles"):
        if isinstance(proj_doc.get(key), list):
            for item in proj_doc[key]:
                if isinstance(item, dict) and isinstance(item.get("id"), str) and isinstance(item.get("label"), str):
                    if item["label"].strip():
                        labels[item["id"].strip()] = item["label"].strip()
    return False, base_skills, bundles, labels


def _load_durable_role_bundles(
    data_home: Path | None,
    *,
    project_id: str | None,
    role_id: str | None,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any]]:
    """Load global role defaults (`role-defaults.json`) and per-project role tailoring
    (`projects/<pid>/roles.json`) directly from `data_home` without importing `lens.domains.projects`."""
    durable_scopes: dict[str, dict[str, Any]] = {}
    base_skills: list[str] = list(DEFAULT_PROJECT_BASE_SKILLS)
    global_skills: list[str] = []
    project_skills: list[str] = []
    disabled_skills: list[str] = []
    merged_jobs: dict[str, dict[str, str]] = {}

    if data_home is not None:
        home = Path(data_home)
        if not home.is_symlink():
            global_doc = _read_disk_json(home / GLOBAL_ROLE_DEFAULTS_FILENAME)
            team_roles_active = False
            if project_id and _SAFE_PROJECT_ID_RE.fullmatch(project_id):
                team_roles_active, base_skills, eff_bundles, _ = _resolve_team_roles_doc_from_disk(
                    home, project_id, global_doc
                )
                if team_roles_active:
                    if role_id and _ROLE_ID_RE.fullmatch(role_id):
                        eff_bundle = eff_bundles.get(role_id)
                        if isinstance(eff_bundle, dict):
                            p_scope = _extract_durable_role_scope(eff_bundle)
                            if p_scope:
                                durable_scopes[f"project:{project_id}/role:{role_id}"] = p_scope
                            for s in eff_bundle.get("skills") or []:
                                if isinstance(s, str) and s.strip() and s.strip() not in project_skills:
                                    project_skills.append(s.strip())
                            for s in eff_bundle.get("disabledSkills") or []:
                                if isinstance(s, str) and s.strip() and s.strip() not in disabled_skills:
                                    disabled_skills.append(s.strip())
                            for j in eff_bundle.get("jobs") or []:
                                if isinstance(j, dict) and isinstance(j.get("name"), str) and j["name"].strip():
                                    jname = j["name"].strip()
                                    merged_jobs[jname] = {
                                        "name": jname,
                                        "run": "one" if j.get("run") == "one" else "each",
                                    }

            if not team_roles_active:
                if role_id and _ROLE_ID_RE.fullmatch(role_id):
                    if isinstance(global_doc, dict) and isinstance(global_doc.get("roles"), dict):
                        g_bundle = global_doc["roles"].get(role_id)
                        if isinstance(g_bundle, dict):
                            g_scope = _extract_durable_role_scope(g_bundle)
                            if g_scope:
                                durable_scopes[f"role:{role_id}"] = g_scope
                            for s in g_bundle.get("skills") or []:
                                if isinstance(s, str) and s.strip() and s.strip() not in global_skills:
                                    global_skills.append(s.strip())
                            for j in g_bundle.get("jobs") or []:
                                if isinstance(j, dict) and isinstance(j.get("name"), str) and j["name"].strip():
                                    jname = j["name"].strip()
                                    merged_jobs[jname] = {
                                        "name": jname,
                                        "run": "one" if j.get("run") == "one" else "each",
                                    }

                if project_id and _SAFE_PROJECT_ID_RE.fullmatch(project_id):
                    proj_doc = _read_disk_json(home / "projects" / project_id / PROJECT_ROLES_FILENAME)
                    if isinstance(proj_doc, dict):
                        if isinstance(proj_doc.get("baseSkills"), list):
                            base_skills = [
                                s.strip()
                                for s in proj_doc["baseSkills"]
                                if isinstance(s, str) and s.strip()
                            ]
                        if role_id and _ROLE_ID_RE.fullmatch(role_id) and isinstance(proj_doc.get("roles"), dict):
                            p_bundle = proj_doc["roles"].get(role_id)
                            if isinstance(p_bundle, dict):
                                p_scope = _extract_durable_role_scope(p_bundle)
                                if p_scope:
                                    durable_scopes[f"project:{project_id}/role:{role_id}"] = p_scope
                                for s in p_bundle.get("skills") or []:
                                    if isinstance(s, str) and s.strip() and s.strip() not in project_skills:
                                        project_skills.append(s.strip())
                                for s in p_bundle.get("disabledSkills") or []:
                                    if isinstance(s, str) and s.strip() and s.strip() not in disabled_skills:
                                        disabled_skills.append(s.strip())
                                for j in p_bundle.get("jobs") or []:
                                    if isinstance(j, dict) and isinstance(j.get("name"), str) and j["name"].strip():
                                        jname = j["name"].strip()
                                        merged_jobs[jname] = {
                                            "name": jname,
                                            "run": "one" if j.get("run") == "one" else "each",
                                        }

    disabled_set = set(disabled_skills)
    effective_skills: list[str] = []
    for s in global_skills:
        if s not in disabled_set and s not in effective_skills:
            effective_skills.append(s)
    for s in project_skills:
        if s not in effective_skills:
            effective_skills.append(s)

    summary = {
        "baseSkills": base_skills,
        "globalSkills": global_skills,
        "projectSkills": project_skills,
        "disabledSkills": disabled_skills,
        "effectiveSkills": effective_skills,
        "jobs": [merged_jobs[k] for k in sorted(merged_jobs)],
    }
    return durable_scopes, summary


def _read_disk_markdown(path: Path) -> tuple[str, str] | None:
    """Read one single-copy `.md` file from disk without following symlinks (D-115)."""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        for parent in (path.parent, path.parent.parent):
            if parent.is_symlink():
                return None
        raw = path.read_bytes()
    except OSError:
        return None
    text = raw.decode("utf-8", errors="replace")
    if "\x00" in text:
        raise ValueError(f"standing instructions file {path.name!r} contains NUL bytes")
    trimmed = text.strip()
    if not trimmed:
        return None
    return trimmed, hashlib.sha256(raw).hexdigest()


def _humanize_role_label(role_id: str) -> str:
    base = role_id.split(":", 1)[-1]
    parts = [p for p in re.split(r"[-_]+", base) if p]
    return " ".join(p.capitalize() for p in parts) if parts else role_id


def _resolve_role_metadata_from_disk(
    data_home: Path | None,
    *,
    project_id: str | None,
    role_id: str,
) -> tuple[str, str]:
    """Resolve `(label, summary)` for one role across built-in defaults, global library, and project overrides."""
    label, summary = BUILTIN_ROLE_METADATA.get(
        role_id, (_humanize_role_label(role_id), "")
    )
    if data_home is not None:
        home = Path(data_home)
        if not home.is_symlink():
            global_doc = _read_disk_json(home / GLOBAL_ROLE_DEFAULTS_FILENAME)
            if isinstance(global_doc, dict):
                g_roles = global_doc.get("roles")
                if isinstance(g_roles, dict) and isinstance(g_roles.get(role_id), dict):
                    g_entry = g_roles[role_id]
                    if isinstance(g_entry.get("label"), str) and g_entry["label"].strip():
                        label = g_entry["label"].strip()
                    if isinstance(g_entry.get("summary"), str) and g_entry["summary"].strip():
                        summary = g_entry["summary"].strip()
                g_defs = global_doc.get("definitions")
                if isinstance(g_defs, list):
                    for item in g_defs:
                        if isinstance(item, dict) and item.get("id") == role_id:
                            if isinstance(item.get("label"), str) and item["label"].strip():
                                label = item["label"].strip()
                            if isinstance(item.get("summary"), str) and item["summary"].strip():
                                summary = item["summary"].strip()
                            break
            if project_id and _SAFE_PROJECT_ID_RE.fullmatch(project_id):
                proj_dir = home / "projects" / project_id
                for fname in (PROJECT_ROLES_FILENAME, TEAM_ROLES_FILENAME):
                    pdoc = _read_disk_json(proj_dir / fname)
                    if not isinstance(pdoc, dict):
                        continue
                    for bucket_key in ("roles", "overrides", "added", "custom"):
                        bucket = pdoc.get(bucket_key)
                        if isinstance(bucket, dict) and isinstance(bucket.get(role_id), dict):
                            entry = bucket[role_id]
                            if isinstance(entry.get("label"), str) and entry["label"].strip():
                                label = entry["label"].strip()
                            if isinstance(entry.get("summary"), str) and entry["summary"].strip():
                                summary = entry["summary"].strip()
                    p_defs = pdoc.get("definitions")
                    if isinstance(p_defs, list):
                        for item in p_defs:
                            if isinstance(item, dict) and item.get("id") == role_id:
                                if isinstance(item.get("label"), str) and item["label"].strip():
                                    label = item["label"].strip()
                                if isinstance(item.get("summary"), str) and item["summary"].strip():
                                    summary = item["summary"].strip()
                                break
    return label, summary


def _read_bounded_skill_file(path: Path, *, base_dir: Path | None = None) -> str | None:
    """Read one skill's `SKILL.md` without following symlinks and within `MAX_LAUNCH_SKILL_BYTES`."""
    try:
        if path.is_symlink() or not path.is_file():
            return None
        if path.parent.is_symlink() or path.parent.parent.is_symlink():
            return None
        if base_dir is not None:
            resolved_base = base_dir.resolve(strict=True)
            resolved_path = path.resolve(strict=True)
            if not resolved_path.is_relative_to(resolved_base):
                return None
        raw = path.read_bytes()
    except OSError:
        return None
    if not raw or len(raw) > MAX_LAUNCH_SKILL_BYTES:
        return None
    text = raw.decode("utf-8", errors="replace")
    if "\x00" in text or not text.strip():
        return None
    return text


def _resolve_named_skill_content(
    name: str,
    *,
    harness: str | None,
    data_home: Path | None,
    project_id: str | None,
    home_dir: Path | None = None,
) -> str | None:
    """Locate a named role/scope skill's `SKILL.md` on disk across bundled, project, and user skill dirs."""
    clean = name.strip()
    if not clean or not _SKILL_NAME_RE.fullmatch(clean) or clean.lower() in LOCKED_SKILLS:
        return None
    candidates: list[tuple[Path, Path]] = [
        (BUNDLED_SKILLS_DIR, BUNDLED_SKILLS_DIR / clean / "SKILL.md")
    ]
    if data_home is not None and project_id and _SAFE_PROJECT_ID_RE.fullmatch(project_id):
        proj_skills = Path(data_home) / "projects" / project_id / "skills"
        candidates.append((proj_skills, proj_skills / clean / "SKILL.md"))
    user_home = home_dir if home_dir is not None else Path.home()
    norm_harness = (harness or "").strip().lower()
    if norm_harness == "antigravity":
        norm_harness = "agy"
    for rel in HARNESS_HOME_SKILL_DIRS.get(norm_harness, (".agents/skills",)):
        skills_root = user_home / rel
        candidates.append((skills_root, skills_root / clean / "SKILL.md"))
    for base_dir, candidate in candidates:
        content = _read_bounded_skill_file(candidate, base_dir=base_dir)
        if content is not None:
            return content
    return None


def detect_mcp_hub_deny_enforced(nexus_home: Path | None = None) -> bool | None:
    """Inspect local Nexus MCP Hub `grants.json` read-only for `enforceDenyAll`."""
    base = nexus_home
    if base is None:
        env_home = os.environ.get("NEXUS_HOME", "").strip()
        base = Path(env_home) if env_home else (Path.home() / ".nexus")
    doc = _read_disk_json(base / "mcp-hub" / "grants.json")
    if isinstance(doc, dict) and isinstance(doc.get("enforceDenyAll"), bool):
        return doc["enforceDenyAll"]
    return None


def role_delivery_capabilities(
    harness: str | None,
    *,
    mode: str | None = None,
    live_update_applied: bool = False,
    hub_enforced: bool | None = None,
    unresolved_skills: Iterable[str] = (),
) -> dict[str, Any]:
    """Honest per-harness role delivery capability report matching Nexus's unified role adapter."""
    h = (harness or "").strip().lower()
    if h == "antigravity":
        h = "agy"
    m = "headed" if (mode or "").strip().lower() == "headed" else "headless"
    limitations: list[str] = []

    if hub_enforced is False:
        mcp_note: str | None = (
            "MCP Hub deny-all enforcement is off (log-only mode); role tool limits are advisory until enforcement is enabled."
        )
        limitations.append(mcp_note)
        mcp_support = "workaround"
    else:
        mcp_note = None
        mcp_support = "native"

    mcp_tools = {
        "support": mcp_support,
        "mechanism": "Nexus MCP Hub per-agent grants",
        "survivesCompaction": True,
        **({"note": mcp_note} if mcp_note else {}),
    }

    missing_list = sorted({s.strip() for s in unresolved_skills if isinstance(s, str) and s.strip()})
    for missing in missing_list:
        limitations.append(
            f"Skill '{missing}' is enabled by the role, but no SKILL.md file was found to deliver to this program."
        )

    if h == "claude":
        builtin_note = "Claude built-in tools are not restricted per role yet; only instructions, skills, and MCP Hub grants apply."
        limitations.append(builtin_note)
        limitations.append(
            "Claude reads appended system instructions and launch skills at session start; restart the session for a role change to take effect."
        )
        instructions = {
            "support": "native",
            "mechanism": "Claude --append-system-prompt-file (session bridge)" if m == "headed" else "Claude ACP preset systemPrompt.append",
            "survivesCompaction": True,
            "note": "Applies on session start or restart.",
        }
        skills = {
            "support": "native",
            "mechanism": "Claude session --plugin-dir launch skills",
            "survivesCompaction": True,
            "note": "Applies on session start or restart.",
        }
        builtin_tools = {
            "support": "unsupported",
            "mechanism": "none",
            "survivesCompaction": False,
            "note": builtin_note,
        }
        restart_required = True
    elif h == "codex":
        builtin_note = "Codex cannot restrict built-in tools per role; only instructions, session skills, and MCP Hub grants apply."
        limitations.append(builtin_note)
        limitations.append(
            "Codex reads developer instructions at thread start; restart the session for a role change to take effect."
        )
        instructions = {
            "support": "native",
            "mechanism": "Codex app-server developer_instructions override" if m == "headed" else "Codex ACP CODEX_CONFIG developer_instructions",
            "survivesCompaction": True,
            "note": "Applies on session start or restart.",
        }
        skills = {
            "support": "native",
            "mechanism": "Isolated Codex session skills directory",
            "survivesCompaction": True,
            "note": "Applies on session start or restart.",
        }
        builtin_tools = {
            "support": "unsupported",
            "mechanism": "none",
            "survivesCompaction": False,
            "note": builtin_note,
        }
        restart_required = True
    elif h == "agy":
        builtin_note = "Antigravity cannot restrict built-in tools per role; only rule-file instructions, session skills, and MCP Hub grants apply."
        limitations.append(builtin_note)
        restart_required = not live_update_applied
        if restart_required:
            limitations.append(
                "Session workspace rules update on next start or restart when not yet attached."
            )
        instructions = {
            "support": "workaround",
            "mechanism": "Antigravity session plugin rules/AGENTS.md (rule-file workaround)" if m == "headed" else "Antigravity session workspace .agents/rules/AGENTS.md (rule-file workaround)",
            "survivesCompaction": True,
            "note": "Uses rule-file delivery instead of --agent to avoid custom-agent quota multipliers.",
        }
        skills = {
            "support": "native",
            "mechanism": "Antigravity session plugin skills directory" if m == "headed" else "Antigravity session workspace .agents/skills directory",
            "survivesCompaction": True,
        }
        builtin_tools = {
            "support": "unsupported",
            "mechanism": "none",
            "survivesCompaction": False,
            "note": builtin_note,
        }
    elif h == "opencode":
        limitations.append(
            "OpenCode loads OPENCODE_CONFIG_CONTENT on startup; restart if instructions were newly attached or removed."
        )
        instructions = {
            "support": "native",
            "mechanism": "OpenCode standing-instructions.md via OPENCODE_CONFIG_CONTENT",
            "survivesCompaction": True,
            "note": "Updated on disk; restart if not yet attached to config env.",
        }
        skills = {
            "support": "native",
            "mechanism": "Isolated OpenCode session skills directory",
            "survivesCompaction": True,
        }
        builtin_tools = {
            "support": "workaround",
            "mechanism": "OPENCODE_CONFIG_CONTENT permission settings",
            "survivesCompaction": True,
            "note": "Applies on session start or restart when configured.",
        }
        restart_required = True
    elif h == "hermes":
        builtin_note = "Hermes cannot restrict built-in tools per role; only managed profile instructions, skills, and MCP Hub grants apply."
        limitations.append(builtin_note)
        limitations.append(
            "Hermes loads managed profile instructions at startup; restart the session for a role change to take effect."
        )
        instructions = {
            "support": "workaround",
            "mechanism": "Hermes managed profile standing instructions",
            "survivesCompaction": True,
            "note": "Applies on session start or restart.",
        }
        skills = {
            "support": "native",
            "mechanism": "Hermes managed profile skills directory",
            "survivesCompaction": True,
            "note": "Applies on session start or restart.",
        }
        builtin_tools = {
            "support": "unsupported",
            "mechanism": "none",
            "survivesCompaction": False,
            "note": builtin_note,
        }
        restart_required = True
    else:
        unsupported_note = (
            f"Harness '{h or 'unknown'}' has no native role-delivery adapter; role instructions and tools cannot be enforced automatically."
        )
        limitations.append(unsupported_note)
        unsupported = {
            "support": "unsupported",
            "mechanism": "none",
            "survivesCompaction": False,
            "note": unsupported_note,
        }
        instructions = dict(unsupported)
        skills = dict(unsupported)
        builtin_tools = dict(unsupported)
        restart_required = True

    return {
        "harness": h or "unknown",
        "mode": m,
        "instructions": instructions,
        "skills": skills,
        "mcpTools": mcp_tools,
        "builtinTools": builtin_tools,
        "liveUpdateApplied": bool(live_update_applied),
        "restartRequired": restart_required,
        "limitations": limitations,
        **({"missingRoleSkills": missing_list} if missing_list else {}),
    }


def _format_default_role_body(
    role_id: str,
    role_label: str,
    role_summary: str,
) -> str:
    """Format the fallback role brief used when no custom `role-<role>/SKILL.md` exists on disk."""
    parts = [f"**Role:** {role_label}"]
    if role_summary:
        parts.append(role_summary)
    if role_id == "reviewer":
        from lens.domains.projects.review_checklist import default_reviewer_role_guide

        parts.append(default_reviewer_role_guide())
    return "\n\n".join(parts)


def compile_standing_instructions(
    data_home: Path | None,
    *,
    project_id: str | None = None,
    role_id: str | None = None,
    scope_addenda: list[tuple[str, str]] | None = None,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    """Compile standing instructions directly from single-copy `.md` files on disk (D-115)
    plus optional per-scope/per-agent/per-member addenda (`D-116`, ``), matching Nexus
    `LaunchConfig.instructions` revision 1."""
    clean_project = project_id.strip() if isinstance(project_id, str) and project_id.strip() else None
    clean_role = role_id.strip().lower() if isinstance(role_id, str) and role_id.strip() else None

    sections: list[str] = []
    sources: list[dict[str, Any]] = []

    if data_home is not None:
        home = Path(data_home)
        if not home.is_symlink():
            # Tier 1: Global Team Rules (LENS_DATA_HOME/team-rules.md)
            team_path = home / TEAM_RULES_FILENAME
            team_read = _read_disk_markdown(team_path)
            if team_read is not None:
                body, file_sha = team_read
                sections.append(f"## Team Rules\n\n{body}")
                sources.append(
                    {
                        "tier": "team_rules",
                        "path": str(team_path),
                        "bytes": len(body.encode("utf-8")),
                        "sha256": file_sha[:12],
                    }
                )

            # Tier 2: Project Base Skill (projects/<project>/skills/lens-projects/SKILL.md)
            if clean_project and _SAFE_PROJECT_ID_RE.fullmatch(clean_project):
                skills_root = home / "projects" / clean_project / "skills"
                if not skills_root.is_symlink():
                    base_path = skills_root / BASE_SKILL_NAME / "SKILL.md"
                    base_read = _read_disk_markdown(base_path)
                    if base_read is not None:
                        body, file_sha = base_read
                        sections.append(f"## Project Instructions ({clean_project})\n\n{body}")
                        sources.append(
                            {
                                "tier": "project",
                                "path": str(base_path),
                                "bytes": len(body.encode("utf-8")),
                                "sha256": file_sha[:12],
                            }
                        )

                    # Tier 3: Role Skill (projects/<project>/skills/role-<role>/SKILL.md)
                    if clean_role and _ROLE_ID_RE.fullmatch(clean_role):
                        role_path = skills_root / f"role-{clean_role.replace(':', '-')}" / "SKILL.md"
                        role_read = _read_disk_markdown(role_path)
                        if role_read is not None:
                            body, file_sha = role_read
                            sections.append(f"## Role Instructions ({clean_role})\n\n{body}")
                            sources.append(
                                {
                                    "tier": "role",
                                    "path": str(role_path),
                                    "bytes": len(body.encode("utf-8")),
                                    "sha256": file_sha[:12],
                                }
                            )

    # Tier 3 fallback: when a member has an assigned role but no custom role SKILL.md exists on disk
    # yet, always deliver the resolved role label and summary so the program knows its role at start.
    if clean_role and _ROLE_ID_RE.fullmatch(clean_role) and not any(
        src.get("tier") == "role" for src in sources
    ):
        role_label, role_summary = _resolve_role_metadata_from_disk(
            data_home, project_id=clean_project, role_id=clean_role
        )
        default_role_body = _format_default_role_body(clean_role, role_label, role_summary)
        sections.append(f"## Role Instructions ({clean_role})\n\n{default_role_body}")
        sources.append(
            {
                "tier": "role_default",
                "roleId": clean_role,
                "bytes": len(default_role_body.encode("utf-8")),
                "sha256": hashlib.sha256(default_role_body.encode("utf-8")).hexdigest()[:12],
            }
        )

    # Tier 4: Optional per-scope / per-agent / per-member standing-instructions addenda (D-116)
    for scope_key, raw_addendum in scope_addenda or []:
        validated = _validate_instructions_text(raw_addendum, field_name=f"{scope_key}.instructions")
        trimmed = validated.strip()
        if trimmed:
            kind = _scope_kind(scope_key)
            if kind == "project_agent":
                tier = "project_agent_addendum"
            elif kind == "agent":
                tier = "agent_addendum"
            else:
                tier = "scope_addendum"
            sections.append(f"## Standing Instructions Addendum ({scope_key})\n\n{trimmed}")
            sources.append(
                {
                    "tier": tier,
                    "scope": scope_key,
                    "bytes": len(trimmed.encode("utf-8")),
                    "sha256": hashlib.sha256(trimmed.encode("utf-8")).hexdigest()[:12],
                }
            )

    if not sections:
        return None, []

    compiled = "\n\n".join(sections).strip()
    compiled_bytes = compiled.encode("utf-8")
    if len(compiled_bytes) > MAX_LAUNCH_INSTRUCTIONS_BYTES:
        raise ValueError(
            f"launchConfig.instructions exceeds {MAX_LAUNCH_INSTRUCTIONS_BYTES} byte limit ({len(compiled_bytes)} bytes)"
        )
    digest = hashlib.sha256(compiled_bytes).hexdigest()
    payload: dict[str, Any] = {
        "text": compiled,
        "sha256": digest,
        "versionTag": f"lens:{digest[:12]}",
    }
    if clean_role and len(clean_role) <= 128 and not any(ord(c) < 32 or ord(c) == 127 for c in clean_role):
        payload["roleId"] = clean_role
    if clean_project and len(clean_project) <= 128 and not any(ord(c) < 32 or ord(c) == 127 for c in clean_project):
        payload["projectId"] = clean_project
    return payload, sources


def compile_multi_project_standing_instructions(
    data_home: Path | None,
    *,
    memberships: Sequence[dict[str, Any]],
    global_addenda: list[tuple[str, str]] | None = None,
) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    """Compile standing instructions for an agent belonging to 2+ projects.

    Each project's rules, role brief, and per-project addenda are rendered inside
    a clearly delimited per-project section so roles across projects never mix.
    Global team rules and agent-level addenda appear once. Wire metadata omits
    single-project `projectId`/`roleId` so Nexus never stamps one project's role
    as global.
    """
    sections: list[str] = []
    sources: list[dict[str, Any]] = []

    home: Path | None = None
    if data_home is not None:
        cand = Path(data_home)
        if not cand.is_symlink():
            home = cand

    # Tier 1: Global Team Rules (once)
    if home is not None:
        team_path = home / TEAM_RULES_FILENAME
        team_read = _read_disk_markdown(team_path)
        if team_read is not None:
            body, file_sha = team_read
            sections.append(f"## Team Rules\n\n{body}")
            sources.append(
                {
                    "tier": "team_rules",
                    "path": str(team_path),
                    "bytes": len(body.encode("utf-8")),
                    "sha256": file_sha[:12],
                }
            )

    # Multi-project isolation index
    summary_lines: list[str] = []
    project_blocks: list[str] = []
    for entry in memberships:
        raw_pid = entry.get("projectId")
        clean_pid = raw_pid.strip() if isinstance(raw_pid, str) and raw_pid.strip() else None
        if not clean_pid:
            continue
        raw_name = entry.get("projectName")
        display_name = raw_name.strip() if isinstance(raw_name, str) and raw_name.strip() else None
        heading_label = (
            f"{display_name} ({clean_pid})"
            if display_name and display_name != clean_pid
            else clean_pid
        )
        raw_role = entry.get("roleId")
        clean_role = (
            raw_role.strip().lower()
            if isinstance(raw_role, str) and raw_role.strip() and _ROLE_ID_RE.fullmatch(raw_role.strip().lower())
            else None
        )
        if clean_role:
            role_label, role_summary = _resolve_role_metadata_from_disk(
                data_home, project_id=clean_pid, role_id=clean_role
            )
            summary_lines.append(f"- **{heading_label}**: **{role_label}** (`{clean_role}`)")
        else:
            role_label, role_summary = "", ""
            summary_lines.append(f"- **{heading_label}**: No role assigned")

        proj_parts: list[str] = [f"## Project: {heading_label}"]
        role_from_file = False

        if home is not None and _SAFE_PROJECT_ID_RE.fullmatch(clean_pid):
            skills_root = home / "projects" / clean_pid / "skills"
            if not skills_root.is_symlink():
                base_path = skills_root / BASE_SKILL_NAME / "SKILL.md"
                base_read = _read_disk_markdown(base_path)
                if base_read is not None:
                    body, file_sha = base_read
                    proj_parts.append(f"### Project Instructions ({clean_pid})\n\n{body}")
                    sources.append(
                        {
                            "tier": "project",
                            "projectId": clean_pid,
                            "path": str(base_path),
                            "bytes": len(body.encode("utf-8")),
                            "sha256": file_sha[:12],
                        }
                    )
                if clean_role:
                    role_path = skills_root / f"role-{clean_role.replace(':', '-')}" / "SKILL.md"
                    role_read = _read_disk_markdown(role_path)
                    if role_read is not None:
                        role_from_file = True
                        body, file_sha = role_read
                        proj_parts.append(
                            f"### Role Instructions ({clean_pid} — {clean_role})\n\n{body}"
                        )
                        sources.append(
                            {
                                "tier": "role",
                                "projectId": clean_pid,
                                "roleId": clean_role,
                                "path": str(role_path),
                                "bytes": len(body.encode("utf-8")),
                                "sha256": file_sha[:12],
                            }
                        )

        if clean_role and not role_from_file:
            default_role_body = _format_default_role_body(clean_role, role_label, role_summary)
            proj_parts.append(
                f"### Role Instructions ({clean_pid} — {clean_role})\n\n{default_role_body}"
            )
            sources.append(
                {
                    "tier": "role_default",
                    "projectId": clean_pid,
                    "roleId": clean_role,
                    "bytes": len(default_role_body.encode("utf-8")),
                    "sha256": hashlib.sha256(default_role_body.encode("utf-8")).hexdigest()[:12],
                }
            )
        elif not clean_role:
            proj_parts.append(f"### Role ({clean_pid})\n\nNo role assigned in this project.")

        for scope_key, raw_addendum in entry.get("scopeAddenda") or []:
            validated = _validate_instructions_text(raw_addendum, field_name=f"{scope_key}.instructions")
            trimmed = validated.strip()
            if trimmed:
                kind = _scope_kind(scope_key)
                tier = "project_agent_addendum" if kind == "project_agent" else "scope_addendum"
                proj_parts.append(f"### Standing Instructions Addendum ({scope_key})\n\n{trimmed}")
                sources.append(
                    {
                        "tier": tier,
                        "projectId": clean_pid,
                        "scope": scope_key,
                        "bytes": len(trimmed.encode("utf-8")),
                        "sha256": hashlib.sha256(trimmed.encode("utf-8")).hexdigest()[:12],
                    }
                )

        project_blocks.append("\n\n".join(proj_parts))

    if summary_lines:
        isolation_header = (
            "## Project Roles\n\n"
            "You belong to multiple projects with separate roles. Keep each project's role, "
            "rules, and instructions strictly isolated — never apply one project's role to another project:\n"
            + "\n".join(summary_lines)
        )
        sections.append(isolation_header)
        sections.extend(project_blocks)

    for scope_key, raw_addendum in global_addenda or []:
        validated = _validate_instructions_text(raw_addendum, field_name=f"{scope_key}.instructions")
        trimmed = validated.strip()
        if trimmed:
            kind = _scope_kind(scope_key)
            tier = "agent_addendum" if kind == "agent" else "scope_addendum"
            sections.append(f"## Standing Instructions Addendum ({scope_key})\n\n{trimmed}")
            sources.append(
                {
                    "tier": tier,
                    "scope": scope_key,
                    "bytes": len(trimmed.encode("utf-8")),
                    "sha256": hashlib.sha256(trimmed.encode("utf-8")).hexdigest()[:12],
                }
            )

    if not sections:
        return None, []

    compiled = "\n\n".join(sections).strip()
    compiled_bytes = compiled.encode("utf-8")
    if len(compiled_bytes) > MAX_LAUNCH_INSTRUCTIONS_BYTES:
        raise ValueError(
            f"launchConfig.instructions exceeds {MAX_LAUNCH_INSTRUCTIONS_BYTES} byte limit ({len(compiled_bytes)} bytes)"
        )
    digest = hashlib.sha256(compiled_bytes).hexdigest()
    payload: dict[str, Any] = {
        "text": compiled,
        "sha256": digest,
        "versionTag": f"lens:{digest[:12]}",
    }
    return payload, sources


def _validate_scope_key(scope: str) -> str:
    if not isinstance(scope, str):
        raise ValueError(f"unsupported scope {scope!r}")
    if scope == "defaults":
        return scope
    if scope.startswith("project:"):
        rest = scope[len("project:") :]
        if "/" in rest:
            parts = rest.split("/")
            if len(parts) != 2:
                raise ValueError(f"invalid composite project scope {scope!r}")
            project_id, sub_scope = parts
            _validate_scope_segment(project_id, "project scope id")
            if sub_scope.startswith("role:"):
                role_id = sub_scope[len("role:") :]
                if not _ROLE_ID_RE.fullmatch(role_id):
                    raise ValueError(f"invalid project role scope id {scope!r}")
                return scope
            if sub_scope.startswith("agent:"):
                agent_id = sub_scope[len("agent:") :]
                _validate_scope_segment(agent_id, "project agent scope id")
                return scope
            raise ValueError(
                f"unsupported composite project scope {scope!r}; expected 'project:<id>/role:<role>' or 'project:<id>/agent:<agent>'"
            )
        _validate_scope_segment(rest, "project scope id")
        return scope
    for prefix in ("role:", "group:", "agent:"):
        if scope.startswith(prefix):
            ident = scope[len(prefix) :]
            if prefix == "group:":
                if not _GROUP_ID_RE.fullmatch(ident):
                    raise ValueError(f"invalid group scope id {scope!r}")
            elif prefix == "role:":
                if not _ROLE_ID_RE.fullmatch(ident):
                    raise ValueError(f"invalid role scope id {scope!r}")
            else:
                _validate_scope_segment(ident, "agent scope id")
            return scope
    raise ValueError(
        f"unsupported scope {scope!r}; expected 'defaults', 'role:<id>', 'project:<id>/role:<id>', "
        "'group:<id>', 'agent:<id>', 'project:<id>', or 'project:<id>/agent:<id>'"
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
        "version": AGENT_CONFIG_SCHEMA_VERSION,
        "multiGroupMode": False,
        "groups": {},
        "agentGroups": {},
        "agentRoles": {},
        "agentProjects": {},
        "projectMembers": {},
        "agentDefaultProject": {},
        "scopes": {},
        "migrations": {},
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


def _collect_settings_conflicts(
    proj_map: dict[str, Any],
    agent_map: dict[str, Any],
    *,
    prefix: str = "",
) -> tuple[dict[str, Any], list[str]]:
    """Return `(agent_patch_to_preserve, dotted_conflict_keys)` for keys set in both maps."""
    preserve: dict[str, Any] = {}
    keys: list[str] = []
    for k, agent_val in agent_map.items():
        if k not in proj_map:
            continue
        proj_val = proj_map[k]
        dotted = f"{prefix}.{k}" if prefix else k
        if isinstance(proj_val, dict) and isinstance(agent_val, dict):
            sub_patch, sub_keys = _collect_settings_conflicts(proj_val, agent_val, prefix=dotted)
            if sub_patch:
                preserve[k] = sub_patch
                keys.extend(sub_keys)
        elif proj_val != agent_val:
            preserve[k] = copy.deepcopy(agent_val)
            keys.append(dotted)
    return preserve, keys


def _has_stored_legacy_data(raw: dict[str, Any]) -> bool:
    for field in ("groups", "agentGroups", "agentRoles", "agentProjects", "scopes"):
        val = raw.get(field)
        if isinstance(val, dict) and len(val) > 0:
            return True
    return bool(raw.get("multiGroupMode", False))


def _needs_legacy_migration(raw: Any) -> bool:
    if not isinstance(raw, dict):
        return False
    raw_version = raw.get("version", 1)
    try:
        ver = int(raw_version)
    except (TypeError, ValueError):
        ver = 1
    return ver < AGENT_CONFIG_SCHEMA_VERSION


def _clean_account_str(value: Any, *, max_len: int) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    if not cleaned or len(cleaned) > max_len:
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        return None
    return cleaned


def _normalize_account_harness(value: Any) -> str | None:
    cleaned = _clean_account_str(value, max_len=32)
    if not cleaned:
        return None
    lowered = cleaned.lower()
    if lowered == "antigravity":
        return "agy"
    return lowered


def project_member_account_metadata(raw_account: Any) -> dict[str, Any] | None:
    """Project a strict non-secret metadata summary from one Nexus account object.

    Never copies credentials, tokens, cookies, env vars, manifests, or arbitrary keys.
    """
    if not isinstance(raw_account, dict):
        return None
    account_id = _clean_account_str(raw_account.get("id"), max_len=128)
    if not account_id:
        return None
    harness = _normalize_account_harness(raw_account.get("harness"))
    if not harness:
        return None
    label = _clean_account_str(raw_account.get("label"), max_len=128) or account_id
    raw_mode = _clean_account_str(raw_account.get("profileMode"), max_len=32)
    profile_mode = raw_mode if raw_mode in ("isolated", "host_default") else None
    expected_handle = _clean_account_str(raw_account.get("expectedHandle"), max_len=160)
    status = _clean_account_str(raw_account.get("status"), max_len=40)
    return {
        "id": account_id,
        "label": label,
        "harness": harness,
        "profileMode": profile_mode,
        "expectedHandle": expected_handle,
        "status": status,
    }


def select_member_account(
    accounts: Any,
    *,
    agent_id: str | None,
    harness: str | None = None,
) -> dict[str, Any] | None:
    """Select and project the attached account metadata for `(agent_id, harness)`.

    Matches strictly by durable `attachedIdentities[].agentId` (never mutable names and
    never unattached host-default accounts). When `harness` is provided, requires a
    matching normalized harness (aliasing `antigravity` <-> `agy`), preferring `active`.
    """
    clean_agent = _clean_account_str(agent_id, max_len=128)
    if not clean_agent or not isinstance(accounts, list):
        return None
    target_harness = _normalize_account_harness(harness)

    attached: list[dict[str, Any]] = []
    for raw in accounts:
        if not isinstance(raw, dict):
            continue
        raw_attached = raw.get("attachedIdentities")
        if not isinstance(raw_attached, list):
            continue
        is_attached = False
        for ident in raw_attached:
            if isinstance(ident, dict) and ident.get("agentId") == clean_agent:
                is_attached = True
                break
        if not is_attached:
            continue
        projected = project_member_account_metadata(raw)
        if projected is None:
            continue
        if target_harness and projected["harness"] != target_harness:
            continue
        attached.append(projected)

    if not attached:
        return None
    for item in attached:
        if item.get("status") == "active":
            return item
    return attached[0]


def _normalize_joined_at(value: Any) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def _normalize_project_members(raw: Any) -> dict[str, dict[str, dict[str, Any]]]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict[str, dict[str, Any]]] = {}
    for pid, members in raw.items():
        if not isinstance(pid, str) or not pid.strip() or not isinstance(members, dict):
            continue
        clean_members: dict[str, dict[str, Any]] = {}
        for aid, entry in members.items():
            if not isinstance(aid, str) or not aid.strip() or not isinstance(entry, dict):
                continue
            raw_role = entry.get("roleId")
            role_id = (
                raw_role.strip().lower()
                if isinstance(raw_role, str) and _ROLE_ID_RE.fullmatch(raw_role.strip().lower())
                else None
            )
            member_doc: dict[str, Any] = {"roleId": role_id}
            joined_at = _normalize_joined_at(entry.get("joinedAt"))
            if joined_at is not None:
                member_doc["joinedAt"] = joined_at
            clean_members[aid] = member_doc
        if clean_members:
            out[pid] = clean_members
    return out


def migrate_legacy_agent_config(
    raw: Any,
    *,
    now_ms: int | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Pure, idempotent schema revision 1 -> revision 2 migrator (D-122a).

    - Preserves all existing scopes, groups, and role/project assignments.
    - Populates `projectMembers` and `agentDefaultProject` from revision 1 `agentProjects` / `agentRoles`.
    - Audits every `(project:<pid>, agent:<aid>)` conflict where revision 1 let `agent:<aid>` beat
      `project:<pid>` and copies the winning `agent:<aid>` value into `project:<pid>/agent:<aid>`
      so no live agent silently changes behavior when precedence flips to Role -> Agent -> Project.
    - Returns `(v2_doc, report)`.
    """
    if raw is None:
        doc = _default_document()
        return doc, {
            "migrated": False,
            "fromVersion": AGENT_CONFIG_SCHEMA_VERSION,
            "toVersion": AGENT_CONFIG_SCHEMA_VERSION,
            "conflictsPreserved": [],
            "backupKey": None,
        }
    if not isinstance(raw, dict):
        raise ValueError("corrupt agent-config store: root must be a JSON object")

    if not _needs_legacy_migration(raw):
        doc = _normalize_document(raw)
        existing_meta = doc.get("migrations", {}).get("legacyUpgrade")
        return doc, {
            "migrated": False,
            "fromVersion": doc["version"],
            "toVersion": AGENT_CONFIG_SCHEMA_VERSION,
            "conflictsPreserved": list(existing_meta.get("conflictsPreserved", []))
            if isinstance(existing_meta, dict)
            else [],
            "backupKey": existing_meta.get("backupKey") if isinstance(existing_meta, dict) else None,
        }

    doc = _default_document()
    doc["multiGroupMode"] = bool(raw.get("multiGroupMode", False))
    if isinstance(raw.get("groups"), dict):
        doc["groups"] = copy.deepcopy(raw["groups"])
    if isinstance(raw.get("agentGroups"), dict):
        doc["agentGroups"] = copy.deepcopy(raw["agentGroups"])
    if isinstance(raw.get("agentRoles"), dict):
        doc["agentRoles"] = copy.deepcopy(raw["agentRoles"])
    if isinstance(raw.get("agentProjects"), dict):
        doc["agentProjects"] = copy.deepcopy(raw["agentProjects"])
    if isinstance(raw.get("scopes"), dict):
        doc["scopes"] = copy.deepcopy(raw["scopes"])
    if isinstance(raw.get("migrations"), dict):
        doc["migrations"] = copy.deepcopy(raw["migrations"])

    # Populate multi-project membership and default project maps from revision 1 flat maps.
    project_members = _normalize_project_members(raw.get("projectMembers"))
    default_projects: dict[str, str] = {}
    if isinstance(raw.get("agentDefaultProject"), dict):
        for aid, pid in raw["agentDefaultProject"].items():
            if isinstance(aid, str) and aid.strip() and isinstance(pid, str) and pid.strip():
                default_projects[aid] = pid.strip()

    for aid, pid in doc["agentProjects"].items():
        if not isinstance(aid, str) or not aid.strip() or not isinstance(pid, str) or not pid.strip():
            continue
        clean_pid = pid.strip()
        default_projects.setdefault(aid, clean_pid)
        raw_role = doc["agentRoles"].get(aid)
        clean_role = (
            raw_role.strip().lower()
            if isinstance(raw_role, str) and _ROLE_ID_RE.fullmatch(raw_role.strip().lower())
            else None
        )
        project_members.setdefault(clean_pid, {}).setdefault(aid, {"roleId": clean_role})

    doc["projectMembers"] = project_members
    doc["agentDefaultProject"] = default_projects

    # Audit revision 1 conflicts: any key where revision 1 post-project layers (role / group / agent) beat
    # project:<pid> is preserved into project:<pid>/agent:<aid> (D-122a) so no existing agent
    # silently changes behavior when precedence flips to Role -> Agent -> Project.
    scopes = doc["scopes"]
    project_scope_ids = sorted(
        key[len("project:") :]
        for key in scopes
        if isinstance(key, str) and key.startswith("project:") and "/" not in key[len("project:") :]
    )
    known_agent_ids: set[str] = {
        key[len("agent:") :]
        for key in scopes
        if isinstance(key, str) and key.startswith("agent:")
    }
    known_agent_ids.update(aid for aid in doc["agentProjects"] if isinstance(aid, str) and aid.strip())
    known_agent_ids.update(aid for aid in doc["agentRoles"] if isinstance(aid, str) and aid.strip())
    known_agent_ids.update(aid for aid in doc["agentGroups"] if isinstance(aid, str) and aid.strip())
    for members in project_members.values():
        known_agent_ids.update(members.keys())

    pairs_to_audit: list[tuple[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    for aid in sorted(known_agent_ids):
        assigned_projects: list[str] = []
        for pid, members in project_members.items():
            if aid in members and pid not in assigned_projects:
                assigned_projects.append(pid)
        default_pid = default_projects.get(aid)
        if default_pid and default_pid not in assigned_projects:
            assigned_projects.append(default_pid)
        # If the agent had explicit project assignment(s), audit those; otherwise (legacy revision 1
        # store before agentProjects existed), audit against every stored project:<pid> scope.
        target_projects = assigned_projects if assigned_projects else project_scope_ids
        for pid in sorted(target_projects):
            if f"project:{pid}" in scopes and (pid, aid) not in seen_pairs:
                seen_pairs.add((pid, aid))
                pairs_to_audit.append((pid, aid))

    conflicts_preserved: list[dict[str, Any]] = []
    for pid, aid in pairs_to_audit:
        proj_layer = scopes.get(f"project:{pid}")
        if not isinstance(proj_layer, dict):
            continue

        # Build the combined revision 1 post-project overlay for (pid, aid): role -> group(s) -> agent.
        legacy_post_scopes: list[str] = []
        member_entry = project_members.get(pid, {}).get(aid)
        raw_role = member_entry.get("roleId") if isinstance(member_entry, dict) else doc["agentRoles"].get(aid)
        if isinstance(raw_role, str) and _ROLE_ID_RE.fullmatch(raw_role.strip().lower()):
            role_key = f"role:{raw_role.strip().lower()}"
            if role_key in scopes:
                legacy_post_scopes.append(role_key)
        raw_groups = list(doc["agentGroups"].get(aid, []))
        if not doc["multiGroupMode"] and len(raw_groups) > 1:
            raw_groups = raw_groups[:1]
        for gid in raw_groups:
            g_key = f"group:{gid}"
            if g_key in scopes and g_key not in legacy_post_scopes:
                legacy_post_scopes.append(g_key)
        agent_key = f"agent:{aid}"
        if agent_key in scopes:
            legacy_post_scopes.append(agent_key)
        if not legacy_post_scopes:
            continue

        overlay_settings: dict[str, dict[str, Any]] = {}
        overlay_mcp: dict[str, dict[str, Any]] = {}
        overlay_grants: dict[str, str] = {}
        overlay_skills: dict[str, dict[str, Any]] = {}
        for sk in legacy_post_scopes:
            sl = scopes.get(sk)
            if not isinstance(sl, dict):
                continue
            for harness, h_patch in (sl.get("settings") or {}).items():
                if isinstance(h_patch, dict):
                    overlay_settings[harness] = _merge_scope_patch(
                        overlay_settings.get(harness, {}), h_patch, keep_nulls=True
                    )
            for name, entry in (sl.get("mcpServers") or {}).items():
                if isinstance(entry, dict):
                    cur = copy.deepcopy(overlay_mcp.get(name, {}))
                    cur.update(copy.deepcopy(entry))
                    overlay_mcp[name] = cur
            for target, effect in (sl.get("hubGrants") or {}).items():
                if effect in ("allow", "deny"):
                    overlay_grants[target] = effect
            for name, entry in (sl.get("skills") or {}).items():
                if isinstance(entry, dict):
                    cur = copy.deepcopy(overlay_skills.get(name, {}))
                    cur.update(copy.deepcopy(entry))
                    overlay_skills[name] = cur

        composite_key = f"project:{pid}/agent:{aid}"
        composite_layer = copy.deepcopy(scopes.get(composite_key, _empty_scope_layer()))
        touched = False

        # 1. Settings conflicts (per harness, leaf-level diff)
        proj_settings = proj_layer.get("settings") or {}
        if isinstance(proj_settings, dict):
            for harness in sorted(set(proj_settings) & set(overlay_settings)):
                p_h = proj_settings.get(harness)
                a_h = overlay_settings.get(harness)
                if not isinstance(p_h, dict) or not isinstance(a_h, dict):
                    continue
                patch, dotted_keys = _collect_settings_conflicts(p_h, a_h)
                if patch:
                    existing_h = composite_layer.setdefault("settings", {}).get(harness, {})
                    composite_layer["settings"][harness] = _merge_scope_patch(
                        existing_h, patch, keep_nulls=True
                    )
                    touched = True
                    for dotted in dotted_keys:
                        conflicts_preserved.append(
                            {
                                "projectId": pid,
                                "agentId": aid,
                                "category": "settings",
                                "harness": harness,
                                "key": dotted,
                            }
                        )

        # 2. MCP server conflicts
        proj_mcp = proj_layer.get("mcpServers") or {}
        if isinstance(proj_mcp, dict):
            for name in sorted(set(proj_mcp) & set(overlay_mcp)):
                if proj_mcp[name] != overlay_mcp[name]:
                    composite_layer.setdefault("mcpServers", {})[name] = copy.deepcopy(overlay_mcp[name])
                    touched = True
                    conflicts_preserved.append(
                        {
                            "projectId": pid,
                            "agentId": aid,
                            "category": "mcpServers",
                            "key": name,
                        }
                    )

        # 3. Hub grant conflicts
        proj_grants = proj_layer.get("hubGrants") or {}
        if isinstance(proj_grants, dict):
            for target in sorted(set(proj_grants) & set(overlay_grants)):
                if proj_grants[target] != overlay_grants[target]:
                    composite_layer.setdefault("hubGrants", {})[target] = overlay_grants[target]
                    touched = True
                    conflicts_preserved.append(
                        {
                            "projectId": pid,
                            "agentId": aid,
                            "category": "hubGrants",
                            "key": target,
                        }
                    )

        # 4. Skills conflicts
        proj_skills = proj_layer.get("skills") or {}
        if isinstance(proj_skills, dict):
            for name in sorted(set(proj_skills) & set(overlay_skills)):
                if proj_skills[name] != overlay_skills[name]:
                    composite_layer.setdefault("skills", {})[name] = copy.deepcopy(overlay_skills[name])
                    touched = True
                    conflicts_preserved.append(
                        {
                            "projectId": pid,
                            "agentId": aid,
                            "category": "skills",
                            "key": name,
                        }
                    )

        if touched:
            scopes[composite_key] = composite_layer

    ts_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    backup_key = AGENT_CONFIG_LEGACY_BACKUP_KEY if _has_stored_legacy_data(raw) else None
    migration_meta = {
        "at": ts_ms,
        "fromVersion": int(raw.get("version", 1)) if isinstance(raw.get("version", 1), int) else 1,
        "toVersion": AGENT_CONFIG_SCHEMA_VERSION,
        "conflictsPreserved": conflicts_preserved,
        "backupKey": backup_key,
    }
    doc["migrations"]["legacyUpgrade"] = migration_meta
    return doc, {
        "migrated": True,
        **migration_meta,
    }


def _normalize_document(raw: Any) -> dict[str, Any]:
    if raw is None:
        return _default_document()
    if not isinstance(raw, dict):
        raise ValueError("corrupt agent-config store: root must be a JSON object")
    if _needs_legacy_migration(raw):
        migrated, _ = migrate_legacy_agent_config(raw)
        return migrated
    doc = _default_document()
    doc["version"] = AGENT_CONFIG_SCHEMA_VERSION
    doc["multiGroupMode"] = bool(raw.get("multiGroupMode", False))
    if isinstance(raw.get("groups"), dict):
        doc["groups"] = copy.deepcopy(raw["groups"])
    if isinstance(raw.get("agentGroups"), dict):
        doc["agentGroups"] = copy.deepcopy(raw["agentGroups"])
    if isinstance(raw.get("agentRoles"), dict):
        doc["agentRoles"] = copy.deepcopy(raw["agentRoles"])
    if isinstance(raw.get("agentProjects"), dict):
        doc["agentProjects"] = copy.deepcopy(raw["agentProjects"])
    doc["projectMembers"] = _normalize_project_members(raw.get("projectMembers"))
    if isinstance(raw.get("agentDefaultProject"), dict):
        doc["agentDefaultProject"] = {
            str(aid): str(pid).strip()
            for aid, pid in raw["agentDefaultProject"].items()
            if isinstance(aid, str) and aid.strip() and isinstance(pid, str) and pid.strip()
        }
    # Keep derived projectMembers/agentDefaultProject coherent if legacy compat fields exist.
    for aid, pid in doc["agentProjects"].items():
        if isinstance(aid, str) and aid.strip() and isinstance(pid, str) and pid.strip():
            clean_pid = pid.strip()
            doc["agentDefaultProject"].setdefault(aid, clean_pid)
            raw_role = doc["agentRoles"].get(aid)
            clean_role = (
                raw_role.strip().lower()
                if isinstance(raw_role, str) and _ROLE_ID_RE.fullmatch(raw_role.strip().lower())
                else None
            )
            doc["projectMembers"].setdefault(clean_pid, {}).setdefault(aid, {"roleId": clean_role})
    if isinstance(raw.get("scopes"), dict):
        doc["scopes"] = copy.deepcopy(raw["scopes"])
    if isinstance(raw.get("migrations"), dict):
        doc["migrations"] = copy.deepcopy(raw["migrations"])
    return doc


def _item_provenance_state(
    *,
    final_active: bool,
    final_source: str,
    pre_project_seen: bool,
    pre_project_active: bool,
    pre_agent_active: bool,
) -> tuple[str, bool]:
    """Compute UI provenance state and `reEnabledHere` flag matching Project Team revision 2 semantics."""
    final_is_proj = _is_project_override_scope(final_source)
    if final_is_proj:
        if final_active:
            if not pre_project_active:
                re_enabled = pre_project_seen and pre_agent_active
                return "added_here", re_enabled
            return "inherited", False
        else:
            if pre_project_active:
                return "removed_here", False
            if pre_project_seen and pre_agent_active:
                return "agent_off", False
            return "disabled", False

    if final_active:
        return "inherited", False
    if _scope_kind(final_source) == "agent" and pre_agent_active:
        return "agent_off", False
    return "disabled", False


class AgentConfigStore:
    """Plugin-owned hierarchical agent configuration store (schema revision 2):
    `defaults -> role:<rid> -> project:<pid>/role:<rid> -> [legacy group:<gid>] -> agent:<aid> -> project:<pid> -> project:<pid>/agent:<aid>`,
    persisted under `host.storage` key `"agentConfig"` (reusing `_Storage`'s lock and atomic 0600 writes)."""

    def __init__(self, storage: Any, *, data_home: Path | None = None):
        self._storage = storage
        self._data_home = data_home
        # Fallback lock only for lightweight test stubs lacking `storage.update(...)`.
        self._fallback_lock = threading.RLock()

    def migrate_if_needed(self) -> dict[str, Any]:
        """Idempotently migrate a stored revision 1 `agentConfig` to revision 2, writing `agentConfigLegacyBackup` first."""
        raw = self._storage.get(AGENT_CONFIG_STORAGE_KEY)
        if not _needs_legacy_migration(raw):
            _, report = migrate_legacy_agent_config(raw)
            return report

        # Write immutable revision 1 backup BEFORE mutating `agentConfig` so HostStorage.update
        # reads a storage snapshot that already includes the backup key.
        if _has_stored_legacy_data(raw) and self._storage.get(AGENT_CONFIG_LEGACY_BACKUP_KEY) is None:
            self._storage.set(AGENT_CONFIG_LEGACY_BACKUP_KEY, copy.deepcopy(raw))

        report_box: list[dict[str, Any]] = []

        def _apply(current: Any) -> dict[str, Any]:
            if not _needs_legacy_migration(current):
                doc, rep = migrate_legacy_agent_config(current)
                report_box.append(rep)
                return doc
            doc, rep = migrate_legacy_agent_config(current)
            report_box.append(rep)
            return doc

        update_fn = getattr(self._storage, "update", None)
        if callable(update_fn):
            update_fn(AGENT_CONFIG_STORAGE_KEY, _apply, None)
        else:
            with self._fallback_lock:
                updated = _apply(self._storage.get(AGENT_CONFIG_STORAGE_KEY))
                self._storage.set(AGENT_CONFIG_STORAGE_KEY, updated)
        return report_box[0]

    def _load(self) -> dict[str, Any]:
        raw = self._storage.get(AGENT_CONFIG_STORAGE_KEY)
        if raw is None:
            return _default_document()
        if _needs_legacy_migration(raw):
            self.migrate_if_needed()
            raw = self._storage.get(AGENT_CONFIG_STORAGE_KEY)
        return _normalize_document(raw)

    def _mutate(self, mutator: Callable[[dict[str, Any]], Any]) -> Any:
        # Ensure any stored revision 1 snapshot is backed up and migrated before applying mutations.
        raw_before = self._storage.get(AGENT_CONFIG_STORAGE_KEY)
        if _needs_legacy_migration(raw_before):
            self.migrate_if_needed()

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
        """Return a copy of the stored revision 2 hierarchy document."""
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
        _validate_scope_segment(agent_id, "agentId")

        def _mut(doc: dict[str, Any]) -> list[str]:
            deduped = self._validate_group_ids_in_doc(doc, group_ids)
            if deduped:
                doc["agentGroups"][agent_id] = deduped
            else:
                doc["agentGroups"].pop(agent_id, None)
            return list(deduped)

        return self._mutate(_mut)

    def set_project_member(
        self,
        project_id: str,
        agent_id: str,
        *,
        role_id: str | None = None,
        set_default_project: bool = False,
        expected_member_present: bool | None = None,
        expected_role_id: str | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        """Assign or update one agent's membership and role inside one specific project (multi-project safe).

        Preserves three-state semantics (absent / explicit roleId=None / assigned) across read,
        write, and optimistic concurrency checks (`expected_member_present` + `expected_role_id`),
        preserves `joinedAt` across edits, and never overwrites global `agentRoles` unless
        `set_default_project=True`.
        """
        clean_project = _validate_scope_segment(project_id.strip() if isinstance(project_id, str) else "", "project id")
        clean_agent = _validate_scope_segment(agent_id.strip() if isinstance(agent_id, str) else "", "agentId")
        clean_role = _validate_role_id(role_id) if role_id is not None and role_id.strip() else None
        clean_expected_role = (
            _validate_role_id(expected_role_id)
            if expected_role_id is not None and expected_role_id.strip()
            else None
        )

        def _mut(doc: dict[str, Any]) -> dict[str, Any]:
            existing_members = doc["projectMembers"].get(clean_project)
            is_present = bool(isinstance(existing_members, dict) and clean_agent in existing_members)
            existing = existing_members.get(clean_agent) if is_present and existing_members else None

            if expected_member_present is False:
                if is_present:
                    raise ProjectMemberRoleConflict(
                        f"{clean_agent}'s role in project {clean_project} was changed elsewhere; nothing was written."
                    )
            elif expected_member_present is True:
                current_role = existing.get("roleId") if isinstance(existing, dict) else None
                if not is_present or current_role != clean_expected_role:
                    raise ProjectMemberRoleConflict(
                        f"{clean_agent}'s role in project {clean_project} was changed elsewhere; nothing was written."
                    )

            members = doc["projectMembers"].setdefault(clean_project, {})
            member_entry: dict[str, Any] = {"roleId": clean_role}
            if isinstance(existing, dict):
                existing_joined = _normalize_joined_at(existing.get("joinedAt"))
                if existing_joined is not None:
                    member_entry["joinedAt"] = existing_joined
            else:
                member_entry["joinedAt"] = int((now if now is not None else time.time()) * 1000)
            members[clean_agent] = member_entry
            if set_default_project:
                doc["agentDefaultProject"][clean_agent] = clean_project
                doc["agentProjects"][clean_agent] = clean_project
                if clean_role is not None:
                    doc["agentRoles"][clean_agent] = clean_role
                else:
                    doc["agentRoles"].pop(clean_agent, None)
            elif clean_agent not in doc["agentDefaultProject"]:
                doc["agentDefaultProject"][clean_agent] = clean_project
                doc["agentProjects"][clean_agent] = clean_project
            return {
                "projectId": clean_project,
                "agentId": clean_agent,
                "roleId": clean_role,
                "joinedAt": member_entry.get("joinedAt"),
                "defaultProject": doc["agentDefaultProject"].get(clean_agent),
            }

        return self._mutate(_mut)

    def remove_project_member(
        self,
        project_id: str,
        agent_id: str,
        *,
        clear_overrides: bool = False,
        expected_member_present: bool | None = None,
        expected_role_id: str | None = None,
    ) -> bool:
        """Remove an agent from one project's membership (optionally clearing `project:<pid>/agent:<aid>`)."""
        clean_project = _validate_scope_segment(project_id.strip() if isinstance(project_id, str) else "", "project id")
        clean_agent = _validate_scope_segment(agent_id.strip() if isinstance(agent_id, str) else "", "agentId")
        clean_expected_role = (
            _validate_role_id(expected_role_id)
            if expected_role_id is not None and expected_role_id.strip()
            else None
        )

        def _mut(doc: dict[str, Any]) -> bool:
            members = doc["projectMembers"].get(clean_project)
            existed = bool(isinstance(members, dict) and clean_agent in members)
            existing = members.get(clean_agent) if existed and members else None
            if expected_member_present is False:
                if existed:
                    raise ProjectMemberRoleConflict(
                        f"{clean_agent}'s role in project {clean_project} was changed elsewhere; nothing was written."
                    )
            elif expected_member_present is True:
                current_role = existing.get("roleId") if isinstance(existing, dict) else None
                if not existed or current_role != clean_expected_role:
                    raise ProjectMemberRoleConflict(
                        f"{clean_agent}'s role in project {clean_project} was changed elsewhere; nothing was written."
                    )
            if members and clean_agent in members:
                members.pop(clean_agent, None)
                if not members:
                    doc["projectMembers"].pop(clean_project, None)
            if clear_overrides:
                doc["scopes"].pop(f"project:{clean_project}/agent:{clean_agent}", None)
            if doc["agentDefaultProject"].get(clean_agent) == clean_project:
                remaining = sorted(
                    pid for pid, m in doc["projectMembers"].items() if clean_agent in m
                )
                if remaining:
                    next_proj = remaining[0]
                    doc["agentDefaultProject"][clean_agent] = next_proj
                    doc["agentProjects"][clean_agent] = next_proj
                    next_role = doc["projectMembers"][next_proj][clean_agent].get("roleId")
                    if next_role:
                        doc["agentRoles"][clean_agent] = next_role
                    else:
                        doc["agentRoles"].pop(clean_agent, None)
                else:
                    doc["agentDefaultProject"].pop(clean_agent, None)
                    doc["agentProjects"].pop(clean_agent, None)
            return existed

        return self._mutate(_mut)

    def assign_agent_role(
        self,
        agent_id: str,
        role_id: str | None,
        *,
        project: str | None = None,
        now: float | None = None,
    ) -> dict[str, str | None]:
        """Persist or clear one agent's durable role (and optional project) for next-boot resolution."""
        _validate_scope_segment(agent_id, "agentId")
        clean_role = _validate_role_id(role_id) if role_id is not None and role_id.strip() else None
        clean_project: str | None = None
        if project is not None:
            trimmed_proj = project.strip()
            if trimmed_proj:
                clean_project = _validate_scope_segment(trimmed_proj, "project id")

        def _upsert_member(doc: dict[str, Any], target_project: str) -> None:
            members = doc["projectMembers"].setdefault(target_project, {})
            existing = members.get(agent_id)
            entry: dict[str, Any] = {"roleId": clean_role}
            if isinstance(existing, dict):
                existing_joined = _normalize_joined_at(existing.get("joinedAt"))
                if existing_joined is not None:
                    entry["joinedAt"] = existing_joined
            else:
                entry["joinedAt"] = int((now if now is not None else time.time()) * 1000)
            members[agent_id] = entry

        def _mut(doc: dict[str, Any]) -> dict[str, str | None]:
            if clean_role is not None:
                doc["agentRoles"][agent_id] = clean_role
            else:
                doc["agentRoles"].pop(agent_id, None)

            if project is not None:
                if clean_project is not None:
                    doc["agentProjects"][agent_id] = clean_project
                    doc["agentDefaultProject"][agent_id] = clean_project
                    _upsert_member(doc, clean_project)
                else:
                    doc["agentProjects"].pop(agent_id, None)
                    doc["agentDefaultProject"].pop(agent_id, None)
            else:
                default_proj = doc["agentDefaultProject"].get(agent_id) or doc["agentProjects"].get(agent_id)
                if default_proj:
                    _upsert_member(doc, default_proj)

            return {
                "agentId": agent_id,
                "role": doc["agentRoles"].get(agent_id),
                "project": doc["agentDefaultProject"].get(agent_id) or doc["agentProjects"].get(agent_id),
            }

        return self._mutate(_mut)

    def set_scope(
        self,
        scope: str,
        *,
        settings: dict[str, dict[str, Any]] | None = None,
        mcp_servers: dict[str, dict[str, Any] | None] | None = None,
        hub_grants: dict[str, str | None] | None = None,
        skills: dict[str, dict[str, Any] | None] | None = None,
        instructions: str | None = None,
        clear_instructions: bool = False,
        instructions_author: str | None = None,
        expected_instructions_version: str | None = None,
        reset: bool = False,
        now: float | None = None,
    ) -> dict[str, Any]:
        scope_key = _validate_scope_key(scope)
        return self._mutate(
            lambda doc: self._patch_scope(
                doc,
                scope_key,
                settings=settings,
                mcp_servers=mcp_servers,
                hub_grants=hub_grants,
                skills=skills,
                instructions=instructions,
                clear_instructions=clear_instructions,
                instructions_author=instructions_author,
                expected_instructions_version=expected_instructions_version,
                reset=reset,
                now=now,
            )
        )

    @staticmethod
    def _patch_scope(
        doc: dict[str, Any],
        scope_key: str,
        *,
        settings: dict[str, dict[str, Any]] | None = None,
        mcp_servers: dict[str, dict[str, Any] | None] | None = None,
        hub_grants: dict[str, str | None] | None = None,
        skills: dict[str, dict[str, Any] | None] | None = None,
        instructions: str | None = None,
        clear_instructions: bool = False,
        instructions_author: str | None = None,
        expected_instructions_version: str | None = None,
        reset: bool = False,
        now: float | None = None,
    ) -> dict[str, Any]:
        """Change one scope inside `doc`. What is refused here is refused before anything is saved."""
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
                    # On `defaults`, enabling a brand-new server requires a spec.
                    # On higher override scopes (e.g. `project:<pid>/agent:<aid>`), `{"enabled": True}`
                    # is allowed without repeating `spec` so a project can re-enable an inherited server
                    # that the agent tombstoned globally.
                    if scope_key == "defaults" and entry.get("enabled") is not False:
                        raise ValueError(
                            f"mcpServers.{name}.spec is required when enabling a new server"
                        )
                layer_mcp[name] = existing_entry
            if len(layer_mcp) > MAX_LAUNCH_MCP_SERVERS:
                raise ValueError(
                    f"launchConfig.mcpServers exceeds limit of {MAX_LAUNCH_MCP_SERVERS}"
                )

        if hub_grants is not None:
            raise ValueError(
                "hubGrants are owned by Nexus MCP Hub; use nexus.mcp_grants_* instead"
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
                if entry.get("from") is not None:
                    existing_skill["from"] = _validate_skill_from(name, entry["from"])
                layer_skills[name] = existing_skill
            if len(layer_skills) > MAX_LAUNCH_SKILLS:
                raise ValueError(f"launchConfig.skills exceeds limit of {MAX_LAUNCH_SKILLS}")

        if clear_instructions or instructions is not None:
            history = _normalize_instructions_history(layer.get("instructionsHistory"))
            latest_id = history[-1]["id"] if history else None
            if expected_instructions_version is not None:
                expected_clean = expected_instructions_version.strip() or None
                if latest_id != expected_clean:
                    raise ValueError(
                        "instructions changed since you opened them; reload and save again"
                    )
            prev_raw = layer.get("instructions")
            prev_text = prev_raw if isinstance(prev_raw, str) else ""
            if clear_instructions:
                new_text = ""
            else:
                validated = _validate_instructions_text(instructions)
                new_text = validated if validated.strip() else ""

            is_noop = (
                new_text == prev_text
                and (
                    (bool(history) and history[-1]["body"] == new_text)
                    or (not new_text and not history)
                )
            )
            if not is_noop:
                author = _normalize_instructions_author(instructions_author)
                next_seq = (history[-1]["seq"] + 1) if history else 1
                body_bytes = new_text.encode("utf-8")
                ts_ms = int((now if now is not None else time.time()) * 1000)
                history.append(
                    {
                        "id": f"v{next_seq}-{hashlib.sha256(body_bytes).hexdigest()[:10]}",
                        "seq": next_seq,
                        "at": ts_ms,
                        "by": author,
                        "size": len(body_bytes),
                        "body": new_text,
                    }
                )
                if len(history) > MAX_INSTRUCTIONS_HISTORY:
                    history = history[-MAX_INSTRUCTIONS_HISTORY:]
                layer["instructionsHistory"] = history

            if new_text:
                layer["instructions"] = new_text
            else:
                layer.pop("instructions", None)

        has_history = bool(_normalize_instructions_history(layer.get("instructionsHistory")))
        if scope_key != "defaults" and _scope_layer_is_empty(layer) and not has_history:
            doc["scopes"].pop(scope_key, None)
            return _empty_scope_layer()

        doc["scopes"][scope_key] = layer
        return copy.deepcopy(layer)

    def _effective_context(
        self,
        doc: dict[str, Any],
        *,
        project: str | None = None,
        role: str | None = None,
        agent_id: str | None = None,
    ) -> tuple[str | None, str | None]:
        eff_project = (
            project.strip()
            if isinstance(project, str) and project.strip()
            else (
                (doc["agentDefaultProject"].get(agent_id) or doc["agentProjects"].get(agent_id))
                if agent_id
                else None
            )
        )
        if isinstance(role, str) and role.strip():
            raw_role: str | None = role.strip().lower()
        elif agent_id and eff_project and agent_id in doc["projectMembers"].get(eff_project, {}):
            # Explicit membership in this project is authoritative, including unroled (`roleId=None`).
            raw_role = doc["projectMembers"][eff_project][agent_id].get("roleId")
        elif agent_id:
            raw_role = doc["agentRoles"].get(agent_id)
        else:
            raw_role = None
        eff_role = raw_role if raw_role and _ROLE_ID_RE.fullmatch(raw_role) else None
        return eff_project, eff_role

    def _cascade_scopes(
        self,
        doc: dict[str, Any],
        *,
        project: str | None = None,
        role: str | None = None,
        group_ids: list[str] | None = None,
        agent_id: str | None = None,
    ) -> list[str]:
        """Build Operator's revision 2 resolution chain (later wins):
        defaults -> role -> project/role -> [legacy groups] -> agent -> project -> project/agent."""
        eff_project, eff_role = self._effective_context(
            doc, project=project, role=role, agent_id=agent_id
        )
        valid_project = (
            eff_project
            if eff_project and _SCOPE_ID_RE.fullmatch(eff_project) and eff_project not in (".", "..")
            else None
        )
        valid_agent = (
            agent_id
            if agent_id and _SCOPE_ID_RE.fullmatch(agent_id) and agent_id not in (".", "..")
            else None
        )

        chain = ["defaults"]
        if eff_role and _ROLE_ID_RE.fullmatch(eff_role):
            chain.append(f"role:{eff_role}")
            if valid_project:
                proj_role_key = f"project:{valid_project}/role:{eff_role}"
                if proj_role_key in doc["scopes"]:
                    chain.append(proj_role_key)

        effective_groups: list[str]
        if group_ids is not None:
            effective_groups = list(group_ids)
        elif valid_agent:
            effective_groups = list(doc["agentGroups"].get(valid_agent, []))
        else:
            effective_groups = []
        if not doc["multiGroupMode"] and len(effective_groups) > 1:
            effective_groups = effective_groups[:1]
        for gid in effective_groups:
            if gid in doc["groups"] or f"group:{gid}" in doc["scopes"]:
                scope_key = f"group:{gid}"
                if scope_key not in chain:
                    chain.append(scope_key)

        if valid_agent:
            chain.append(f"agent:{valid_agent}")
        if valid_project:
            chain.append(f"project:{valid_project}")
        if valid_project and valid_agent:
            chain.append(f"project:{valid_project}/agent:{valid_agent}")
        return chain

    def resolve_effective_view(
        self,
        *,
        harness: str | None,
        project: str | None = None,
        role: str | None = None,
        group_ids: list[str] | None = None,
        agent_id: str | None = None,
        data_home: Path | None = None,
        discovered_skills: Iterable[dict[str, Any]] | None = None,
        known_hub_providers: Iterable[str] | None = None,
        member_account: dict[str, Any] | None = None,
        agent_layer: dict[str, Any] | None = None,
        include_all_project_memberships: bool = False,
        project_names: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """Resolve both the wire `launchConfig` revision 1 payload and rich per-item cascade provenance.

        `agent_layer` is what was chosen for an agent that is about to start: it counts as that
        agent's own settings here, and nothing is saved."""
        doc = self._load()
        if agent_layer:
            doc = copy.deepcopy(doc)
            agent_id = agent_id or _UNBORN_AGENT_ID
            self._patch_scope(doc, _validate_scope_key(f"agent:{agent_id}"), **agent_layer)
        eff_project, eff_role = self._effective_context(
            doc, project=project, role=role, agent_id=agent_id
        )
        effective_data_home = data_home if data_home is not None else self._data_home
        durable_role_scopes, role_bundle_summary = _load_durable_role_bundles(
            effective_data_home,
            project_id=eff_project,
            role_id=eff_role,
        )
        chain = self._cascade_scopes(
            doc, project=eff_project, role=eff_role, group_ids=group_ids, agent_id=agent_id
        )
        # Ensure `project:<pid>/role:<rid>` enters the cascade right after `role:<rid>`
        # when populated via durable `projects/<pid>/roles.json` (D-117a).
        if eff_project and eff_role:
            proj_role_key = f"project:{eff_project}/role:{eff_role}"
            if proj_role_key in durable_role_scopes and proj_role_key not in chain:
                role_key = f"role:{eff_role}"
                if role_key in chain:
                    chain.insert(chain.index(role_key) + 1, proj_role_key)

        def _effective_scope_layer(scope_key: str) -> dict[str, Any]:
            base_layer = durable_role_scopes.get(scope_key)
            stored_layer = doc["scopes"].get(scope_key)
            if not base_layer:
                return stored_layer or {}
            if not stored_layer:
                return base_layer
            merged = copy.deepcopy(base_layer)
            for field in ("settings", "mcpServers", "hubGrants", "skills"):
                if isinstance(stored_layer.get(field), dict) and stored_layer[field]:
                    bucket = copy.deepcopy(merged.get(field) or {})
                    if field in ("mcpServers", "skills"):
                        for item_name, item_val in stored_layer[field].items():
                            if isinstance(item_val, dict) and isinstance(bucket.get(item_name), dict):
                                combined = copy.deepcopy(bucket[item_name])
                                combined.update(copy.deepcopy(item_val))
                                bucket[item_name] = combined
                            else:
                                bucket[item_name] = copy.deepcopy(item_val)
                    else:
                        bucket.update(copy.deepcopy(stored_layer[field]))
                    merged[field] = bucket
            if isinstance(stored_layer.get("instructions"), str):
                merged["instructions"] = stored_layer["instructions"]
            return merged

        target_scope = chain[-1]

        delta_added: dict[str, list[str]] = {
            "skills": [],
            "mcpServers": [],
            "hubGrants": [],
            "settings": [],
        }
        delta_removed: dict[str, list[str]] = {
            "skills": [],
            "mcpServers": [],
            "hubGrants": [],
            "settings": [],
        }

        # 1. Settings (shipped harness defaults -> cascade layers; skipped when harness is unknown)
        settings_val: dict[str, Any] = {}
        settings_prov: dict[str, dict[str, Any]] = {}
        if harness:
            shipped = SHIPPED_HARNESS_DEFAULTS.get(harness, {})
            settings_layers: dict[str, list[dict[str, Any]]] = {}
            pre_project_settings: dict[str, tuple[bool, str | None]] = {}
            pre_agent_settings: dict[str, bool] = {}

            for k, v in shipped.items():
                settings_val[k] = copy.deepcopy(v)
                settings_layers[k] = [{"scope": "shipped", "kind": "shipped", "active": True}]
                pre_project_settings[k] = (True, "shipped")
                pre_agent_settings[k] = True
                settings_prov[k] = {
                    "source": "shipped",
                    "sourceKind": "shipped",
                    "overridden": False,
                    "state": "inherited",
                    "layers": list(settings_layers[k]),
                }

            for scope_key in chain:
                kind = _scope_kind(scope_key)
                layer = _effective_scope_layer(scope_key)
                h_patch = (layer.get("settings") or {}).get(harness)
                if isinstance(h_patch, dict):
                    settings_val = _deep_merge_settings(settings_val, h_patch)
                    for k, v in h_patch.items():
                        active = v is not None
                        hist = settings_layers.setdefault(k, [])
                        hist.append({"scope": scope_key, "kind": kind, "active": active})
                        if kind in ("defaults", "role", "project_role", "group"):
                            pre_agent_settings[k] = active
                        if not _is_project_override_scope(scope_key):
                            pre_project_settings[k] = (active, scope_key)

                        if v is None:
                            settings_prov.pop(k, None)
                            if _is_project_override_scope(scope_key):
                                if k in delta_added["settings"]:
                                    delta_added["settings"].remove(k)
                                if pre_project_settings.get(k, (False, None))[0]:
                                    if k not in delta_removed["settings"]:
                                        delta_removed["settings"].append(k)
                        else:
                            pre_seen = k in pre_project_settings
                            pre_active, pre_src = pre_project_settings.get(k, (False, None))
                            state, re_enabled = _item_provenance_state(
                                final_active=True,
                                final_source=scope_key,
                                pre_project_seen=pre_seen,
                                pre_project_active=pre_active,
                                pre_agent_active=pre_agent_settings.get(k, False),
                            )
                            entry_prov: dict[str, Any] = {
                                "source": scope_key,
                                "sourceKind": kind,
                                "overridden": scope_key == target_scope and target_scope != "defaults",
                                "state": state,
                                "layers": list(hist),
                            }
                            if pre_src is not None and _is_project_override_scope(scope_key):
                                entry_prov["preProjectSource"] = pre_src
                            if re_enabled:
                                entry_prov["reEnabledHere"] = True
                            settings_prov[k] = entry_prov
                            if _is_project_override_scope(scope_key):
                                if k in delta_removed["settings"]:
                                    delta_removed["settings"].remove(k)
                                if not pre_active and k not in delta_added["settings"]:
                                    delta_added["settings"].append(k)

        # 2. Custom non-Hub MCP servers
        mcp_merged: dict[str, dict[str, Any]] = {}
        mcp_prov: dict[str, dict[str, Any]] = {}
        mcp_layers: dict[str, list[dict[str, Any]]] = {}
        mcp_pre_agent_active: dict[str, bool] = {}
        mcp_pre_project: dict[str, tuple[bool, str | None]] = {}
        mcp_origin: dict[str, str] = {}

        for scope_key in chain:
            kind = _scope_kind(scope_key)
            layer = _effective_scope_layer(scope_key)
            for name, entry in (layer.get("mcpServers") or {}).items():
                cur = copy.deepcopy(mcp_merged.get(name, {}))
                if "spec" in entry and entry["spec"] is not None:
                    cur["spec"] = copy.deepcopy(entry["spec"])
                if "enabled" in entry:
                    cur["enabled"] = bool(entry["enabled"])
                elif "enabled" not in cur:
                    cur["enabled"] = True
                mcp_merged[name] = cur
                enabled = bool(cur.get("enabled", True))
                if name not in mcp_origin:
                    mcp_origin[name] = scope_key
                hist = mcp_layers.setdefault(name, [])
                hist.append({"scope": scope_key, "kind": kind, "enabled": enabled})
                if kind in ("defaults", "role", "project_role", "group"):
                    mcp_pre_agent_active[name] = enabled
                if not _is_project_override_scope(scope_key):
                    mcp_pre_project[name] = (enabled, scope_key)

        for name in sorted(mcp_merged):
            cur = mcp_merged[name]
            hist = mcp_layers[name]
            final_scope = hist[-1]["scope"]
            final_enabled = bool(cur.get("enabled", True))
            pre_seen = name in mcp_pre_project
            pre_active, pre_src = mcp_pre_project.get(name, (False, None))
            state, re_enabled = _item_provenance_state(
                final_active=final_enabled,
                final_source=final_scope,
                pre_project_seen=pre_seen,
                pre_project_active=pre_active,
                pre_agent_active=mcp_pre_agent_active.get(name, False),
            )
            prov: dict[str, Any] = {
                "source": final_scope,
                "sourceKind": _scope_kind(final_scope),
                "overridden": final_scope == target_scope and target_scope != "defaults",
                "enabled": final_enabled,
                "state": state,
                "originSource": mcp_origin[name],
                "layers": list(hist),
            }
            if pre_src is not None:
                prov["preProjectSource"] = pre_src
                prov["preProjectEnabled"] = pre_active
            if re_enabled:
                prov["reEnabledHere"] = True
            mcp_prov[name] = prov
            if state == "added_here":
                delta_added["mcpServers"].append(name)
            elif state == "removed_here":
                delta_removed["mcpServers"].append(name)

        resolved_mcp: dict[str, dict[str, Any]] = {}
        for name in sorted(mcp_merged):
            entry = mcp_merged[name]
            if entry.get("enabled", True) and isinstance(entry.get("spec"), dict):
                _validate_mcp_server_name(name)
                resolved_mcp[name] = _validate_mcp_server_spec(name, entry["spec"])

        # 3. Shared MCP Hub grants (later tier wins; project/agent overrides agent and role)
        grants_val: dict[str, str] = {}
        grants_prov: dict[str, dict[str, Any]] = {}
        grants_layers: dict[str, list[dict[str, Any]]] = {}
        grants_pre_agent_active: dict[str, bool] = {}
        grants_pre_project: dict[str, tuple[bool, str | None, str | None]] = {}
        grants_origin: dict[str, str] = {}

        for scope_key in chain:
            kind = _scope_kind(scope_key)
            layer = _effective_scope_layer(scope_key)
            for target, effect in (layer.get("hubGrants") or {}).items():
                if effect in ("allow", "deny"):
                    grants_val[target] = effect
                    allowed = effect == "allow"
                    if target not in grants_origin:
                        grants_origin[target] = scope_key
                    hist = grants_layers.setdefault(target, [])
                    hist.append({"scope": scope_key, "kind": kind, "effect": effect})
                    if kind in ("defaults", "role", "project_role", "group"):
                        grants_pre_agent_active[target] = allowed
                    if not _is_project_override_scope(scope_key):
                        grants_pre_project[target] = (allowed, scope_key, effect)

        for target in sorted(grants_val):
            effect = grants_val[target]
            hist = grants_layers[target]
            final_scope = hist[-1]["scope"]
            final_allowed = effect == "allow"
            pre_seen = target in grants_pre_project
            pre_active, pre_src, pre_effect = grants_pre_project.get(target, (False, None, None))
            state, re_enabled = _item_provenance_state(
                final_active=final_allowed,
                final_source=final_scope,
                pre_project_seen=pre_seen,
                pre_project_active=pre_active,
                pre_agent_active=grants_pre_agent_active.get(target, False),
            )
            prov = {
                "source": final_scope,
                "sourceKind": _scope_kind(final_scope),
                "effect": effect,
                "overridden": final_scope == target_scope and target_scope != "defaults",
                "state": state,
                "originSource": grants_origin[target],
                "layers": list(hist),
            }
            if pre_src is not None:
                prov["preProjectSource"] = pre_src
                prov["preProjectEffect"] = pre_effect
            if re_enabled:
                prov["reEnabledHere"] = True
            grants_prov[target] = prov
            if state == "added_here":
                delta_added["hubGrants"].append(target)
            elif state == "removed_here":
                delta_removed["hubGrants"].append(target)

        resolved_grants = [
            {"target": target, "effect": grants_val[target]}
            for target in sorted(grants_val)
        ]

        # 4. Launch-local skills
        skills_merged: dict[str, dict[str, Any]] = {}
        skills_prov: dict[str, dict[str, Any]] = {}
        skills_layers: dict[str, list[dict[str, Any]]] = {}
        skills_pre_agent_active: dict[str, bool] = {}
        skills_pre_project: dict[str, tuple[bool, str | None]] = {}
        skills_origin: dict[str, str] = {}

        for scope_key in chain:
            kind = _scope_kind(scope_key)
            layer = _effective_scope_layer(scope_key)
            for name, entry in (layer.get("skills") or {}).items():
                cur = copy.deepcopy(skills_merged.get(name, {}))
                if "content" in entry and entry["content"] is not None:
                    cur["content"] = entry["content"]
                if "enabled" in entry:
                    cur["enabled"] = bool(entry["enabled"])
                elif "enabled" not in cur:
                    cur["enabled"] = True
                skills_merged[name] = cur
                enabled = bool(cur.get("enabled", True))
                if name not in skills_origin:
                    skills_origin[name] = scope_key
                hist = skills_layers.setdefault(name, [])
                hist.append({"scope": scope_key, "kind": kind, "enabled": enabled})
                if kind in ("defaults", "role", "project_role", "group"):
                    skills_pre_agent_active[name] = enabled
                if not _is_project_override_scope(scope_key):
                    skills_pre_project[name] = (enabled, scope_key)

        for name in sorted(skills_merged):
            cur = skills_merged[name]
            hist = skills_layers[name]
            final_scope = hist[-1]["scope"]
            final_enabled = bool(cur.get("enabled", True))
            pre_seen = name in skills_pre_project
            pre_active, pre_src = skills_pre_project.get(name, (False, None))
            state, re_enabled = _item_provenance_state(
                final_active=final_enabled,
                final_source=final_scope,
                pre_project_seen=pre_seen,
                pre_project_active=pre_active,
                pre_agent_active=skills_pre_agent_active.get(name, False),
            )
            prov = {
                "source": final_scope,
                "sourceKind": _scope_kind(final_scope),
                "enabled": final_enabled,
                "overridden": final_scope == target_scope and target_scope != "defaults",
                "state": state,
                "originSource": skills_origin[name],
                "layers": list(hist),
            }
            if pre_src is not None:
                prov["preProjectSource"] = pre_src
                prov["preProjectEnabled"] = pre_active
            if re_enabled:
                prov["reEnabledHere"] = True
            skills_prov[name] = prov
            if state == "added_here":
                delta_added["skills"].append(name)
            elif state == "removed_here":
                delta_removed["skills"].append(name)

        resolved_skills: list[dict[str, str]] = []
        unresolved_role_skills: list[str] = []
        for name in sorted(skills_merged):
            entry = skills_merged[name]
            if not entry.get("enabled", True):
                continue
            if isinstance(entry.get("content"), str):
                _validate_skill_name(name)
                content = _validate_skill_content(name, entry["content"])
                resolved_skills.append({"name": name, "content": content})
            elif name.lower() not in LOCKED_SKILLS:
                disk_content = _resolve_named_skill_content(
                    name,
                    harness=harness,
                    data_home=effective_data_home,
                    project_id=eff_project,
                )
                if disk_content is not None:
                    _validate_skill_name(name)
                    content = _validate_skill_content(name, disk_content)
                    resolved_skills.append({"name": name, "content": content})
                else:
                    unresolved_role_skills.append(name)
        existing_skill_names = {item["name"] for item in resolved_skills}
        disabled_skill_names = {
            name for name, entry in skills_merged.items() if not entry.get("enabled", True)
        }
        for bundled in load_bundled_lens_skills(harness):
            bname = bundled["name"]
            if bname in existing_skill_names or bname in disabled_skill_names:
                continue
            if len(resolved_skills) >= MAX_LAUNCH_SKILLS:
                break
            resolved_skills.append(bundled)
            existing_skill_names.add(bname)

        # 5. Standing instructions (single-copy .md files on disk + scope/agent/member addenda, D-115/D-116)
        scope_addenda: list[tuple[str, str]] = []
        for scope_key in chain:
            layer = _effective_scope_layer(scope_key)
            raw_inst = layer.get("instructions")
            if isinstance(raw_inst, str) and raw_inst.strip():
                scope_addenda.append((scope_key, raw_inst))

        # Multi-project runtime compilation: when delivering launchConfig to a live agent
        # belonging to 2+ projects, include every project's isolated role, instructions,
        # member addenda, and enabled skills without mixing roles across projects.
        all_memberships: list[tuple[str, str | None]] = []
        if include_all_project_memberships and agent_id:
            seen_pids: set[str] = set()
            if eff_project:
                all_memberships.append((eff_project, eff_role))
                seen_pids.add(eff_project)
            for pid in sorted(doc.get("projectMembers") or {}):
                members_map = (doc.get("projectMembers") or {}).get(pid)
                if not isinstance(members_map, dict) or agent_id not in members_map:
                    continue
                if pid in seen_pids:
                    continue
                raw_sec_role = members_map[agent_id].get("roleId")
                sec_role = (
                    raw_sec_role.strip().lower()
                    if isinstance(raw_sec_role, str)
                    and raw_sec_role.strip()
                    and _ROLE_ID_RE.fullmatch(raw_sec_role.strip().lower())
                    else None
                )
                all_memberships.append((pid, sec_role))
                seen_pids.add(pid)

        if len(all_memberships) >= 2:
            project_scoped_kinds = ("role", "project", "project_role", "project_agent")
            primary_proj_addenda: list[tuple[str, str]] = []
            global_addenda: list[tuple[str, str]] = []
            for skey, sbody in scope_addenda:
                if _scope_kind(skey) in project_scoped_kinds:
                    primary_proj_addenda.append((skey, sbody))
                else:
                    global_addenda.append((skey, sbody))

            membership_payloads: list[dict[str, Any]] = []
            for idx, (mpid, mrole) in enumerate(all_memberships):
                pname = project_names.get(mpid) if project_names else None
                if idx == 0 and mpid == eff_project:
                    membership_payloads.append(
                        {
                            "projectId": mpid,
                            "projectName": pname,
                            "roleId": mrole,
                            "scopeAddenda": primary_proj_addenda,
                        }
                    )
                    continue
                sec_view = self.resolve_effective_view(
                    harness=harness,
                    project=mpid,
                    role=mrole,
                    group_ids=group_ids,
                    agent_id=agent_id,
                    data_home=effective_data_home,
                    discovered_skills=discovered_skills,
                    known_hub_providers=known_hub_providers,
                    agent_layer=agent_layer,
                    include_all_project_memberships=False,
                )
                sec_chain = self._cascade_scopes(
                    doc, project=mpid, role=mrole, group_ids=group_ids, agent_id=agent_id
                )
                sec_durable, _ = _load_durable_role_bundles(
                    effective_data_home, project_id=mpid, role_id=mrole
                )
                if mpid and mrole:
                    sec_pr = f"project:{mpid}/role:{mrole}"
                    if sec_pr in sec_durable and sec_pr not in sec_chain:
                        rkey = f"role:{mrole}"
                        if rkey in sec_chain:
                            sec_chain.insert(sec_chain.index(rkey) + 1, sec_pr)
                sec_addenda: list[tuple[str, str]] = []
                for skey in sec_chain:
                    if _scope_kind(skey) not in project_scoped_kinds:
                        continue
                    slayer = (
                        doc["scopes"].get(skey)
                        or sec_durable.get(skey)
                        or {}
                    )
                    sraw = slayer.get("instructions")
                    if isinstance(sraw, str) and sraw.strip():
                        sec_addenda.append((skey, sraw))
                membership_payloads.append(
                    {
                        "projectId": mpid,
                        "projectName": pname,
                        "roleId": mrole,
                        "scopeAddenda": sec_addenda,
                    }
                )
                # `sec_view` already resolved the full per-project cascade (including
                # `agent:<id>` disables and any `project:<pid>` / `project:<pid>/agent:<id>`
                # re-enables), so merging unconditionally is symmetric regardless of which
                # project is default and lets the fail-closed bounds checks below surface
                # over-limit merges instead of silently dropping entries.
                sec_lc = sec_view.get("launchConfig") or {}
                for sk_item in sec_lc.get("skills") or []:
                    sname = sk_item.get("name")
                    if isinstance(sname, str) and sname not in existing_skill_names:
                        resolved_skills.append(copy.deepcopy(sk_item))
                        existing_skill_names.add(sname)
                for missing_s in (sec_view.get("roleDelivery") or {}).get("missingRoleSkills") or []:
                    if isinstance(missing_s, str) and missing_s not in unresolved_role_skills:
                        unresolved_role_skills.append(missing_s)
                for mname, mspec in (sec_lc.get("mcpServers") or {}).items():
                    if isinstance(mname, str) and mname not in resolved_mcp:
                        resolved_mcp[mname] = copy.deepcopy(mspec)

            resolved_instructions, inst_sources = compile_multi_project_standing_instructions(
                effective_data_home,
                memberships=membership_payloads,
                global_addenda=global_addenda,
            )
        else:
            resolved_instructions, inst_sources = compile_standing_instructions(
                effective_data_home,
                project_id=eff_project,
                role_id=eff_role,
                scope_addenda=scope_addenda,
            )

        # Fail-closed final merged bounds check (matching Phase 1 Rust/Zod).
        if settings_val:
            _validate_settings_size(settings_val)
        if len(resolved_mcp) > MAX_LAUNCH_MCP_SERVERS:
            raise ValueError(
                f"launchConfig.mcpServers exceeds limit of {MAX_LAUNCH_MCP_SERVERS}"
            )
        if len(resolved_skills) > MAX_LAUNCH_SKILLS:
            raise ValueError(
                f"launchConfig.skills exceeds limit of {MAX_LAUNCH_SKILLS}"
            )

        # Nexus MCP Hub is the sole grant authority; never emit hubGrants in launchConfig.
        launch_config: dict[str, Any] | None = None
        if settings_val or resolved_mcp or resolved_skills or resolved_instructions:
            launch_config = {"version": LAUNCH_CONFIG_VERSION}
            if settings_val:
                launch_config["settings"] = settings_val
            if resolved_mcp:
                launch_config["mcpServers"] = resolved_mcp
            if resolved_skills:
                launch_config["skills"] = resolved_skills
            if resolved_instructions:
                launch_config["instructions"] = resolved_instructions

        added_count = sum(len(v) for v in delta_added.values())
        removed_count = sum(len(v) for v in delta_removed.values())
        member_override_scope = (
            f"project:{eff_project}/agent:{agent_id}"
            if eff_project and agent_id
            else None
        )
        member_layer = (
            doc["scopes"].get(member_override_scope)
            if member_override_scope
            else None
        )
        has_member_overrides = bool(
            member_override_scope and not _scope_layer_is_empty(member_layer)
        )
        raw_member_inst = (
            member_layer.get("instructions")
            if isinstance(member_layer, dict)
            else None
        )
        member_instructions = (
            raw_member_inst
            if isinstance(raw_member_inst, str) and raw_member_inst.strip()
            else None
        )
        member_inst_history_chrono = _normalize_instructions_history(
            member_layer.get("instructionsHistory")
            if isinstance(member_layer, dict)
            else None
        )
        member_instructions_history = list(reversed(member_inst_history_chrono))
        latest_inst = member_instructions_history[0] if member_instructions_history else None
        member_instructions_meta = (
            {
                "versionId": latest_inst["id"],
                "seq": latest_inst["seq"],
                "at": latest_inst["at"],
                "by": latest_inst["by"],
                "size": latest_inst["size"],
                "versionCount": len(member_instructions_history),
            }
            if latest_inst is not None
            else None
        )

        effective_skill_names: list[str] = []
        seen_eff_skills: set[str] = set()
        for base_s in role_bundle_summary.get("baseSkills") or []:
            if isinstance(base_s, str) and base_s.strip():
                k = base_s.strip().lower()
                if k not in seen_eff_skills:
                    seen_eff_skills.add(k)
                    effective_skill_names.append(base_s.strip())
        for sname, sprov in sorted(skills_prov.items()):
            if sprov.get("enabled") is True:
                k = sname.lower()
                if k not in seen_eff_skills:
                    seen_eff_skills.add(k)
                    effective_skill_names.append(sname)

        member_since: int | None = None
        if eff_project and agent_id:
            member_record = (doc.get("projectMembers") or {}).get(eff_project, {}).get(agent_id)
            if isinstance(member_record, dict):
                member_since = _normalize_joined_at(member_record.get("joinedAt"))
        sanitized_member_account = (
            project_member_account_metadata(member_account)
            if member_account is not None
            else None
        )

        role_delivery = role_delivery_capabilities(
            harness,
            hub_enforced=detect_mcp_hub_deny_enforced(),
            unresolved_skills=unresolved_role_skills,
        )

        effective_view: dict[str, Any] = {
            "harness": harness or "",
            "cascade": chain,
            "roleId": eff_role,
            "projectId": eff_project,
            "memberSince": member_since,
            "memberAccount": sanitized_member_account,
            "hasMemberOverrides": has_member_overrides,
            "memberInstructions": member_instructions,
            "memberInstructionsMeta": member_instructions_meta,
            "memberInstructionsHistory": member_instructions_history,
            "effectiveSkillNames": effective_skill_names,
            "launchConfig": launch_config,
            "roleBundle": role_bundle_summary,
            "roleDelivery": role_delivery,
            "projectDelta": {
                "added": delta_added,
                "removed": delta_removed,
                "addedCount": added_count,
                "removedCount": removed_count,
            },
            "provenance": {
                "settings": settings_prov,
                "mcpServers": mcp_prov,
                "hubGrants": grants_prov,
                "skills": skills_prov,
                "instructions": {
                    "sources": inst_sources,
                    "sha256": resolved_instructions["sha256"] if resolved_instructions else None,
                    "bytes": len(resolved_instructions["text"].encode("utf-8")) if resolved_instructions else 0,
                    "roleId": eff_role,
                    "projectId": eff_project,
                    "hasMemberInstructions": bool(member_instructions),
                },
            },
        }
        library_meta = self.collect_library_items(
            project=eff_project,
            data_home=effective_data_home,
            doc=doc,
        )
        all_known_hub = set(library_meta["knownHubProviders"])
        if known_hub_providers is not None:
            for pid in known_hub_providers:
                if isinstance(pid, str) and pid.strip():
                    all_known_hub.add(pid.strip())
        all_known_custom = {
            item["name"] for item in library_meta["customMcpServers"]
        }
        effective_view["skillWarnings"] = evaluate_skill_warnings(
            effective_view,
            discovered_skills=discovered_skills,
            known_hub_providers=all_known_hub,
            known_custom_mcp_servers=all_known_custom,
            agent_id=agent_id,
        )
        return effective_view

    def collect_library_items(
        self,
        *,
        project: str | None = None,
        data_home: Path | None = None,
        doc: dict[str, Any] | None = None,
        include_specs: bool = False,
    ) -> dict[str, Any]:
        """Collect custom MCP servers (with secret-free summaries), scope/role skills,
        and referenced Hub providers across `agentConfig` scopes and durable role files."""
        active_doc = doc if doc is not None else self._load()
        effective_data_home = data_home if data_home is not None else self._data_home
        clean_project = (
            project.strip()
            if isinstance(project, str) and project.strip() and _SAFE_PROJECT_ID_RE.fullmatch(project.strip())
            else None
        )

        custom_servers: dict[str, dict[str, Any]] = {}
        custom_specs: dict[str, dict[str, Any]] = {}
        scope_skills: dict[str, dict[str, Any]] = {}
        known_hub_providers: set[str] = set()

        def _ingest_mcp(scope_label: str, raw_mcp: Any) -> None:
            if not isinstance(raw_mcp, dict):
                return
            for name, entry in raw_mcp.items():
                if not isinstance(name, str) or not isinstance(entry, dict):
                    continue
                spec = entry.get("spec")
                if not isinstance(spec, dict):
                    continue
                server_type, summary = summarize_mcp_server_spec(spec)
                if include_specs and name not in custom_specs:
                    custom_specs[name] = copy.deepcopy(spec)
                existing = custom_servers.get(name)
                if existing is None:
                    custom_servers[name] = {
                        "name": name,
                        "type": server_type,
                        "summary": summary,
                        "definedInScopes": [scope_label],
                        "locked": name.lower() in LOCKED_MCP_SERVERS,
                    }
                else:
                    if scope_label not in existing["definedInScopes"]:
                        existing["definedInScopes"].append(scope_label)
                    if not existing["summary"] and summary:
                        existing["type"] = server_type
                        existing["summary"] = summary

        def _ingest_grants(raw_grants: Any) -> None:
            if not isinstance(raw_grants, dict):
                return
            for target in raw_grants:
                if not isinstance(target, str):
                    continue
                cleaned = target.strip()
                if not cleaned or cleaned == "*":
                    continue
                provider = cleaned.split("/", 1)[0].split("__", 1)[0].strip()
                if provider and provider != "*":
                    known_hub_providers.add(provider)

        def _ingest_skills(source_kind: str, raw_skills: Any) -> None:
            if isinstance(raw_skills, dict):
                for name, entry in raw_skills.items():
                    if not isinstance(name, str) or not name.strip():
                        continue
                    skill_name = name.strip()
                    key = skill_name.lower()
                    content = entry.get("content") if isinstance(entry, dict) else None
                    if isinstance(content, str) and content.strip():
                        parsed = parse_skill_metadata(content, skill_name)
                        scope_skills[key] = {
                            "name": skill_name,
                            "description": parsed.description,
                            "source": source_kind,
                            "locked": key in LOCKED_SKILLS,
                            "allowedTools": list(parsed.allowed_tools),
                            "requiredMcpServers": list(parsed.required_mcp_servers),
                        }
                    elif key not in scope_skills:
                        scope_skills[key] = {
                            "name": skill_name,
                            "description": "",
                            "source": source_kind,
                            "locked": key in LOCKED_SKILLS,
                            "allowedTools": [],
                            "requiredMcpServers": [],
                        }
            elif isinstance(raw_skills, list):
                for name in raw_skills:
                    if not isinstance(name, str) or not name.strip():
                        continue
                    skill_name = name.strip()
                    key = skill_name.lower()
                    if key not in scope_skills:
                        scope_skills[key] = {
                            "name": skill_name,
                            "description": "",
                            "source": source_kind,
                            "locked": key in LOCKED_SKILLS,
                            "allowedTools": [],
                            "requiredMcpServers": [],
                        }

        for scope_key in sorted(active_doc.get("scopes") or {}):
            layer = active_doc["scopes"].get(scope_key)
            if not isinstance(layer, dict):
                continue
            _ingest_mcp(scope_key, layer.get("mcpServers"))
            _ingest_grants(layer.get("hubGrants"))
            _ingest_skills("scope", layer.get("skills"))

        if effective_data_home is not None:
            home = Path(effective_data_home)
            if not home.is_symlink():
                global_doc = _read_disk_json(home / GLOBAL_ROLE_DEFAULTS_FILENAME)
                if isinstance(global_doc, dict) and isinstance(global_doc.get("roles"), dict):
                    for rid, bundle in sorted(global_doc["roles"].items()):
                        if isinstance(rid, str) and isinstance(bundle, dict):
                            _ingest_mcp(f"role:{rid}", bundle.get("mcpServers"))
                            _ingest_grants(bundle.get("hubGrants"))
                            _ingest_skills("role", bundle.get("skills"))
                if clean_project:
                    _, proj_base_skills, proj_bundles, _ = _resolve_team_roles_doc_from_disk(
                        home, clean_project, global_doc
                    )
                    _ingest_skills("role", proj_base_skills)
                    for rid, bundle in sorted(proj_bundles.items()):
                        if isinstance(rid, str) and isinstance(bundle, dict):
                            _ingest_mcp(
                                f"project:{clean_project}/role:{rid}",
                                bundle.get("mcpServers"),
                            )
                            _ingest_grants(bundle.get("hubGrants"))
                            _ingest_skills("role", bundle.get("skills"))

        custom_list = []
        for name in sorted(custom_servers):
            item = custom_servers[name]
            item["definedInScopes"] = sorted(item["definedInScopes"])
            custom_list.append(item)

        out: dict[str, Any] = {
            "customMcpServers": custom_list,
            "scopeSkills": [scope_skills[k] for k in sorted(scope_skills)],
            "knownHubProviders": sorted(known_hub_providers),
        }
        if include_specs:
            out["customMcpSpecs"] = custom_specs
        return out

    def resolve_launch_config(
        self,
        *,
        harness: str | None,
        project: str | None = None,
        role: str | None = None,
        group_ids: list[str] | None = None,
        agent_id: str | None = None,
        data_home: Path | None = None,
        agent_layer: dict[str, Any] | None = None,
        include_all_project_memberships: bool = True,
        project_names: Mapping[str, str] | None = None,
    ) -> dict[str, Any] | None:
        """Resolve one bounded wire `launchConfig` revision 1 dict, or `None` when empty."""
        return self.resolve_effective_view(
            harness=harness,
            project=project,
            role=role,
            group_ids=group_ids,
            agent_id=agent_id,
            data_home=data_home,
            agent_layer=agent_layer,
            include_all_project_memberships=include_all_project_memberships,
            project_names=project_names,
        )["launchConfig"]

    def compute_agent_tool_requirements(
        self,
        *,
        agent_id: str,
        project_id: str | None = None,
        harness: str | None = None,
        role: str | None = None,
        discovered_skills: list[dict[str, Any]] | None = None,
        data_home: Path | None = None,
    ) -> dict[str, Any]:
        """Compute strictly read-only MCP tool/provider requirements for one agent
        derived from its effective roles and enabled skills.

        Never writes state and never enforces grants; Nexus MCP Hub is the sole
        grant authority.
        """
        clean_agent = agent_id.strip()
        if not clean_agent:
            raise ValueError("agentId must be a non-empty string")
        doc = self._load()
        effective_data_home = data_home if data_home is not None else self._data_home
        effective = self.resolve_effective_view(
            harness=harness or "claude",
            project=project_id,
            role=role,
            agent_id=clean_agent,
            discovered_skills=discovered_skills,
            data_home=effective_data_home,
        )
        eff_project = effective.get("projectId")
        eff_role = effective.get("roleId")

        # target -> {"providerId": str, "toolId": str | None, "sources": {(kind, id): label}}
        req_map: dict[str, dict[str, Any]] = {}

        def _add_requirement(
            raw_target: str,
            *,
            source_kind: str,
            source_id: str,
            source_label: str,
        ) -> None:
            cleaned = str(raw_target or "").strip()
            if not cleaned or cleaned == "*":
                return
            provider_id = ""
            tool_id: str | None = None
            if "/" in cleaned:
                left, right = cleaned.split("/", 1)
                provider_id = left.strip()
                right_clean = right.strip()
                tool_id = right_clean if right_clean and right_clean != "*" else None
            elif "__" in cleaned:
                left, right = cleaned.split("__", 1)
                provider_id = left.strip()
                right_clean = right.strip()
                tool_id = right_clean if right_clean and right_clean != "*" else None
            else:
                provider_id = cleaned
            if not provider_id or provider_id == "*":
                return
            if provider_id.lower() in LOCKED_MCP_SERVERS:
                return
            target = f"{provider_id}/{tool_id}" if tool_id else provider_id
            entry = req_map.get(target)
            if entry is None:
                entry = {
                    "target": target,
                    "providerId": provider_id,
                    "toolId": tool_id,
                    "sources": {},
                }
                req_map[target] = entry
            entry["sources"].setdefault((source_kind, source_id), source_label)

        def _ingest_role_hints(
            raw_grants: Any,
            *,
            role_id: str,
            role_label: str,
        ) -> None:
            if not isinstance(raw_grants, dict):
                return
            for raw_target, effect in raw_grants.items():
                if not isinstance(raw_target, str):
                    continue
                if effect == "allow":
                    _add_requirement(
                        raw_target,
                        source_kind="role",
                        source_id=role_id,
                        source_label=role_label,
                    )

        # 1. Role tool requirements (read-only from durable role definitions & legacy role scopes).
        if isinstance(eff_role, str) and eff_role.strip():
            rid = eff_role.strip()
            role_label = rid
            global_role_bundle: dict[str, Any] | None = None
            project_role_bundle: dict[str, Any] | None = None
            if effective_data_home is not None:
                home = Path(effective_data_home)
                if not home.is_symlink():
                    global_doc = _read_disk_json(home / GLOBAL_ROLE_DEFAULTS_FILENAME)
                    if isinstance(global_doc, dict) and isinstance(global_doc.get("roles"), dict):
                        cand = global_doc["roles"].get(rid)
                        if isinstance(cand, dict):
                            global_role_bundle = cand
                    if isinstance(eff_project, str) and eff_project.strip() and _SAFE_PROJECT_ID_RE.fullmatch(eff_project.strip()):
                        is_team_roles, _, proj_bundles, proj_labels = _resolve_team_roles_doc_from_disk(
                            home, eff_project.strip(), global_doc
                        )
                        cand = proj_bundles.get(rid)
                        if isinstance(cand, dict):
                            project_role_bundle = cand
                            if is_team_roles:
                                # Effective bundle already incorporates global defaults + removals.
                                global_role_bundle = None
                        if rid in proj_labels:
                            role_label = proj_labels[rid]
            if global_role_bundle is not None:
                _ingest_role_hints(
                    global_role_bundle.get("hubGrants"),
                    role_id=rid,
                    role_label=role_label,
                )
            if project_role_bundle is not None:
                _ingest_role_hints(
                    project_role_bundle.get("hubGrants"),
                    role_id=rid,
                    role_label=role_label,
                )
            scopes = doc.get("scopes") or {}
            role_scope = scopes.get(f"role:{rid}")
            if isinstance(role_scope, dict):
                _ingest_role_hints(
                    role_scope.get("hubGrants"),
                    role_id=rid,
                    role_label=role_label,
                )
            if isinstance(eff_project, str) and eff_project.strip():
                proj_role_scope = scopes.get(f"project:{eff_project.strip()}/role:{rid}")
                if isinstance(proj_role_scope, dict):
                    _ingest_role_hints(
                        proj_role_scope.get("hubGrants"),
                        role_id=rid,
                        role_label=role_label,
                    )

        # 2. Enabled skills' tool requirements (`requiredMcpServers` + `mcp__<provider>__<tool>` in `allowedTools`).
        skill_meta_by_key: dict[str, dict[str, Any]] = {}
        library_meta = self.collect_library_items(
            project=eff_project if isinstance(eff_project, str) else None,
            data_home=effective_data_home,
            doc=doc,
        )
        for item in library_meta.get("scopeSkills") or []:
            if isinstance(item, dict) and isinstance(item.get("name"), str):
                skill_meta_by_key[item["name"].strip().lower()] = item
        for item in discovered_skills or []:
            if isinstance(item, dict) and isinstance(item.get("name"), str):
                key = item["name"].strip().lower()
                if key:
                    skill_meta_by_key[key] = item

        for raw_skill in effective.get("effectiveSkillNames") or []:
            if not isinstance(raw_skill, str) or not raw_skill.strip():
                continue
            skill_name = raw_skill.strip()
            meta = skill_meta_by_key.get(skill_name.lower())
            if not isinstance(meta, dict):
                continue
            for srv in meta.get("requiredMcpServers") or []:
                if isinstance(srv, str) and srv.strip():
                    _add_requirement(
                        srv.strip(),
                        source_kind="skill",
                        source_id=skill_name,
                        source_label=skill_name,
                    )
            for tool_entry in meta.get("allowedTools") or []:
                if not isinstance(tool_entry, str):
                    continue
                m = re.match(r"^mcp__([A-Za-z0-9._-]+)__([A-Za-z0-9._*-]+)$", tool_entry.strip())
                if m:
                    prov, tool = m.group(1), m.group(2)
                    target = f"{prov}/{tool}" if tool and tool != "*" else prov
                    _add_requirement(
                        target,
                        source_kind="skill",
                        source_id=skill_name,
                        source_label=skill_name,
                    )

        requirements: list[dict[str, Any]] = []
        for target in sorted(req_map):
            entry = req_map[target]
            sources = [
                {"kind": kind, "id": sid, "label": label}
                for (kind, sid), label in sorted(entry["sources"].items())
            ]
            req_obj: dict[str, Any] = {
                "target": entry["target"],
                "providerId": entry["providerId"],
                "sources": sources,
            }
            if entry["toolId"] is not None:
                req_obj["toolId"] = entry["toolId"]
            requirements.append(req_obj)

        return {
            "agentId": clean_agent,
            "requirements": requirements,
        }
