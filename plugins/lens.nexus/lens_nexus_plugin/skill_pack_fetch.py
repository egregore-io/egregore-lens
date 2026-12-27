"""A look into a pack nobody added: its files at one commit, from its public GitHub repository.

Only when a person opens the pack. The request says nothing about them: no login, no cookie, and none
of the settings of git or gh. Nothing of it is run. The files are kept in a cache of Lens, where no
program looks for packs, and only as much of each as can be shown.
"""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass
import gzip
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import shutil
import ssl
import tarfile
import tempfile
import threading
import time
from urllib.parse import quote, urljoin, urlsplit

HOSTS = frozenset({"github.com", "codeload.github.com", "api.github.com"})
CLIENT = "pack-reader/1.0"

# The window waits half a minute for an answer.
MAX_SECONDS = 22.0
MAX_SILENCE = 5.0
MAX_FETCHED_BYTES = 80 * 1024 * 1024
MAX_UNPACKED_BYTES = 400 * 1024 * 1024
MAX_KEPT_BYTES = 60 * 1024 * 1024
MAX_FILES = 5000
MAX_STEPS = 24
MAX_REDIRECTS = 4
MAX_CACHE_BYTES = 200 * 1024 * 1024
MAX_CACHED = 40
MAX_NAMED = 20
MAX_LIST_BYTES = 24 * 1024 * 1024

_REPOSITORY = re.compile(r"https://github\.com/([\w-][\w.-]*)/([\w.-]+)", re.ASCII)
_COMMIT = re.compile(r"[0-9a-f]{40}")
_LEFT_OUT = frozenset({"node_modules", ".git"})
# Names that mean something else to Windows.
_RESERVED = re.compile(r"(?i:con|prn|aux|nul|com\d|lpt\d)(\..*)?")
_BAD_IN_NAME = re.compile(r'[\x00-\x1f\x7f<>:"|?*\\]')
_locks: dict[str, threading.Lock] = {}


class FetchProblem(Exception):
    """`why` is one of the words the page has a sentence for."""

    def __init__(self, why: str) -> None:
        super().__init__(why)
        self.why = why


@dataclass(frozen=True, slots=True)
class Source:
    owner: str
    name: str
    commit: str
    #: The folder of the pack in the repository.
    base: str

    @property
    def key(self) -> str:
        return hashlib.sha256("\n".join((self.owner.lower(), self.name.lower(), self.commit, self.base)).encode()).hexdigest()[:40]


def source_of(repository: str | None, commit: object, base: str | None) -> Source | None:
    """Only a repository on GitHub, and only at a commit its catalog names."""
    found = _REPOSITORY.fullmatch(repository or "")
    if not found or base is None or not isinstance(commit, str) or not _COMMIT.fullmatch(commit) or found[2] in (".", ".."):
        return None
    return Source(found[1], found[2], commit, base.strip("/"))


# ---- the request


def _connect(host: str, seconds: float) -> http.client.HTTPSConnection:
    return http.client.HTTPSConnection(host, 443, timeout=seconds, context=ssl.create_default_context())


class _Answer(io.RawIOBase):
    """What GitHub sends, up to a size and a time."""

    def __init__(self, response: http.client.HTTPResponse, until: float) -> None:
        self._response, self._until, self._left = response, until, MAX_FETCHED_BYTES

    def readable(self) -> bool:
        return True

    def readinto(self, room) -> int:  # type: ignore[no-untyped-def,override]
        if time.monotonic() > self._until:
            raise FetchProblem("too slow")
        # One piece at a time, so that a slow sender can not hold it past the time.
        some = self._response.read1(min(len(room), 64 * 1024))
        self._left -= len(some)
        if self._left < 0:
            raise FetchProblem("too large")
        room[: len(some)] = some
        return len(some)


class _Unpacked(io.RawIOBase):
    """A small file may unpack to a very large one."""

    def __init__(self, file: gzip.GzipFile) -> None:
        self._file, self._left = file, MAX_UNPACKED_BYTES

    def readable(self) -> bool:
        return True

    def readinto(self, room) -> int:  # type: ignore[no-untyped-def,override]
        some = self._file.read1(len(room))
        self._left -= len(some)
        if self._left < 0:
            raise FetchProblem("too large")
        room[: len(some)] = some
        return len(some)


