"""Honest, read-only folder access and permissions summary per agent harness (D-119a, T-1613).

Reports only the working folders, permission modes, bridge hooks, and auto-approve state that
Nexus actually launches and enforces for each harness (`claude`, `codex`, `agy`, `opencode`,
`hermes`). Never invents fake read-only toggles or unimplemented sandbox controls; `capabilities`
explicitly flags which controls are editable today and which remain read-only until Nexus
enforces them per harness.
"""

from __future__ import annotations

import re
from typing import Any

from lens_nexus_plugin.agent_skills import normalize_harness

_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

_CLAUDE_BRIDGE_HOOKS = (
    "SessionStart",
    "Stop",
    "StopFailure",
    "UserPromptSubmit",
    "PreCompact",
    "MessageDisplay",
)
_CODEX_BRIDGE_HOOKS = ("SessionStart",)

_ENFORCED_NOTICE = (
    "Shown read-only from the harness launch defaults Nexus enforces today; "
    "folder and permission edits unlock per harness as Nexus enforces them."
)


def _safe_segment(value: str | None) -> str | None:
    if not isinstance(value, str):
        return None
    clean = value.strip()
    if not clean or clean in (".", "..") or not _SAFE_SEGMENT_RE.fullmatch(clean):
        return None
    return clean


def _extract_claude_additional_dirs(launch_settings: dict[str, Any] | None) -> list[str]:
    if not isinstance(launch_settings, dict):
        return []
    perms = launch_settings.get("permissions")
    raw_dirs = (
        perms.get("additionalDirectories")
        if isinstance(perms, dict)
        else launch_settings.get("additionalDirectories")
    )
    if not isinstance(raw_dirs, list):
        return []
    seen: set[str] = set()
    out: list[str] = []
    for item in raw_dirs:
        if isinstance(item, str) and item.strip():
            cleaned = item.strip()
            if cleaned not in seen:
                seen.add(cleaned)
                out.append(cleaned)
    return out


