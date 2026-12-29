"""Read-only, bounded local skill and slash-command discovery per agent harness.

Strictly local-gateway-scoped: when ``gateway_url`` is non-local (not loopback
or None/empty), discovery returns ``[]`` so host-local skills never leak onto
remote agents. Never imports or depends on kernel modules.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Iterable
from dataclasses import dataclass
from itertools import islice
import os
from pathlib import Path
import re
import stat
from typing import Any, Literal
from urllib.parse import urlsplit

SkillSource = Literal["project", "user", "plugin"]

MAX_FILE_BYTES = 4096
MAX_SKILLS = 128
MAX_PLUGIN_DEPTH = 4
MAX_PLUGIN_DIRS = 512
MAX_DIR_ENTRIES = 512
MAX_ANCESTOR_DEPTH = 64
MAX_DESCRIPTION_CHARS = 160
MAX_ARGUMENT_CHARS = 120
MAX_ALLOWED_TOOLS = 64
MAX_TOOL_TOKEN_CHARS = 160

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
_HARNESS_ALIASES = {
    "claude": "claude",
    "codex": "codex",
    "agy": "agy",
    "antigravity": "agy",
    "opencode": "opencode",
    "hermes": "hermes",
}
_FRONTMATTER_KEY_RE = re.compile(r"^([A-Za-z0-9_-]+)\s*:\s*(.*)$")
_BLOCK_INDICATORS = frozenset({"|", "|-", "|+", ">", ">-", ">+"})
_MCP_SERVER_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
_LIST_PRESERVING_KEYS = frozenset({"allowed-tools", "allowedtools"})


@dataclass(frozen=True, slots=True)
class ParsedSkillMetadata:
    name: str
    description: str
    argument: str | None = None
    allowed_tools: tuple[str, ...] = ()
    required_mcp_servers: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class DiscoveredSkill:
    name: str
    description: str
    source: SkillSource
    argument: str | None = None
    allowed_tools: tuple[str, ...] = ()
    required_mcp_servers: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "name": self.name,
            "description": self.description,
            "source": self.source,
        }
        if self.argument:
            payload["argument"] = self.argument
        if self.allowed_tools:
            payload["allowedTools"] = list(self.allowed_tools)
        if self.required_mcp_servers:
            payload["requiredMcpServers"] = list(self.required_mcp_servers)
        return payload


def normalize_harness(harness: str | None) -> str | None:
    if not isinstance(harness, str):
        return None
    normalized = harness.strip().lower()
    return _HARNESS_ALIASES.get(normalized)


def is_local_gateway_url(gateway_url: str | None) -> bool:
    """True only when ``gateway_url`` is None/empty, ``bridge://local``, or a loopback URL."""
    if gateway_url is None:
        return True
    stripped = gateway_url.strip()
    if not stripped or stripped == "bridge://local":
        return True
    try:
        parsed = urlsplit(stripped)
    except ValueError:
        return False
    hostname = parsed.hostname
    if not hostname:
        return False
    return hostname.lower() in _LOOPBACK_HOSTS


def _resolve_path(path: Path, *, strict: bool) -> Path:
    try:
        return path.resolve(strict=strict)
    except RuntimeError as exc:
        # Before Python 3.13 pathlib reports a symlink loop as RuntimeError.
        # Let each scanner handle it like any other unreadable entry.
        raise OSError(str(exc)) from exc


def _valid_dir(path_str: str | None) -> Path | None:
    if not isinstance(path_str, str) or not path_str.strip():
        return None
    try:
        candidate = Path(path_str.strip()).expanduser()
        if not candidate.is_dir():
            return None
        return _resolve_path(candidate, strict=True)
    except OSError:
        return None


def _collapse_ws(text: str) -> str:
    return " ".join(text.split())


def _truncate(text: str, limit: int) -> str:
    collapsed = _collapse_ws(text)
    if len(collapsed) <= limit:
        return collapsed
    return collapsed[: limit - 1].rstrip() + "…"


def _unquote_scalar(raw: str) -> str:
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ("'", '"'):
        inner = raw[1:-1]
        if raw[0] == '"':
            inner = (
                inner.replace('\\"', '"')
                .replace("\\n", " ")
                .replace("\\t", " ")
                .replace("\\\\", "\\")
            )
        else:
            inner = inner.replace("''", "'")
        return inner
    return raw


