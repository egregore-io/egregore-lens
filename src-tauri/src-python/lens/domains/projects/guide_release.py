"""C45 offline release builder. No runtime, project reads, approval or deployment."""
from __future__ import annotations

from contextlib import contextmanager
try:
    import fcntl  # type: ignore[import-not-found]
except ImportError:  # pragma: no cover - Windows
    fcntl = None  # type: ignore[assignment]
import hashlib
from html import escape
import io
import json
import os
from pathlib import Path
import re
import stat
import tempfile

from markdown_it import MarkdownIt
from markdown_it.token import Token
from PIL import Image

from lens.project_document_rules import _document_header, check_page

_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_VERSION = re.compile(r"\d{1,9}(?:\.\d{1,9}){0,3}", re.ASCII)
_NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_RESTRICTED = re.compile(
    r"\b(?:T|D|TH|FC)-[0-9]+\b|(?:https?|file|lens|javascript|data):|"
    r"/(?:home|Users|tmp|root)/|\.git/|(?:^|\s)~/|:::lens\.plugins\.|<!--", re.I
)
_BINDINGS = ("project_id", "audience", "slug", "revision", "source_commit", "sha256", "verification_ref")
_COMPONENT = "lens.plugins.nexus.agent-activity"
_LIMIT = 16 * 1024 * 1024


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _json(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _plain(text):
    _require(isinstance(text, str) and not _RESTRICTED.search(text) and "\0" not in text,
             "Restricted reference in guide text.")
    return text


def _image(raw):
    """Admit a bounded, single-frame PNG. Never copy metadata from the source."""
    try:
        with Image.open(io.BytesIO(raw), formats=("PNG",)) as image:
            _require(image.width * image.height <= 2_000_000 and image.n_frames == 1, "Unsupported PNG.")
            clean = Image.frombytes("RGBA", image.size, image.convert("RGBA").tobytes())
        out = io.BytesIO()
        clean.save(out, format="PNG", optimize=False, compress_level=9)
        return out.getvalue()
    except (OSError, Image.DecompressionBombError, SyntaxError):
        raise ValueError("Invalid PNG.") from None


def _html(title, body):
    return ('<!doctype html><html lang="en"><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
            'img-src \'self\'; style-src \'self\'; base-uri \'none\'">'
            f'<title>{escape(title)}</title><link rel="stylesheet" href="reader.css">'
            f'<main>{body}</main></html>\n').encode()


_STYLE = b"""html{color-scheme:light dark}body{font:1rem/1.6 system-ui;margin:0}
main{max-width:72ch;margin:auto;padding:clamp(1rem,5vw,4rem);overflow-wrap:anywhere}
h1,h2{line-height:1.2;text-wrap:balance}img{max-width:100%;height:auto}
pre,table{display:block;overflow:auto}td,th{padding:.5rem;text-align:left;border-bottom:1px solid}
a{color:LinkText}aside{border-inline-start:.2rem solid;padding-inline:1rem}
"""


def _check_guide(guide, approval, project_id, release):
    _require(guide.get("state") == "verified" and guide.get("project_id") == project_id
             and guide.get("kind") == "docs" and guide.get("verification_ref")
             and _OID.fullmatch(guide.get("source_commit", "")) and _OID.fullmatch(guide.get("revision", "")),
             "Missing verified guide or source pin.")
    audience = guide["audience"]
    clearance = "internal" if audience == "internal" else "public"
    _require(approval.get("approved") is True and approval.get("release") == release
             and approval.get("visibility") == clearance
             and all(approval.get(k) == guide.get(k) for k in _BINDINGS),
             "Missing or stale edition approval.")
    content = guide["content"]
    _require(_sha(content.encode()) == guide.get("sha256") and not check_page(content, strict=True),
             "Invalid guide or revision digest.")
    header = _document_header(content)
    _require(header.get("section") == "documents" and header.get("audience") == audience
             and header.get("template") in ("note", "brief", "runbook", "contract")
             and header.get("status", "verified") in ("approved", "verified")
             and header.get("visibility", clearance) == clearance
             and header.get("guide", guide["slug"]) == guide["slug"], "Unapproved document scope.")
    lines = content.splitlines()
    end = next(i for i in range(1, len(lines)) if lines[i].strip() == "---")
    keys = [line.partition(":")[0].strip().lower().replace("-", "_")
            for line in lines[1:end] if ":" in line and not line.lstrip().startswith("#")]
    _require(len(set(keys)) == len(keys), "Ambiguous guide declaration.")
    return "\n".join(lines[end + 1:])


def _render(body, approval, names, assets, files):
    """Render a closed Markdown subset. No raw HTML, extension dispatch or remote targets."""
    parser = MarkdownIt("commonmark").enable("table")
    env = {}
    tokens = parser.parse(body, env)
    used, pictures, examples, words, titles = set(), set(), [], [], []
    _require(not env.get("references"), "Use direct local links.")

    def fallback(name):
        pin = approval.get("components", {}).get(name, {})
        text = _plain(pin.get("fallback", ""))
        _require(type(pin.get("version")) is int and pin["version"] == 1 and 0 < len(text.strip()) <= 1024,
                 "Missing reviewed static fallback.")
        used.add(name)
        return text

    for i, token in enumerate(tokens):
        if token.type == "html_block":
            raw = token.content.strip()
            if re.fullmatch(r"<!--(?:(?!-->).)*-->", raw, re.S):
                token.content = ""
                continue
            tag = re.fullmatch(r"<(BottomLine|StageTrack)\s*/>", raw)
            _require(tag, "Unsupported HTML or component.")
            text = fallback(tag[1])
            words.append(text)
            token.content = "<aside>" + escape(text) + "</aside>\n"
        elif token.type == "fence":
            _require(re.fullmatch("[a-z0-9-]{0,24}", token.info.strip()), "Unsupported example.")
            _plain(token.content)
            examples.append(_sha(token.content.encode()))
        elif token.type in ("code_block", "html_inline"):
            raise ValueError("Use a reviewed fenced example.")
        elif token.type == "inline":
            if token.content.startswith(":::lens.plugins."):
                lines = token.content.splitlines()
                _require(lines[0] == ":::" + _COMPONENT and lines[-1] == ":::" and "version: 1" in lines,
                         "Unsupported plugin in release.")
                plain = Token("text", "", 0)
                plain.content = fallback(_COMPONENT)
                token.children = [plain]
            visible = []
            for child in token.children:
                if child.type in ("text", "code_inline"):
                    visible.append(child.content)
                elif child.type in ("softbreak", "hardbreak"):
                    visible.append(" ")
                elif child.type == "link_open":
                    target = child.attrGet("href")
                    _require(target.endswith(".md") and target[:-3] in names and not child.attrGet("title"),
                             "Link must resolve within this edition.")
                    child.attrSet("href", target[:-3] + ".html")
                elif child.type == "image":
                    path = child.attrGet("src")
                    _require(re.fullmatch(r"assets/[a-z0-9-]{1,72}\.png", path) and child.content.strip()
                             and not child.attrGet("title") and all(c.type == "text" for c in child.children),
                             "Only declared local PNGs with alternative text are supported.")
                    _plain(path)
                    raw = assets.get(path)
                    _require(isinstance(raw, bytes) and _sha(raw) == approval.get("assets", {}).get(path),
                             "Missing or changed image.")
                    if path not in files:
                        files[path] = _image(raw)
                        _require(sum(map(len, files.values())) <= 4 * _LIMIT, "Images exceed the limit.")
                    pictures.add(path)
                    visible.append(child.content)
                elif child.type not in ("strong_open", "strong_close", "em_open", "em_close", "link_close"):
                    raise ValueError("Unsupported inline content.")
            text = _plain("".join(visible))
            words.append(text)
            if i and tokens[i - 1].type == "heading_open" and tokens[i - 1].tag == "h1":
                titles.append(text)
    _require(len(titles) == 1 and titles[0].strip(), "Expected one title.")
    _require(used == set(approval.get("components", {})) and pictures == set(approval.get("assets", {}))
             and examples == approval.get("examples", []), "Review the component, image or example pins.")
    html = parser.renderer.render(tokens, parser.options, env)
    return titles[0], " ".join(words), _html(titles[0], '<a href="index.html">Contents</a>' + html)


def _build(project_id, release, guides, approvals, assets):
    _require(project_id and _VERSION.fullmatch(release) and 0 < len(guides) <= 128
             and len(approvals) == len(guides), "Supply a bounded release and one approval per guide.")
    _require(len(assets) <= 64 and sum(len(x) for x in assets.values()) +
             sum(len(g["content"].encode()) for g in guides) <= _LIMIT, "Release inputs exceed the limit.")
    receipts = {(r["audience"], r["slug"]): r for r in approvals}
    editions, pins, docs, selected = {}, [], {}, set()
    for g in guides:
        audience, slug = g["audience"], g["slug"]
        _require(audience in ("internal", "user", "developer") and _NAME.fullmatch(slug)
                 and len(slug) <= 96 and slug != "index" and (audience, slug) not in docs,
                 "Invalid or repeated edition page.")
        _plain(slug)
        approval = receipts.pop((audience, slug), None)
        _require(approval, "Missing edition approval.")
        docs[audience, slug] = _check_guide(g, approval, project_id, release), approval
        editions.setdefault(audience, set()).add(slug)

    output = {}
    for audience, names in sorted(editions.items()):
        files, index = {"reader.css": _STYLE}, []
        for slug in sorted(names):
            body, receipt = docs[audience, slug]
            title, content, page = _render(body, receipt, names, assets, files)
            files[slug + ".html"] = page
            index.append({"href": slug + ".html", "title": title, "text": content})
            selected.update(receipt.get("assets", {}))
            pins.append(dict(audience=audience, slug=slug, revision=receipt["revision"],
                             sha256=receipt["sha256"], source_commit=receipt["source_commit"],
                             approval_sha256=_sha(_json(receipt)), examples=receipt.get("examples", []),
                             components={k: v["version"] for k, v in receipt.get("components", {}).items()},
                             assets=receipt.get("assets", {})))
        links = "".join(f'<li><a href="{r["href"]}">{escape(r["title"])}</a></li>' for r in index)
        title = f"{audience.capitalize()} guides · {release}"
        files["index.html"] = _html(title, f"<h1>{title}</h1><ul>{links}</ul>")
        files["search.json"] = _json(index)
        output.update({f"{audience}/{k}": v for k, v in files.items()})
        _require(sum(map(len, output.values())) <= 4 * _LIMIT, "Release output exceeds the limit.")
    _require(selected == set(assets), "Unexpected asset.")
    manifest = dict(format=1, project_sha256=_sha(project_id.encode()), release=release,
                    documents=pins, files={k: _sha(v) for k, v in output.items()})
    return manifest, output


def _read(path, maximum):
    info = path.lstat()
    _require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= maximum,
             "Unsafe or oversized release file.")
    return path.read_bytes()