def _allowed(url: str) -> tuple[str, str]:
    """Host and path of an address, when it is one of GitHub's own."""
    try:
        parts = urlsplit(url)
        fine = parts.scheme == "https" and parts.hostname in HOSTS and parts.port in (None, 443) and not parts.username and not parts.password
    except ValueError:
        fine = False
    if not fine:
        raise FetchProblem("failed")
    return str(parts.hostname), parts.path + (f"?{parts.query}" if parts.query else "")


def _ask(url: str, until: float) -> tuple[http.client.HTTPSConnection, http.client.HTTPResponse]:
    for _ in range(MAX_REDIRECTS + 1):
        host, path = _allowed(url)
        left = until - time.monotonic()
        if left <= 0:
            raise FetchProblem("too slow")
        connection = _connect(host, min(MAX_SILENCE, left))
        try:
            connection.request("GET", path, headers={"User-Agent": CLIENT, "Accept": "*/*"})
            response = connection.getresponse()
            if response.status == 200:
                return connection, response
            if response.status in (301, 302, 303, 307, 308):
                url = urljoin(url, response.getheader("Location") or "")
            elif response.status in (404, 410, 451):
                raise FetchProblem("not found")
            elif response.status == 429 or (response.status == 403 and (response.getheader("Retry-After") or response.getheader("X-RateLimit-Remaining") == "0")):
                raise FetchProblem("busy")
            else:
                raise FetchProblem("failed")
        except BaseException:
            connection.close()
            raise
        connection.close()
    raise FetchProblem("failed")


def _listed(source: Source, until: float) -> set[str] | None:
    """The files a repository says the pack has. An archive may lack some: a repository can leave files out of it."""
    try:
        connection, response = _ask(f"https://api.github.com/repos/{quote(source.owner)}/{quote(source.name)}/git/trees/{source.commit}?recursive=1", until)
        words = bytearray()
        try:
            while piece := response.read1(64 * 1024):
                words += piece
                if len(words) > MAX_LIST_BYTES or time.monotonic() > until:
                    return None
        finally:
            connection.close()
        said = json.loads(words)
        if said.get("truncated") is not False:
            return None
        before = f"{source.base}/" if source.base else ""
        paths = (one["path"] for one in said["tree"] if one["type"] != "tree")
        return {path[len(before):] for path in paths if path.startswith(before) and not _LEFT_OUT.intersection(path[len(before):].split("/"))}
    except (FetchProblem, http.client.HTTPException, OSError, ValueError, KeyError, TypeError, AttributeError):
        return None


# ---- unpacking


def _steps(name: str) -> tuple[str, ...] | None:
    """The steps of a path that can stand on any computer and stays where it is put."""
    steps = name.split("/")
    fine = len(steps) <= MAX_STEPS and all(
        step not in ("", ".", "..") and len(step) <= 200 and not _BAD_IN_NAME.search(step) and step[-1] not in ". " and not _RESERVED.fullmatch(step)
        for step in steps
    )
    return tuple(steps) if fine else None


def _unpack(response: http.client.HTTPResponse, source: Source, into: Path, most_of_one: int, until: float) -> tuple[set[str], list[str]]:
    """Writes the files of the pack below `into`. Says which ones it wrote, and which it left out."""
    base = tuple(source.base.split("/")) if source.base else ()
    wrote: set[str] = set()
    left_out: list[str] = []
    kept = 0
    with gzip.GzipFile(fileobj=io.BufferedReader(_Answer(response, until), 256 * 1024)) as packed:
        with tarfile.open(fileobj=io.BufferedReader(_Unpacked(packed), 256 * 1024), mode="r|") as archive:
            for member in archive:
                if time.monotonic() > until:
                    raise FetchProblem("too slow")
                # Everything lies in one folder, named after the repository.
                inner = member.name.partition("/")[2].rstrip("/")
                near = tuple(inner.split("/"))
                if not inner or member.isdir() or near[: len(base)] != base or _LEFT_OUT.intersection(near[len(base):]):
                    continue
                short = "/".join(near[len(base):])
                steps = _steps(short)
                opened = archive.extractfile(member) if member.isreg() and steps else None
                if opened is None or steps is None:
                    left_out.append(short)
                    continue
                words = opened.read(most_of_one)
                kept += len(words)
                if len(wrote) >= MAX_FILES or kept > MAX_KEPT_BYTES:
                    raise FetchProblem("too large")
                file = into.joinpath(*steps)
                try:
                    file.parent.mkdir(parents=True, exist_ok=True)
                    # Never over another one: a disk may not tell two names apart. And nothing that can be started.
                    with os.fdopen(os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0), 0o600), "wb") as written:
                        written.write(words)
                    wrote.add(short)
                except (FileExistsError, FileNotFoundError, NotADirectoryError):
                    left_out.append(short)
    if not wrote:
        raise FetchProblem("not found")
    return wrote, left_out