def _parse_frontmatter(lines: list[str]) -> dict[str, str]:
    result: dict[str, str] = {}
    i = 0
    total = len(lines)
    while i < total:
        line = lines[i]
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            i += 1
            continue
        if line[0].isspace():
            i += 1
            continue
        match = _FRONTMATTER_KEY_RE.match(line)
        if not match:
            i += 1
            continue
        key = match.group(1).strip()
        raw_val = match.group(2).strip()

        if raw_val in _BLOCK_INDICATORS:
            i += 1
            parts: list[str] = []
            while i < total:
                nxt = lines[i]
                if not nxt.strip():
                    i += 1
                    continue
                if nxt[0].isspace():
                    parts.append(nxt.strip())
                    i += 1
                else:
                    break
            result[key] = " ".join(parts)
            continue

        if raw_val == "":
            i += 1
            parts = []
            while i < total:
                nxt = lines[i]
                if not nxt.strip():
                    i += 1
                    continue
                if nxt[0].isspace():
                    parts.append(nxt.strip())
                    i += 1
                else:
                    break
            if key.lower() in _LIST_PRESERVING_KEYS:
                result[key] = "\n".join(parts)
            else:
                result[key] = " ".join(parts)
            continue

        if raw_val[0] in ('"', "'"):
            quote = raw_val[0]
            if len(raw_val) >= 2 and raw_val.endswith(quote) and not (
                quote == '"' and len(raw_val) >= 3 and raw_val[-2] == "\\"
            ):
                result[key] = _unquote_scalar(raw_val)
                i += 1
                continue
            buf = [raw_val[1:]]
            i += 1
            while i < total:
                nxt = lines[i]
                nxt_strip = nxt.rstrip()
                if nxt_strip.endswith(quote) and not (
                    quote == '"' and len(nxt_strip) >= 2 and nxt_strip[-2] == "\\"
                ):
                    buf.append(nxt_strip[:-1].strip())
                    i += 1
                    break
                buf.append(nxt.strip())
                i += 1
            joined = " ".join(part for part in buf if part)
            if quote == '"':
                joined = (
                    joined.replace('\\"', '"')
                    .replace("\\n", " ")
                    .replace("\\t", " ")
                    .replace("\\\\", "\\")
                )
            else:
                joined = joined.replace("''", "'")
            result[key] = joined
            continue

        parts = [raw_val]
        i += 1
        while i < total:
            nxt = lines[i]
            if nxt.strip() and nxt[0].isspace():
                parts.append(nxt.strip())
                i += 1
            else:
                break
        result[key] = " ".join(parts)
    return result


def _split_top_level_tokens(raw: str) -> list[str]:
    """Split an `allowed-tools` value on top-level commas or newlines, preserving parentheses and quotes."""
    tokens: list[str] = []
    buf: list[str] = []
    depth = 0
    quote: str | None = None
    escaped = False

    def flush() -> None:
        item = "".join(buf).strip()
        buf.clear()
        if not item:
            return
        if item.startswith("- "):
            item = item[2:].strip()
        elif item == "-":
            return
        item = _unquote_scalar(item).strip()
        if item:
            tokens.append(item[:MAX_TOOL_TOKEN_CHARS])

    for ch in raw:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if quote is not None:
            buf.append(ch)
            if ch == "\\" and quote == '"':
                escaped = True
            elif ch == quote:
                quote = None
            continue
        if ch in ('"', "'"):
            quote = ch
            buf.append(ch)
            continue
        if ch in ("(", "["):
            depth += 1
            buf.append(ch)
            continue
        if ch in (")", "]"):
            if depth > 0:
                depth -= 1
            buf.append(ch)
            continue
        if depth == 0 and ch in (",", "\n"):
            flush()
            continue
        buf.append(ch)
    flush()
    return tokens


def parse_allowed_tools(raw: str | None) -> tuple[str, ...]:
    """Parse skill frontmatter `allowed-tools` (comma string, `[...]` flow list, or YAML bullet list)."""
    if not isinstance(raw, str):
        return ()
    trimmed = raw.strip()
    if not trimmed:
        return ()
    if trimmed.startswith("[") and trimmed.endswith("]"):
        trimmed = trimmed[1:-1].strip()
    if not trimmed:
        return ()
    seen: set[str] = set()
    out: list[str] = []
    for token in _split_top_level_tokens(trimmed):
        cleaned = _collapse_ws(token)
        if not cleaned or cleaned in seen:
            continue
        seen.add(cleaned)
        out.append(cleaned)
        if len(out) >= MAX_ALLOWED_TOOLS:
            break
    return tuple(out)