@contextmanager
def _locked(root, project_sha):
    _require(fcntl is not None and all(hasattr(os, name) for name in ("geteuid", "O_DIRECTORY", "O_NOFOLLOW")),
             "Guide publishing is unavailable on this system.")
    root = Path(root).absolute()
    info = root.lstat()
    _require(root.resolve() == root and stat.S_ISDIR(info.st_mode) and info.st_uid == os.geteuid()
             and not info.st_mode & 0o077, "Use a dedicated private output directory.")
    fd = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        marker = root / ".nerve-release"
        if project_sha and not any(root.iterdir()):
            with marker.open("xb") as out:
                out.write(project_sha.encode())
        _require(marker.is_file(), "Unrecognized output directory.")
        bound = _read(marker, 64).decode("ascii")
        _require(bound == project_sha or project_sha is None, "Output belongs to another project.")
        yield root, bound
    finally:
        os.close(fd)


def _verify(root, version, expected, project_sha):
    _require(_VERSION.fullmatch(version), "Invalid release.")
    dest = root / version
    _require(stat.S_ISDIR(dest.lstat().st_mode), "Invalid release directory.")
    raw = _read(dest / "manifest.json", 2 * 1024 * 1024)
    _require(expected == _sha(raw), "Manifest does not match the release receipt.")
    manifest = json.loads(raw)
    _require(manifest["release"] == version and manifest["project_sha256"] == project_sha,
             "Different project or release.")
    files = dict(manifest["files"])
    files["manifest.json"] = expected
    directories = {str(parent) for name in files for parent in Path(name).parents}
    seen = set()

    def inspect(folder):
        for item in folder.iterdir():
            key = item.relative_to(dest).as_posix()
            if stat.S_ISDIR(item.lstat().st_mode):
                _require(key in directories, "Unexpected edition directory.")
                inspect(item)
            else:
                _require(key in files and _sha(_read(item, 4 * _LIMIT)) == files[key],
                         "Unexpected or changed release file.")
                seen.add(key)

    inspect(dest)
    _require(seen == set(files), "Incomplete release.")


