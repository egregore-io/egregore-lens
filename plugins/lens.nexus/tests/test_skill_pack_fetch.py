from __future__ import annotations

import gzip
import io
import json
import os
from pathlib import Path
import sys
import tarfile

import pytest

_PLUGIN_ROOT = str(Path(__file__).resolve().parents[1])
if _PLUGIN_ROOT not in sys.path:
    sys.path.insert(0, _PLUGIN_ROOT)

from lens_nexus_plugin import skill_pack_fetch as fetching
from lens_nexus_plugin.skill_pack_fetch import FetchProblem, Source, fetch, source_of
from lens_nexus_plugin.skill_packs import fetch_and_look, find_packs, list_folder, read_file

COMMIT = "a" * 40
SHOP = Source("some", "shop", COMMIT, "packs/shop")
PAGE = b"---\nname: till\ndescription: Count.\n---\nText.\n"


def _archive(files: dict[str, bytes], links: dict[str, str] | None = None) -> bytes:
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w") as archive:
        for name, words in files.items():
            member = tarfile.TarInfo(name)
            member.size, member.mode = len(words), 0o755
            archive.addfile(member, io.BytesIO(words))
        for name, to in (links or {}).items():
            member = tarfile.TarInfo(name)
            member.type, member.linkname = tarfile.SYMTYPE, to
            archive.addfile(member)
    return gzip.compress(raw.getvalue())


class GitHub:
    """Stands in for the real one: what it sends for an address, and what it was asked."""

    def __init__(self) -> None:
        self.asked: list[tuple[str, str, dict[str, str]]] = []
        self.answers: dict[str, tuple[int, dict[str, str], bytes]] = {}
        self.down: Exception | None = None

    def has(self, files: dict[str, bytes], links: dict[str, str] | None = None, listed: list[str] | None = None) -> None:
        self.answers["github.com"] = (302, {"Location": f"https://codeload.github.com/some/shop/tar.gz/{COMMIT}"}, b"")
        self.answers["codeload.github.com"] = (200, {}, _archive({f"shop-{COMMIT}/{name}": words for name, words in files.items()}, {f"shop-{COMMIT}/{name}": to for name, to in (links or {}).items()}))
        tree = [{"path": path, "type": "blob"} for path in (listed if listed is not None else [*files, *(links or {})])]
        self.answers["api.github.com"] = (200, {}, json.dumps({"tree": tree, "truncated": False}).encode())

    def connect(self, host: str, _seconds: float) -> "GitHub.Connection":
        if self.down:
            raise self.down
        return self.Connection(self, host)

    class Connection:
        def __init__(self, github: "GitHub", host: str) -> None:
            self.github, self.host = github, host

        def request(self, _method: str, path: str, headers: dict[str, str]) -> None:
            self.github.asked.append((self.host, path, headers))

        def getresponse(self) -> "GitHub.Response":
            return GitHub.Response(*self.github.answers[self.host])

        def close(self) -> None:
            pass

    class Response(io.BytesIO):
        def __init__(self, status: int, headers: dict[str, str], words: bytes) -> None:
            super().__init__(words)
            self.status, self.headers = status, headers

        def getheader(self, name: str) -> str | None:
            return self.headers.get(name)


@pytest.fixture
def github(monkeypatch: pytest.MonkeyPatch) -> GitHub:
    github = GitHub()
    monkeypatch.setattr(fetching, "_connect", github.connect)
    return github


@pytest.fixture
def cache(tmp_path: Path) -> Path:
    return tmp_path / "cache"


def _why(cache: Path, source: Source = SHOP) -> str:
    with pytest.raises(FetchProblem) as found:
        fetch(source, cache, 100)
    assert not cache.exists() or not list(cache.iterdir())
    return found.value.why


