"""Read-only page checks for one explicit project home. No writer inference.

This is a CLI diagnostic pass. It has no history, Board or runtime side effects.
The Lens CLI also runs with only the standard library installed.
"""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import errno
import hashlib
import os
from pathlib import Path
import re
import stat
import time

from lens.project_document_rules import Issue, _LIMIT, check_page

_FOLDERS = ("plans", "docs", "reports", "templates")
_NAME = re.compile(r"[a-z0-9][a-z0-9-]*\.md")
_SETTLE = 2.0


@contextmanager
def _directory(name, parent=None):
    if not all(hasattr(os, flag) for flag in ("O_DIRECTORY", "O_NOFOLLOW", "O_NONBLOCK")):
        raise OSError("Safe project folder checks are unavailable on this platform.")
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def _signature(st: os.stat_result) -> tuple[int, ...]:
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def _sample(folder: int, name: str, expected: os.stat_result) -> bytes | None:
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    with os.fdopen(fd, "rb") as stream:
        st = os.fstat(fd)
        if _signature(st) != _signature(expected) or not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            return None
        data = stream.read(_LIMIT + 1)
        if len(data) != st.st_size or _signature(os.fstat(fd)) != _signature(st):
            return None
    return data


def check_saved_page(path: str, content: str, *, sources=None) -> list[Issue]:
    starter = Path(path).stem if path.startswith("templates/") else None
    issues = check_page(content, sources=sources, starter_id=starter)
    if not issues and path.startswith("plans/"):
        from lens.project_decision_rows import unlinked_line
        try:
            line = unlinked_line(content)
        except ValueError:
            return [Issue("table", 1, "Put a Question and Original proposal table after the decisions marker.")]
        if line is not None:
            issues.append(Issue("decision_links", line,
                                "Link the saved review questions through the Board. Leave the rulings unchanged.",
                                "warning"))
    return issues


def _guide(issue: Issue) -> dict[str, str]:
    if issue.rule == "decision_links":
        return {"guide_ref": "docs/nerve-center/README.md#link-review-questions",
                "example": "lens-cmd projects page link-decisions PROJECT SLUG --expected-sha256 HASH --who AGENT"}
    if issue.rule in {"reference", "plugins"}:
        return {"guide_ref": "docs/nerve-center/README.md#write-the-source",
                "example": '---\nplugins: [action-board]\n---\n# References\n\n<Ticket id="T-12" />\n<Decision id="D-7" />'}
    if issue.rule == "table":
        example = "| Field | Value |\n| --- | --- |\n| Agent | reviewer |"
    elif issue.rule == "sections":
        example = "## Goals\n\n## Tasks"
    elif issue.rule in {"component", "props", "version", "markup"}:
        example = '<BottomLine text="Keep the same agent across sessions." />'
    elif issue.rule == "title":
        example = "# Agent identities"
    elif issue.rule == "header":
        example = "---\ntemplate: note\n---"
    else:
        return {"guide_ref": "docs/nerve-center/README.md#check-before-saving"}
    return {"guide_ref": "docs/nerve-center/README.md#write-the-source", "example": example}


@dataclass(frozen=True)
class PageCheck:
    path: str
    sha256: str
    issues: tuple[Issue, ...]

    def diagnostic(self) -> dict:
        """No page body, inferred recipient or authority to deliver a message."""
        return {
            "path": self.path,
            "base_sha256": self.sha256,
            "issues": [
                {"rule": issue.rule, "line": issue.line, "level": issue.level,
                 "correction": issue.message[:512], **_guide(issue)}
                for issue in self.issues[:20]
            ],
            "truncated": len(self.issues) > 20,
        }


@dataclass(frozen=True)
class _Sample:
    signature: tuple[int, ...]
    digest: str
    since: float
    verified: bool


class PageChecks:
    """Reconcile the allowed folders even if a write tool never emitted a path."""

    def __init__(self, home: Path, *, sources: dict[str, Path] | None = None):
        self.home = home.absolute()
        self.sources = sources or {}
        self._samples: dict[str, _Sample] = {}
        self._home_id = None

    def poll(self, *, now: float | None = None) -> list[PageCheck]:
        results = []
        samples = {}
        with _directory(self.home.parent) as parent, _directory(self.home.name, parent) as home:
            identity = _signature(os.fstat(home))[:2]
            if self._home_id is not None and identity != self._home_id:
                raise OSError("The selected project home was replaced. Select it again.")
            self._home_id = identity
            for folder in _FOLDERS:
                try:
                    with _directory(folder, home) as directory, os.scandir(directory) as files:
                        for entry in files:
                            name = entry.name
                            if len(name) > 128 or not _NAME.fullmatch(name) or (folder == "plans" and name == "index.md"):
                                continue
                            path = folder + "/" + name
                            try:
                                st = entry.stat(follow_symlinks=False)
                                if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > _LIMIT:
                                    continue
                                sample, result = self._check(directory, name, path, st, now)
                            except OSError as exc:
                                # A replace may turn an entry into a link or directory after lstat.
                                if exc.errno not in (errno.ENOENT, errno.EISDIR, errno.ELOOP):
                                    raise
                                continue
                            if sample:
                                samples[path] = sample
                            if result:
                                results.append(result)
                except (FileNotFoundError, NotADirectoryError):
                    continue
        self._samples = samples
        return results

    def _check(
        self, fd: int, name: str, path: str, st: os.stat_result, now: float | None,
    ) -> tuple[_Sample | None, PageCheck | None]:
        previous = self._samples.get(path)
        signature = _signature(st)
        instant = time.monotonic() if now is None else now
        same = previous is not None and previous.signature == signature
        if previous and same and (previous.verified or instant - previous.since < _SETTLE):
            return previous, None
        data = _sample(fd, name, st)
        if data is None:
            return None, None
        digest = hashlib.sha256(data).hexdigest()
        if previous and previous.verified and digest == previous.digest:
            return _Sample(signature, digest, instant, True), None
        if not previous or not same or digest != previous.digest:
            return _Sample(signature, digest, instant, False), None
        settled = _Sample(signature, digest, instant, True)
        try:
            content = data.decode("utf-8")
            if "\x00" in content:
                raise ValueError
        except ValueError:
            return settled, PageCheck(path, digest, (Issue("encoding", 1, "Save plain UTF-8 text without NUL."),))
        issues = check_saved_page(path, content, sources=self.sources)
        return settled, PageCheck(path, digest, tuple(issues))