# ---- the cache


def _size(folder: Path) -> int:
    return sum(file.stat().st_size for file in folder.rglob("*") if file.is_file() and not file.is_symlink())


def _entries(cache: Path) -> Iterator[Path]:
    return (entry for entry in cache.iterdir() if entry.is_dir() and not entry.is_symlink())


def _make_room(cache: Path, keep: Path) -> None:
    """The ones looked at longest ago go first. The one just opened stays."""
    known = []
    for entry in _entries(cache):
        try:
            if entry.name.startswith(".new-"):
                # Left by a Lens that ended while it fetched.
                if time.time() - entry.stat().st_mtime > 3600:
                    shutil.rmtree(entry, ignore_errors=True)
            else:
                known.append(((entry / "about.json").stat().st_mtime, _size(entry), entry))
        except OSError:
            shutil.rmtree(entry, ignore_errors=True)
    known.sort(key=lambda one: (one[2] != keep, -one[0]))
    total = 0
    for at, (_when, size, entry) in enumerate(known):
        total += size
        if entry != keep and (at >= MAX_CACHED or total > MAX_CACHE_BYTES):
            shutil.rmtree(entry, ignore_errors=True)


def kept(source: Source, cache: Path) -> tuple[Path, list[str]] | None:
    """The files of one that was looked at before, and what was left out of them."""
    about = cache / source.key / "about.json"
    try:
        left_out = json.loads(about.read_text(encoding="utf-8"))["leftOut"]
        folder = about.parent / "files"
        return (folder, [str(name) for name in left_out]) if folder.is_dir() else None
    except (OSError, ValueError, KeyError, TypeError):
        return None


def fetch(source: Source, cache: Path, most_of_one: int) -> tuple[Path, list[str]]:
    """The files of a pack at its commit. Asks GitHub only when they are not here yet."""
    until = time.monotonic() + MAX_SECONDS
    lock = _locks.setdefault(source.key, threading.Lock())
    if not lock.acquire(timeout=MAX_SECONDS):
        raise FetchProblem("too slow")
    try:
        if found := kept(source, cache):
            os.utime(cache / source.key / "about.json")
            return found
        cache.mkdir(parents=True, exist_ok=True)
        making = Path(tempfile.mkdtemp(prefix=".new-", dir=cache))
        try:
            (making / "files").mkdir()
            connection, response = _ask(f"https://github.com/{quote(source.owner)}/{quote(source.name)}/archive/{source.commit}.tar.gz", until)
            try:
                wrote, left_out = _unpack(response, source, making / "files", most_of_one, until)
            finally:
                connection.close()
            listed = _listed(source, until)
            left_out = sorted({*left_out, *((listed or set()) - wrote)}, key=lambda path: (path.count("/"), path))
            if len(left_out) > MAX_NAMED:
                left_out[MAX_NAMED:] = [f"{len(left_out) - MAX_NAMED} more"]
            if listed is None:
                left_out.append("GitHub may have left files out")
            (making / "about.json").write_text(json.dumps({"leftOut": left_out}), encoding="utf-8")
            place = cache / source.key
            shutil.rmtree(place, ignore_errors=True)
            making.rename(place)
        except FetchProblem:
            raise
        except TimeoutError as error:
            raise FetchProblem("too slow") from error
        except (tarfile.TarError, EOFError, gzip.BadGzipFile, http.client.HTTPException, ssl.SSLCertVerificationError, ValueError) as error:
            raise FetchProblem("failed") from error
        except OSError as error:
            # No way to GitHub, or no room to write.
            raise FetchProblem("failed" if error.filename else "offline") from error
        finally:
            shutil.rmtree(making, ignore_errors=True)
        _make_room(cache, place)
        found = kept(source, cache)
        if found is None:
            raise FetchProblem("failed")
        return found
    finally:
        lock.release()
