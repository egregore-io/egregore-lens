"""Coding Mode Changes panel: diffs are scoped to the session's start ref."""

import importlib
import subprocess
import tempfile
import unittest
from pathlib import Path


def _git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        capture_output=True,
    )


class ProjectGitSessionScopeTests(unittest.TestCase):
    def test_changes_diff_against_the_session_start_ref(self):
        sessions = importlib.import_module("lens.bridge_parts.sessions")
        schemas = importlib.import_module("lens.schemas")
        # The shard normally runs inside bridge globals; seed what it needs.
        sessions.ProjectGitChange = schemas.ProjectGitChange
        sessions.ProjectGitChangesResult = schemas.ProjectGitChangesResult
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            _git(repo, "init", "-q")
            _git(repo, "config", "user.email", "t@example.com")
            _git(repo, "config", "user.name", "T")
            _git(repo, "config", "commit.gpgsign", "false")
            (repo / "a.txt").write_text("one\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-q", "-m", "base")

            old_root = getattr(sessions, "SESSIONS_ROOT", None)
            sessions.SESSIONS_ROOT = Path(tmp) / "sessions"
            try:
                (sessions.SESSIONS_ROOT / "s1").mkdir(parents=True)

                # First inspection records the start ref at the base commit.
                first = sessions._project_git_changes_payload(
                    str(repo), session_id="s1"
                )
                self.assertEqual(first.changes, [])
                start_ref = first.base_ref
                self.assertNotEqual(start_ref, "HEAD")

                # Session work: one commit plus one untracked file.
                (repo / "a.txt").write_text("one\ntwo\n", encoding="utf-8")
                _git(repo, "add", ".")
                _git(repo, "commit", "-q", "-m", "session work")
                (repo / "b.txt").write_text("new\n", encoding="utf-8")

                result = sessions._project_git_changes_payload(
                    str(repo), session_id="s1"
                )
                self.assertEqual(result.base_ref, start_ref)
                statuses = {change.path: change.status for change in result.changes}
                # Committed-in-session work still shows against the start ref.
                self.assertEqual(statuses.get("a.txt"), "M")
                self.assertEqual(statuses.get("b.txt"), "?")

                # The per-file diff also runs against the start ref.
                detail = sessions._project_git_changes_payload(
                    str(repo), "a.txt", session_id="s1"
                )
                self.assertIn("+two", detail.diff or "")

                # Without a session, the panel falls back to plain HEAD —
                # the committed change disappears, the untracked one stays.
                head_result = sessions._project_git_changes_payload(str(repo))
                self.assertEqual(head_result.base_ref, "HEAD")
                head_paths = {change.path for change in head_result.changes}
                self.assertNotIn("a.txt", head_paths)
                self.assertIn("b.txt", head_paths)
            finally:
                if old_root is None:
                    del sessions.SESSIONS_ROOT
                else:
                    sessions.SESSIONS_ROOT = old_root

    def test_existing_dirty_work_is_not_counted_as_session_work_until_changed(self):
        sessions = importlib.import_module("lens.bridge_parts.sessions")
        schemas = importlib.import_module("lens.schemas")
        sessions.ProjectGitChange = schemas.ProjectGitChange
        sessions.ProjectGitChangesResult = schemas.ProjectGitChangesResult
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp) / "repo"
            repo.mkdir()
            _git(repo, "init", "-q")
            _git(repo, "config", "user.email", "t@example.com")
            _git(repo, "config", "user.name", "T")
            _git(repo, "config", "commit.gpgsign", "false")
            (repo / "a.txt").write_text("one\n", encoding="utf-8")
            (repo / "dirty.txt").write_text("before\n", encoding="utf-8")
            _git(repo, "add", ".")
            _git(repo, "commit", "-q", "-m", "base")

            # Existing dirty state before Coding Mode starts.
            (repo / "dirty.txt").write_text("before\noutside\n", encoding="utf-8")
            (repo / "scratch.txt").write_text("outside\n", encoding="utf-8")

            old_root = getattr(sessions, "SESSIONS_ROOT", None)
            sessions.SESSIONS_ROOT = Path(tmp) / "sessions"
            try:
                (sessions.SESSIONS_ROOT / "s2").mkdir(parents=True)

                first = sessions._project_git_changes_payload(
                    str(repo), session_id="s2"
                )
                self.assertEqual(first.changes, [])

                # Changing those same files after the baseline should now show
                # only the session delta, not the whole diff from HEAD.
                (repo / "dirty.txt").write_text(
                    "before\noutside\ninside\n", encoding="utf-8"
                )
                (repo / "scratch.txt").write_text(
                    "outside\ninside\n", encoding="utf-8"
                )
                result = sessions._project_git_changes_payload(
                    str(repo), session_id="s2"
                )
                changes = {change.path: change for change in result.changes}
                self.assertEqual(set(changes), {"dirty.txt", "scratch.txt"})
                self.assertEqual(changes["dirty.txt"].additions, 1)
                self.assertEqual(changes["scratch.txt"].additions, 1)

                detail = sessions._project_git_changes_payload(
                    str(repo), "dirty.txt", session_id="s2"
                )
                self.assertIn("+inside", detail.diff or "")
                self.assertNotIn("+outside", detail.diff or "")
            finally:
                if old_root is None:
                    del sessions.SESSIONS_ROOT
                else:
                    sessions.SESSIONS_ROOT = old_root


if __name__ == "__main__":
    unittest.main()