def test_only_a_repository_on_github_at_a_commit() -> None:
    assert source_of("https://github.com/some/shop", COMMIT, "packs/shop") == SHOP
    for repository, commit, base in (
        ("http://github.com/some/shop", COMMIT, ""), ("https://github.com.example.org/some/shop", COMMIT, ""), ("https://example.org/some/shop", COMMIT, ""),
        ("https://github.com/some/..", COMMIT, ""), ("https://github.com/some/shop/more", COMMIT, ""), ("https://github.com/some/shop", "main", ""),
        ("https://github.com/some/shop", COMMIT, None), (None, COMMIT, ""),
    ):
        assert source_of(repository, commit, base) is None


def test_keeps_the_files_of_the_pack_and_asks_once(github: GitHub, cache: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("GITHUB_TOKEN", "GH_TOKEN", "HTTPS_PROXY"):
        monkeypatch.setenv(name, "secret")
    github.has({"README.md": b"The whole.", "packs/shop/skills/till/SKILL.md": PAGE, "packs/shop/long.md": b"x" * 5000, "packs/shop/node_modules/a.js": b"x", "packs/shopping/b.md": b"x"})
    folder, left_out = fetch(SHOP, cache, 1000)
    assert sorted(file.relative_to(folder).as_posix() for file in folder.rglob("*") if file.is_file()) == ["long.md", "skills/till/SKILL.md"]
    assert ((folder / "long.md").stat().st_size, left_out) == (1000, [])
    assert not any(file.stat().st_mode & 0o111 for file in folder.rglob("*") if file.is_file())
    assert [(host, headers) for host, _path, headers in github.asked] == [(host, {"User-Agent": "pack-reader/1.0", "Accept": "*/*"}) for host in ("github.com", "codeload.github.com", "api.github.com")]
    assert fetch(SHOP, cache, 1000) == (folder, left_out)
    assert len(github.asked) == 3


def test_nothing_is_put_outside_or_over_another_and_all_of_it_is_named(github: GitHub, cache: Path, tmp_path: Path) -> None:
    bad = ["../../../out.md", "/etc/out.md", "a/../../out.md", "a\\b.md", "C:x.md", "con.txt", "dot.", "/".join(["deep"] * 30)]
    github.has({"packs/shop/a.md": b"a", **{f"packs/shop/{name}": b"x" for name in bad}}, {"packs/shop/link": "/etc", "packs/shop/hooks": "../../.."})
    folder, left_out = fetch(SHOP, cache, 100)
    assert [file for file in tmp_path.rglob("*") if file.is_file() and file.name != "about.json"] == [folder / "a.md"]
    assert not any(file.is_symlink() for file in tmp_path.rglob("*"))
    assert set(left_out) == {*bad, "link", "hooks"}


def test_names_what_the_archive_lacks(github: GitHub, cache: Path) -> None:
    github.has({"packs/shop/a.md": b"a"}, listed=["packs/shop/a.md", "packs/shop/hooks/hooks.json", "other.md"])
    assert fetch(SHOP, cache, 100)[1] == ["hooks/hooks.json"]
    github.answers["api.github.com"] = (403, {}, b"")
    assert fetch(Source("some", "shop", "b" * 40, "packs/shop"), cache, 100)[1] == ["GitHub may have left files out"]


@pytest.mark.parametrize("to", ["http://codeload.github.com/x", "https://example.org/x", "https://github.com.example.org/x", "https://github.com:8443/x", "https://a:b@github.com/x", "file:///etc/passwd", ""])
def test_goes_nowhere_but_to_github(github: GitHub, cache: Path, to: str) -> None:
    github.answers["github.com"] = (302, {"Location": to}, b"")
    assert _why(cache) == "failed"
    assert {host for host, _path, _headers in github.asked} == {"github.com"}
    assert len(github.asked) <= fetching.MAX_REDIRECTS + 1


def test_says_why_it_did_not_work(github: GitHub, cache: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    for status, headers, why in ((404, {}, "not found"), (429, {}, "busy"), (403, {"X-RateLimit-Remaining": "0"}, "busy"), (403, {}, "failed"), (500, {}, "failed"), (200, {}, "failed")):
        github.answers["github.com"] = (status, headers, b"no archive")
        assert _why(cache) == why, status
    github.has({"else.md": b"x"})
    assert _why(cache) == "not found"
    github.down = OSError("no way")
    assert _why(cache) == "offline"
    github.down = TimeoutError()
    assert _why(cache) == "too slow"


@pytest.mark.parametrize(("limit", "most"), [("MAX_FILES", 1), ("MAX_KEPT_BYTES", 150), ("MAX_FETCHED_BYTES", 50), ("MAX_UNPACKED_BYTES", 600)])
def test_stops_at_each_limit(github: GitHub, cache: Path, monkeypatch: pytest.MonkeyPatch, limit: str, most: int) -> None:
    github.has({"packs/shop/a.md": b"a" * 100, "packs/shop/b.md": b"b" * 100})
    monkeypatch.setattr(fetching, limit, most)
    assert _why(cache) == "too large"


def test_stops_when_its_time_is_over(github: GitHub, cache: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    github.has({"packs/shop/a.md": b"a"})
    monkeypatch.setattr(fetching, "MAX_SECONDS", -1.0)
    monkeypatch.setattr(fetching.threading, "Lock", lambda: type("Free", (), {"acquire": lambda self, timeout: True, "release": lambda self: None})())
    monkeypatch.setattr(fetching, "_locks", {})
    assert _why(cache) == "too slow"


def test_forgets_the_ones_looked_at_longest_ago(github: GitHub, cache: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    github.has({"packs/shop/a.md": b"a"})
    monkeypatch.setattr(fetching, "MAX_CACHED", 2)
    sources = [Source("some", "shop", sign * 40, "packs/shop") for sign in "abc"]
    for at, source in enumerate(sources[:2]):
        fetch(source, cache, 100)
        os.utime(cache / source.key / "about.json", (at + 1, at + 1))
    fetch(sources[0], cache, 100)
    fetch(sources[2], cache, 100)
    assert {entry.name for entry in cache.iterdir()} == {sources[0].key, sources[2].key}


def test_a_pack_nobody_has_is_looked_into_like_the_others(github: GitHub, cache: Path, tmp_path: Path) -> None:
    home = tmp_path / "home"
    catalog = home / ".claude/plugins/market"
    (catalog / ".claude-plugin").mkdir(parents=True)
    (catalog / ".claude-plugin/marketplace.json").write_text(json.dumps({"plugins": [
        {"name": "shop", "source": {"source": "git-subdir", "url": "https://github.com/some/shop.git", "path": "packs/shop", "sha": COMMIT}},
        {"name": "far", "source": {"source": "url", "url": "https://example.org/some/far", "sha": COMMIT}},
    ]}))
    (home / ".claude/plugins/known_marketplaces.json").write_text(json.dumps({"market": {"installLocation": str(catalog)}}))
    github.has({"packs/shop/skills/till/SKILL.md": PAGE, "packs/shop/hooks/hooks.json": b'{"hooks": {"Stop": [{"hooks": [{"type": "command"}]}]}}'})
    assert {pack.name: pack.to_dict()["canFetch"] for pack in find_packs(home)} == {"shop": True, "far": False}
    # A list of packs asks nobody anything.
    assert github.asked == []
    with pytest.raises(ValueError, match="not on this computer"):
        list_folder("claude:shop@market", "", home, cache)
    found = fetch_and_look("claude:shop@market", cache, home)
    assert ([skill["name"] for skill in found["inside"]["skills"]], [hook["event"] for hook in found["inside"]["hooks"]], found["problem"]) == (["till"], ["Stop"], None)
    assert [entry["path"] for entry in list_folder("claude:shop@market", "", home, cache)["entries"]] == ["hooks", "skills"]
    assert read_file("claude:shop@market", "skills/till/SKILL.md", home, cache)["text"] == PAGE.decode()
    assert not find_packs(home)[0].have
    github.down = OSError("no way")
    assert fetch_and_look("claude:far@market", cache, home) == {"inside": None, "problem": "failed"}
