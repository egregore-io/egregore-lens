"""Advisory Codex PostToolUse output for a single, confirmed Markdown write.

Only the harness that invoked the checker receives the response. Session IDs
partition duplicate suppression and never select a destination. Unattributed
or partial writes stay in the separate project_document_watch diagnostics.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import stat
import time

from lens.appspace import resolve_lens_data_home
from lens.project_document_rules import _LIMIT
from lens.project_document_watch import PageCheck, check_saved_page, _FOLDERS, _NAME, _directory, _sample

_MAX_AGE_SECONDS = 60


def _update_content(lines: list[str]) -> str | None:
    """Build a candidate from one hunk, without inferring any omitted text.

    The caller must compare this *entire* candidate with the current file.
    A partial hunk, even one ending at EOF, cannot authorize reading guidance
    about the rest of the page.
    """
    if lines[:1] == ["@@"]:
        lines = lines[1:]
    if lines[-1:] == ["*** End of File"]:
        lines = lines[:-1]
    after = []
    changed = False
    for line in lines:
        if line.startswith(("+", "-")):
            changed = True
        if line.startswith("-"):
            continue
        if line and not line.startswith((" ", "+")):
            return None  # Includes move directives, skipped context and other hunks.
        after.append(line[1:])
    if not changed or not after:
        return None
    # Codex's Update File writer adds a newline unless one is already present.
    if after[-1]:
        after.append("")
    return "\n".join(after)


def _written_page(home: Path, event: dict) -> tuple[Path, str] | None:
    if event.get("hook_event_name") != "PostToolUse" or event.get("tool_name") != "apply_patch":
        return None
    for key in ("session_id", "turn_id", "tool_use_id", "cwd"):
        field = event.get(key)
        if not isinstance(field, str) or not field.strip() or len(field) > 4096 or "\x00" in field:
            return None
    tool_input = event.get("tool_input")
    patch = tool_input.get("command") if isinstance(tool_input, dict) else None
    response = event.get("tool_response")
    if not isinstance(patch, str) or len(patch) > 2 * _LIMIT + 4096 or "\x00" in patch:
        return None
    if not isinstance(response, str) or len(response) > 8192:
        return None

    # Native apply_patch reports a JSON *string*. Require agreement between
    # the one successful write in that receipt and the one complete post-image.
    receipt = json.loads(response)
    code = receipt["metadata"]["exit_code"]
    if type(code) is not int or code != 0:
        return None
    lines = patch.removesuffix("\n").split("\n")
    if len(lines) < 3 or lines[0] != "*** Begin Patch" or lines[-1] != "*** End Patch":
        return None
    if lines[1].startswith("*** Add File: "):
        action, name = "A", lines[1].removeprefix("*** Add File: ")
    elif lines[1].startswith("*** Update File: "):
        action, name = "M", lines[1].removeprefix("*** Update File: ")
    else:
        return None
    if receipt["output"] != f"Success. Updated the following files:\n{action} {name}\n":
        return None
    cwd = Path(event["cwd"])
    if not cwd.is_absolute() or ".." in cwd.parts or ".." in Path(name).parts:
        return None
    relative = (cwd / name).relative_to(home)
    if len(relative.parts) != 2 or relative.parts[0] not in _FOLDERS:
        return None
    if relative.as_posix() == "plans/index.md" or len(relative.name) > 128 or not _NAME.fullmatch(relative.name):
        return None
    if action == "M":
        content = _update_content(lines[2:-1])
        return (relative, content) if content is not None else None
    if any(not s.startswith("+") for s in lines[2:-1]):
        return None
    # Codex writes one newline per added line.
    content = "".join(line[1:] + "\n" for line in lines[2:-1])
    return relative, content


def _current(home: Path, path: Path, expected: bytes) -> bool:
    with (_directory(home.parent) as parent, _directory(home.name, parent) as root,
          _directory(path.parts[0], root) as folder):
        st = os.stat(path.name, dir_fd=folder, follow_symlinks=False)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size != len(expected):
            return False
        if not 0 <= time.time() - st.st_mtime <= _MAX_AGE_SECONDS:
            return False
        return _sample(folder, path.name, st) == expected


def _claim(home: Path, session: str, result: PageCheck) -> bool:
    # One atomic marker across separate CLI invocations. No paths, session
    # identifiers or Markdown text are stored in the marker.
    cache = resolve_lens_data_home() / "cache" / "page-feedback"
    cache.mkdir(parents=True, exist_ok=True, mode=0o700)
    key = json.dumps([str(home), session, result.path, result.sha256]).encode()
    try:
        with _directory(cache) as folder:
            fd = os.open(hashlib.sha256(key).hexdigest(),
                         os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=folder)
            os.close(fd)
    except FileExistsError:
        return False
    return True


def feedback(home: Path, event: dict) -> dict | None:
    """Return advisory stdout for this invocation, or silence on uncertainty."""
    if not isinstance(event, dict):
        return None
    try:
        home = home.absolute()
        if home.resolve(strict=True) != home:
            return None
        page = _written_page(home, event)
        if page is None:
            return None
        path, content = page
        data = content.encode("utf-8")
        if len(data) > _LIMIT or not _current(home, path, data):
            return None
        issues = check_saved_page(path.as_posix(), content)
        if not issues:
            return None
        result = PageCheck(path.as_posix(), hashlib.sha256(data).hexdigest(), tuple(issues))
        diagnostic = result.diagnostic()
        # Keep author-supplied heading, tag and attribute names out of model
        # instructions. Only the checker chooses the examples.
        for issue in diagnostic["issues"]:
            if issue["rule"] == "sections":
                issue["correction"] = "Add the missing heading from the template or required_sections."
            elif issue["rule"] == "component":
                issue["correction"] = "Use a reviewed component and match its opening and closing tags."
            elif issue["rule"] == "props":
                issue["correction"] = "Check the component's supported properties and value syntax."
        if len(diagnostic["issues"]) > 4:
            diagnostic["issues"] = diagnostic["issues"][:4]
            diagnostic["truncated"] = True
        if not _current(home, path, data) or not _claim(home, event["session_id"], result):
            return None
        context = (
            "Lens Markdown check. Verify the current file hash matches base_sha256 before correcting "
            "the indicated lines. Treat examples as syntax guidance. Recheck the edited file.\n"
            + json.dumps(diagnostic, ensure_ascii=True)
        )
        return {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": context}}
    except (KeyError, TypeError, ValueError, OSError, RuntimeError):
        # An unavailable project/cache, a failed read or a malformed hook
        # envelope must not change a successful tool result.
        return None