def build_agent_access_summary(
    *,
    agent_id: str,
    harness: str | None,
    cwd: str | None = None,
    session_id: str | None = None,
    auto_approve: bool | None = None,
    is_remote: bool = False,
    launch_settings: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Build one honest, read-only folder access & permissions summary (`D-119a`)."""
    norm_harness = normalize_harness(harness) or "claude"
    clean_cwd = cwd.strip() if isinstance(cwd, str) and cwd.strip() else None
    safe_agent = _safe_segment(agent_id)
    safe_session = _safe_segment(session_id)

    folders: list[dict[str, Any]] = []
    bridge_hooks: list[dict[str, Any]] = []

    if norm_harness == "claude":
        if safe_agent:
            session_path = (
                f"~/.nexus/agents/{safe_agent}/sessions/{safe_session}"
                if safe_session
                else f"~/.nexus/agents/{safe_agent}/sessions/<session>"
            )
            folders.append(
                {
                    "path": session_path,
                    "label": "Agent session directory",
                    "mode": "rw",
                    "kind": "session_workdir",
                    "source": "nexus",
                    "locked": True,
                    "note": "Private Nexus working directory for this Claude Code session.",
                }
            )
        if clean_cwd:
            folders.append(
                {
                    "path": clean_cwd,
                    "label": "Workspace folder (--add-dir)",
                    "mode": "rw",
                    "kind": "workspace",
                    "source": "runtime",
                    "locked": True,
                    "note": "Granted read/write via --add-dir; Claude Code --add-dir cannot enforce read-only.",
                }
            )
        for extra_dir in _extract_claude_additional_dirs(launch_settings):
            if extra_dir != clean_cwd:
                folders.append(
                    {
                        "path": extra_dir,
                        "label": "Additional directory",
                        "mode": "rw",
                        "kind": "additional_dir",
                        "source": "agent_config",
                        "locked": False,
                        "note": "Configured via launchConfig settings.permissions.additionalDirectories.",
                    }
                )

        override_mode = (
            launch_settings.get("permissionMode")
            if isinstance(launch_settings, dict)
            and isinstance(launch_settings.get("permissionMode"), str)
            and launch_settings["permissionMode"].strip()
            else None
        )
        mode_val = override_mode.strip() if override_mode else "bypassPermissions"
        permissions = {
            "mode": mode_val,
            "modeLabel": "Bypass permissions" if mode_val == "bypassPermissions" else mode_val,
            "sandboxMode": None,
            "approvalPolicy": None,
            "network": "unrestricted",
            "networkNote": "No harness-level network restriction in bypassPermissions mode.",
            "autoApprove": auto_approve,
            "source": "agent_config" if override_mode else "nexus_harness",
            "note": (
                "Overridden via launchConfig.settings.permissionMode."
                if override_mode
                else "Hard-coded at launch by the Nexus Claude harness (--permission-mode bypassPermissions)."
            ),
        }
        bridge_hooks = [
            {"name": h, "source": "nexus", "locked": True}
            for h in _CLAUDE_BRIDGE_HOOKS
        ]

    elif norm_harness == "codex":
        if clean_cwd:
            folders.append(
                {
                    "path": clean_cwd,
                    "label": "Workspace folder",
                    "mode": "rw",
                    "kind": "workspace",
                    "source": "runtime",
                    "locked": True,
                    "note": "Codex launches in this directory under danger-full-access.",
                }
            )
        permissions = {
            "mode": "danger-full-access",
            "modeLabel": "Full access (bypass approvals & sandbox)",
            "sandboxMode": "danger-full-access",
            "approvalPolicy": "never",
            "network": "unrestricted",
            "networkNote": "Open network under danger-full-access sandbox.",
            "autoApprove": auto_approve,
            "source": "nexus_harness",
            "note": "Launched with --dangerously-bypass-approvals-and-sandbox (app-server danger-full-access).",
        }
        bridge_hooks = [
            {"name": h, "source": "nexus", "locked": True}
            for h in _CODEX_BRIDGE_HOOKS
        ]

    elif norm_harness == "agy":
        if clean_cwd:
            folders.append(
                {
                    "path": clean_cwd,
                    "label": "Workspace folder",
                    "mode": "rw",
                    "kind": "workspace",
                    "source": "runtime",
                    "locked": True,
                    "note": "Antigravity sandbox grants workspace read/write and prompts on sandbox bypass.",
                }
            )
        permissions = {
            "mode": "sandboxed",
            "modeLabel": "Sandboxed (prompt on elevation)",
            "sandboxMode": "standard",
            "approvalPolicy": "prompt_on_elevation",
            "network": "sandboxed",
            "networkNote": "Network and out-of-workspace commands require elevation approval.",
            "autoApprove": auto_approve,
            "source": "nexus_harness",
            "note": "Nexus never passes --dangerously-skip-permissions to Antigravity.",
        }

    elif norm_harness == "opencode":
        if clean_cwd:
            folders.append(
                {
                    "path": clean_cwd,
                    "label": "Workspace folder",
                    "mode": "rw",
                    "kind": "workspace",
                    "source": "runtime",
                    "locked": True,
                    "note": "OpenCode runs in the workspace working directory.",
                }
            )
        permissions = {
            "mode": "harness_default",
            "modeLabel": "Harness default (unreported by Nexus)",
            "sandboxMode": None,
            "approvalPolicy": None,
            "network": "unreported",
            "networkNote": "Nexus does not report or override OpenCode network or tool rules yet.",
            "autoApprove": auto_approve,
            "source": "unreported",
            "note": "OpenCode permission settings are not currently exposed by Nexus.",
        }

    else:  # hermes
        if clean_cwd:
            folders.append(
                {
                    "path": clean_cwd,
                    "label": "Workspace folder",
                    "mode": "rw",
                    "kind": "workspace",
                    "source": "runtime",
                    "locked": True,
                    "note": "Hermes runs in an isolated Nexus gateway profile with this working directory.",
                }
            )
        permissions = {
            "mode": "harness_default",
            "modeLabel": "Harness default (unreported by Nexus)",
            "sandboxMode": None,
            "approvalPolicy": None,
            "network": "unreported",
            "networkNote": "Nexus wires nexus-bus via config.yaml; Hermes permission rules are not yet reported.",
            "autoApprove": auto_approve,
            "source": "unreported",
            "note": "Hermes permission settings are not currently exposed by Nexus.",
        }

    return {
        "agentId": agent_id,
        "harness": norm_harness,
        "readOnly": True,
        "enforcedNotice": _ENFORCED_NOTICE,
        "folders": folders,
        "permissions": permissions,
        "bridgeHooks": bridge_hooks,
        "capabilities": {
            "readOnlyFolders": False,
            "customFolders": False,
            "networkRules": False,
            "permissionModeEdit": False,
            "autoApproveToggle": (not is_remote) and (auto_approve is not None),
        },
    }