def export_release(output, *, project_id, release, guides, approvals, assets=None):
    """Build a new immutable version. The caller retains the returned manifest digest."""
    manifest, files = _build(project_id, release, guides, approvals, assets or {})
    raw = _json(manifest)
    _require(len(raw) <= 2 * 1024 * 1024, "Release manifest is too large.")
    digest = _sha(raw)
    with _locked(output, manifest["project_sha256"]) as (root, bound):
        dest = root / release
        if not os.path.lexists(dest):
            with tempfile.TemporaryDirectory(dir=root) as temp:
                stage = Path(temp) / release
                for name, data in {**files, "manifest.json": raw}.items():
                    target = stage / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(data)
                _verify(Path(temp), release, digest, bound)
                stage.rename(dest)
        _verify(root, release, digest, bound)
    return {"release": release, "manifest_sha256": digest}


def select_release(output, *, release, manifest_sha256, expected_current):
    """Activate an inspected release, including rollback. No edition is overwritten."""
    with _locked(output, None) as (root, bound):
        _verify(root, release, manifest_sha256, bound)
        current = root / "current.json"
        active = None
        if os.path.lexists(current):
            active = json.loads(_read(current, 256))["manifest_sha256"]
        _require(expected_current == active, "The active edition changed.")
        pointer = _json({"release": release, "manifest_sha256": manifest_sha256})
        with tempfile.TemporaryDirectory(dir=root) as temp:
            stage = Path(temp) / "current.json"
            stage.write_bytes(pointer)
            stage.replace(current)
