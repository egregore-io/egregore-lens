"""Where a change begins, and which tickets are its own."""
from __future__ import annotations

import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from lens_activity.attribution_read import AgentAttribution, AttributionIndex, TicketSummary
from lens_activity.git_reader import GitChangesReader


def git(folder: Path, *args: str) -> str:
    env = {"PATH": "/usr/bin:/bin", "HOME": str(folder)}
    for who in ("AUTHOR", "COMMITTER"):
        env |= {f"GIT_{who}_NAME": "Git Author", f"GIT_{who}_EMAIL": "author@example.invalid", f"GIT_{who}_DATE": "@1700000000 +0000"}
    return subprocess.run(["git", *args], cwd=folder, env=env, check=True, capture_output=True, text=True).stdout.strip()


def commit(folder: Path, name: str) -> str:
    (folder / f"{name}.txt").write_text(name, encoding="utf-8")
    git(folder, "add", ".")
    git(folder, "commit", "-q", "-m", name)
    return git(folder, "rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path: Path) -> dict[str, str]:
    """``main`` was left behind; what runs has two joined branches more, and a repair starts from there."""
    root = tmp_path / "repo"
    root.mkdir()
    git(root, "init", "-q", "-b", "main")
    commit(root, "start")
    git(root, "checkout", "-q", "-b", "running")
    oids = {}
    for name in ("wall", "gate"):
        git(root, "checkout", "-q", "-b", f"feat/{name}", "running")
        oids[name] = commit(root, name)
        git(root, "checkout", "-q", "running")
        git(root, "merge", "-q", "--no-ff", "-m", f"Join {name}", f"feat/{name}")
    oids["running"] = git(root, "rev-parse", "HEAD")
    git(root, "checkout", "-q", "-b", "fix/t12-lamp")
    oids["lamp"] = commit(root, "lamp")
    git(root, "checkout", "-q", "main")
    return {"root": str(root), **oids}


def detail(repo: dict[str, str], branch: str, *near: str) -> dict:
    return GitChangesReader(lambda: near).read_change_detail("r", "repo", repo["root"], branch=branch)


def test_a_branch_begins_at_what_runs_not_at_a_line_left_behind(repo: dict[str, str]) -> None:
    far = detail(repo, "fix/t12-lamp")
    assert (far["commitsCount"], len(far["children"])) == (5, 2)
    assert far["ownCommitOids"] == [repo["lamp"]]

    near = detail(repo, "fix/t12-lamp", repo["running"])
    assert near["baseOid"] == repo["running"]
    assert (near["commitOids"], near["children"], near["filesCount"]) == ([repo["lamp"]], [], 1)

    # A commit this repository does not have changes nothing.
    assert detail(repo, "fix/t12-lamp", "f" * 40)["commitsCount"] == 5


def test_a_branch_that_runs_already_shows_what_it_brought(repo: dict[str, str]) -> None:
    gate = detail(repo, "feat/gate", repo["running"])
    assert (gate["commitOids"], gate["filesCount"]) == ([repo["gate"]], 1)


def test_the_checkout_counts_as_a_place_to_begin(repo: dict[str, str]) -> None:
    git(Path(repo["root"]), "checkout", "-q", "running")
    assert detail(repo, "fix/t12-lamp")["commitOids"] == [repo["lamp"]]


def test_only_its_own_commits_name_the_tickets_of_a_change() -> None:
    own, joined, core = (TicketSummary(item_id=f"i{n}", ref=f"T-{n}", title="", status="todo") for n in (11, 13, 12))
    ann, ben = (AgentAttribution(id=name, name=name) for name in ("ann", "ben"))
    index = AttributionIndex(
        by_sha={"a" * 40: ([own], [ann]), "b" * 40: ([joined], [ben])},
        by_sha_prefix={"a" * 7: ["a" * 40], "b" * 7: ["b" * 40]},
        by_branch={}, tickets_by_ref={"T-12": core},
    )
    found = index.resolve(oid="c" * 40, commit_oids=["a" * 40, "b" * 40], own_oids=["a" * 40], branch="fix/t12-lamp")
    assert [ticket["ref"] for ticket in found["tickets"]] == ["T-12", "T-11"]
    assert found["makers"] == ["ann"]
    joined_only = index.resolve(oid="c" * 40, commit_oids=["a" * 40, "b" * 40], own_oids=[], branch="release")
    assert (joined_only["tickets"], joined_only["makers"]) == ([], ["ann", "ben"])
    everything = index.resolve(oid="c" * 40, commit_oids=["a" * 40, "b" * 40])
    assert [ticket["ref"] for ticket in everything["tickets"]] == ["T-11", "T-13"]