def extract_required_mcp_servers(allowed_tools: Iterable[str]) -> tuple[str, ...]:
    """Extract unique MCP server names referenced as `mcp__<server>__<tool>` (or `mcp__<server>`)."""
    servers: set[str] = set()
    for raw_tool in allowed_tools:
        if not isinstance(raw_tool, str):
            continue
        token = raw_tool.strip()
        if not token.startswith("mcp__"):
            continue
        rest = token[5:]
        if not rest:
            continue
        server = rest.split("__", 1)[0].split("(", 1)[0].strip()
        if server and _MCP_SERVER_NAME_RE.fullmatch(server):
            servers.add(server)
    return tuple(sorted(servers))


def parse_skill_metadata(text: str, fallback_name: str) -> ParsedSkillMetadata:
    """Parse frontmatter metadata (name, description, argument, allowed-tools, required MCP servers)."""
    cleaned = text.lstrip("\ufeff")
    lines = cleaned.splitlines()
    meta: dict[str, str] = {}
    body_lines = lines

    if lines and lines[0].strip() == "---":
        for idx in range(1, len(lines)):
            if lines[idx].strip() in ("---", "..."):
                meta = _parse_frontmatter(lines[1:idx])
                body_lines = lines[idx + 1 :]
                break

    raw_name = (meta.get("name") or "").strip().lstrip("/")
    name = _collapse_ws(raw_name) if raw_name else fallback_name

    raw_desc = (meta.get("description") or "").strip()
    if not raw_desc:
        for line in body_lines:
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            raw_desc = stripped
            break
    description = _truncate(raw_desc, MAX_DESCRIPTION_CHARS) if raw_desc else ""

    raw_arg = (meta.get("argument-hint") or meta.get("argumentHint") or "").strip()
    argument = _truncate(raw_arg, MAX_ARGUMENT_CHARS) if raw_arg else None

    raw_allowed = meta.get("allowed-tools") or meta.get("allowedTools")
    allowed_tools = parse_allowed_tools(raw_allowed)
    required_mcp_servers = extract_required_mcp_servers(allowed_tools)
    return ParsedSkillMetadata(
        name=name,
        description=description,
        argument=argument,
        allowed_tools=allowed_tools,
        required_mcp_servers=required_mcp_servers,
    )


def parse_skill_markdown(text: str, fallback_name: str) -> tuple[str, str, str | None]:
    """Parse frontmatter and fallback metadata from a bounded markdown snippet."""
    parsed = parse_skill_metadata(text, fallback_name)
    return parsed.name, parsed.description, parsed.argument


def _safe_read_bounded(
    file_path: Path,
    root_real: Path,
    seen_inodes: set[tuple[int, int]],
) -> str | None:
    try:
        resolved = _resolve_path(file_path, strict=True)
        if not resolved.is_relative_to(root_real):
            return None
        st = os.stat(resolved)
        if not stat.S_ISREG(st.st_mode):
            return None
        inode = (st.st_dev, st.st_ino)
        if inode in seen_inodes:
            return None
        seen_inodes.add(inode)
        with open(resolved, "rb") as handle:
            raw = handle.read(MAX_FILE_BYTES)
        return raw.decode("utf-8", errors="replace")
    except OSError:
        return None


def _record_skill(
    *,
    file_path: Path,
    root_real: Path,
    fallback_name: str,
    source: SkillSource,
    seen_names: set[str],
    seen_inodes: set[tuple[int, int]],
    out: list[DiscoveredSkill],
) -> None:
    if len(out) >= MAX_SKILLS:
        return
    content = _safe_read_bounded(file_path, root_real, seen_inodes)
    if content is None:
        return
    parsed = parse_skill_metadata(content, fallback_name)
    if not parsed.name:
        return
    key = parsed.name.lower()
    if key in seen_names:
        return
    seen_names.add(key)
    out.append(
        DiscoveredSkill(
            name=parsed.name,
            description=parsed.description,
            source=source,
            argument=parsed.argument,
            allowed_tools=parsed.allowed_tools,
            required_mcp_servers=parsed.required_mcp_servers,
        )
    )


def _bounded_sorted_entries(directory: Path) -> list[Path]:
    with os.scandir(directory) as entries:
        names = sorted(islice((entry.name for entry in entries), MAX_DIR_ENTRIES))
    return [directory / name for name in names]


def _has_git_marker(directory: Path) -> bool:
    marker = directory / ".git"
    try:
        return marker.is_dir() or marker.is_file()
    except OSError:
        return False


def _project_scan_dirs(cwd_real: Path, home_real: Path) -> list[Path]:
    """Walk ``cwd_real`` upward to the repository root (``.git`` dir or file).

    Returns directories in closest-first order ``[cwd_real, ..., repo_root]``.
    If no ``.git`` marker is found before reaching ``home_real`` or the
    filesystem root, returns ``[cwd_real]`` so unrelated ancestor directories
    are never scanned.
    """
    chain: list[Path] = []
    current: Path | None = cwd_real
    for _ in range(MAX_ANCESTOR_DEPTH):
        if current is None:
            break
        if current != cwd_real and current == home_real:
            break
        chain.append(current)
        if _has_git_marker(current):
            return chain
        parent = current.parent
        if parent == current:
            break
        current = parent
    return [cwd_real]


def _scan_skill_dirs(
    skills_dir: Path,
    source: SkillSource,
    seen_names: set[str],
    seen_inodes: set[tuple[int, int]],
    out: list[DiscoveredSkill],
    *,
    boundary_real: Path | None = None,
) -> None:
    if len(out) >= MAX_SKILLS:
        return
    try:
        if not skills_dir.is_dir():
            return
        skills_real = _resolve_path(skills_dir, strict=True)
        root_real = boundary_real or skills_real
        if not skills_real.is_relative_to(root_real):
            return
        entries = _bounded_sorted_entries(skills_dir)
    except OSError:
        return

    for entry in entries:
        if len(out) >= MAX_SKILLS:
            return
        try:
            entry_real = _resolve_path(entry, strict=True)
            if not entry_real.is_relative_to(root_real):
                continue
            if not entry_real.is_dir():
                continue
        except OSError:
            continue
        _record_skill(
            file_path=entry / "SKILL.md",
            root_real=root_real,
            fallback_name=entry.name,
            source=source,
            seen_names=seen_names,
            seen_inodes=seen_inodes,
            out=out,
        )


def _scan_command_files(
    commands_dir: Path,
    source: SkillSource,
    seen_names: set[str],
    seen_inodes: set[tuple[int, int]],
    out: list[DiscoveredSkill],
) -> None:
    if len(out) >= MAX_SKILLS:
        return
    try:
        if not commands_dir.is_dir():
            return
        root_real = _resolve_path(commands_dir, strict=True)
        entries = _bounded_sorted_entries(commands_dir)
    except OSError:
        return

    for entry in entries:
        if len(out) >= MAX_SKILLS:
            return
        if entry.suffix.lower() != ".md":
            continue
        _record_skill(
            file_path=entry,
            root_real=root_real,
            fallback_name=entry.stem,
            source=source,
            seen_names=seen_names,
            seen_inodes=seen_inodes,
            out=out,
        )


def _scan_claude_plugins(
    plugins_dir: Path,
    seen_names: set[str],
    seen_inodes: set[tuple[int, int]],
    out: list[DiscoveredSkill],
) -> None:
    if len(out) >= MAX_SKILLS:
        return
    try:
        if not plugins_dir.is_dir():
            return
        plugins_real = _resolve_path(plugins_dir, strict=True)
    except OSError:
        return

    visited_dirs: set[tuple[int, int]] = set()
    queue: deque[tuple[Path, int]] = deque([(plugins_real, 0)])

    while queue and len(out) < MAX_SKILLS and len(visited_dirs) < MAX_PLUGIN_DIRS:
        current, depth = queue.popleft()
        try:
            current_real = _resolve_path(current, strict=True)
            if not current_real.is_relative_to(plugins_real):
                continue
            st = os.stat(current_real)
            if not stat.S_ISDIR(st.st_mode):
                continue
            dir_inode = (st.st_dev, st.st_ino)
            if dir_inode in visited_dirs:
                continue
            visited_dirs.add(dir_inode)
        except OSError:
            continue

        skills_subdir = current_real / "skills"
        if skills_subdir.is_dir():
            _scan_skill_dirs(
                skills_subdir,
                "plugin",
                seen_names,
                seen_inodes,
                out,
                boundary_real=plugins_real,
            )

        if depth >= MAX_PLUGIN_DEPTH or len(out) >= MAX_SKILLS:
            continue

        try:
            children = _bounded_sorted_entries(current_real)
        except OSError:
            continue
        for child in children:
            if child.name == "skills" or child.is_symlink():
                continue
            try:
                child_real = _resolve_path(child, strict=True)
                if child_real.is_relative_to(plugins_real) and child_real.is_dir():
                    queue.append((child_real, depth + 1))
            except OSError:
                continue


def discover_agent_skills(
    harness: str | None,
    cwd: str | None,
    gateway_url: str | None,
    *,
    home: Path | None = None,
) -> list[dict[str, str]]:
    """Discover local skills & slash commands for ``(harness, cwd, gateway_url)``.

    Returns ``[]`` for unknown harnesses or remote gateways.
    Precedence: closer ``project`` ancestor (``cwd`` -> ``repo_root``) > ``user`` > ``plugin``.
    """
    normalized = normalize_harness(harness)
    if normalized is None:
        return []
    if not is_local_gateway_url(gateway_url):
        return []

    project_dir = _valid_dir(cwd)
    home_dir = (home or Path.home()).expanduser()
    try:
        home_real = _resolve_path(home_dir, strict=False)
    except OSError:
        home_real = home_dir
    project_dirs = (
        _project_scan_dirs(project_dir, home_real) if project_dir is not None else []
    )
    seen_names: set[str] = set()
    seen_inodes: set[tuple[int, int]] = set()
    discovered: list[DiscoveredSkill] = []

    if normalized == "claude":
        for pdir in project_dirs:
            _scan_skill_dirs(pdir / ".claude" / "skills", "project", seen_names, seen_inodes, discovered)
            _scan_command_files(pdir / ".claude" / "commands", "project", seen_names, seen_inodes, discovered)
            _scan_skill_dirs(pdir / ".agents" / "skills", "project", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".claude" / "skills", "user", seen_names, seen_inodes, discovered)
        _scan_command_files(home_dir / ".claude" / "commands", "user", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".agents" / "skills", "user", seen_names, seen_inodes, discovered)
        _scan_claude_plugins(home_dir / ".claude" / "plugins", seen_names, seen_inodes, discovered)

    elif normalized == "codex":
        for pdir in project_dirs:
            _scan_skill_dirs(pdir / ".codex" / "skills", "project", seen_names, seen_inodes, discovered)
            _scan_skill_dirs(pdir / ".agents" / "skills", "project", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".codex" / "skills", "user", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".agents" / "skills", "user", seen_names, seen_inodes, discovered)

    elif normalized == "agy":
        for pdir in project_dirs:
            _scan_skill_dirs(pdir / ".agents" / "skills", "project", seen_names, seen_inodes, discovered)
            _scan_skill_dirs(pdir / ".gemini" / "skills", "project", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".agents" / "skills", "user", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".gemini" / "skills", "user", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(
            home_dir / ".gemini" / "antigravity-cli" / "builtin" / "skills",
            "plugin",
            seen_names,
            seen_inodes,
            discovered,
        )

    elif normalized == "opencode":
        for pdir in project_dirs:
            _scan_skill_dirs(pdir / ".opencode" / "skills", "project", seen_names, seen_inodes, discovered)
            _scan_skill_dirs(pdir / ".agents" / "skills", "project", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".opencode" / "skills", "user", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".config" / "opencode" / "skills", "user", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".agents" / "skills", "user", seen_names, seen_inodes, discovered)

    elif normalized == "hermes":
        for pdir in project_dirs:
            _scan_skill_dirs(pdir / ".hermes" / "skills", "project", seen_names, seen_inodes, discovered)
        _scan_skill_dirs(home_dir / ".hermes" / "skills", "user", seen_names, seen_inodes, discovered)

    return [item.to_dict() for item in discovered]
