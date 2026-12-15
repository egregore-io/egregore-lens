"""Plan an internal C45 guide update. No runtime, Board or filesystem writes."""
from __future__ import annotations

import hashlib
from pathlib import Path
import re

from lens.domains.projects.coverage_sources import _Repository
from lens.domains.projects.passage_blocks import IncompletePage, parse_blocks
from lens.domains.projects.repo_branches import _GitFailed, RepoBranchesError
from lens.project_document_rules import _LIMIT, check_page

_OID = re.compile(r"(?:[0-9a-f]{40}|[0-9a-f]{64})")
_NAME = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
_MARK = re.compile(r"<!-- (/?)lens:generated ([a-z0-9-]+) -->")


class GuideUpdateRefused(ValueError):
    def __init__(self, code: str, message: str):
        self.code = code
        super().__init__(message)


def _require(ok, message: str, code: str = "failed_verification") -> None:
    if not ok:
        raise GuideUpdateRefused(code, message)


def _sha(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _blob(raw: bytes, commit: str) -> str:
    algorithm = hashlib.sha1 if len(commit) == 40 else hashlib.sha256
    return algorithm(b"blob " + str(len(raw)).encode() + b"\0" + raw).hexdigest()


def read_artifact(repository: _Repository | str | Path, *, commit: str, path: str,
                  role: str, excerpt: str) -> dict:
    """Read a pinned implementation or test from the workflow's admitted C44 repository."""
    _require(role in ("source", "test") and _OID.fullmatch(commit), "Choose a pinned source or test.")
    _require(isinstance(path, str) and 0 < len(path) <= 512 and
             all(re.fullmatch(r"[\w.@+-][\w.@+ -]*", s) and s not in (".", "..", ".git")
                 for s in path.split("/")), "Use a relative source file.")
    try:
        repo = repository if isinstance(repository, _Repository) else _Repository(str(repository))
        _require(repo.contains(commit), "The pinned commit is outside main.", "missing_evidence")
        entry = repo.read("ls-tree", "-z", commit, "--", path)
        metadata, _, name = entry.partition(b"\t")
        _require(name == path.encode() + b"\0" and
                 re.fullmatch(rb"(100644|100755) blob [a-f0-9]+", metadata),
                 "A required regular file is missing at this commit.", "missing_evidence")
        oid = metadata.split()[-1].decode("ascii")
        _require(0 < int(repo.read("cat-file", "-s", oid)) <= _LIMIT, "Unsupported evidence size.")
        raw = repo.read("cat-file", "blob", oid)
    except GuideUpdateRefused:
        raise
    except (_GitFailed, RepoBranchesError, OSError, ValueError):
        raise GuideUpdateRefused("missing_evidence", "Cannot read the pinned repository.") from None
    _require(_blob(raw, commit) == oid, "The source does not match its Git object.")
    return dict(role=role, ref=path, commit=commit, blob=oid, raw=raw, sha256=_sha(raw), excerpt=excerpt)


def _passage(artifact: dict, commit: str) -> dict:
    raw, excerpt = artifact.get("raw"), artifact.get("excerpt")
    _require(isinstance(raw, bytes) and 0 < len(raw) <= _LIMIT and b"\0" not in raw
             and _sha(raw) == artifact.get("sha256"), "Evidence bytes do not match their digest.")
    _require(isinstance(excerpt, str) and excerpt.strip() and len(excerpt) <= 8192,
             "Choose a bounded, nonempty evidence passage.")
    try:
        source = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise GuideUpdateRefused("failed_verification", "Evidence must be UTF-8 text.") from None
    offset = source.find(excerpt)
    _require(offset >= 0 and source.find(excerpt, offset + 1) == -1, "The quoted passage is missing or ambiguous.")
    ref = artifact.get("ref")
    _require(isinstance(ref, str) and ref.strip() and len(ref) <= 512, "Missing source reference.", "missing_evidence")
    role = artifact["role"]
    result = dict(role=role, ref=ref, sha256=artifact["sha256"], excerpt_sha256=_sha(excerpt.encode()),
                  start_line=1 + _breaks(source[:offset]),
                  end_line=1 + _breaks(source[:offset + len(excerpt.rstrip("\r\n"))]))
    if role == "design":
        result["version"] = artifact.get("version")
    else:
        _require(artifact.get("commit") == commit and artifact.get("blob") == _blob(raw, commit),
                 "Source and tests must come from this exact implementation commit.")
        result.update(commit=commit, blob=artifact["blob"])
    return result


def _breaks(text: str) -> int:
    return text.count("\n") + text.count("\r") - text.count("\r\n")


def _plain(text: str) -> str:
    """Source punctuation cannot become Markdown controls, HTML, links or component declarations."""
    plain = " ".join(text.split())
    escaped = re.sub(r"[&<>\\*_{}`~#\[\]()!:|]", lambda found: f"&#{ord(found[0])};", plain)
    return re.sub(r"^[-+]|^(?=\d+\. )\d", lambda found: f"&#{ord(found[0])};", escaped)


def _code(text: str) -> str:
    width = max([2, *(len(run) for run in re.findall(r"~+", text))]) + 1
    fence = "~" * width
    return f"{fence}text\n{text.rstrip(chr(13) + chr(10))}\n{fence}"


def _render(audience: str, parts: dict) -> str:
    source, test, design = (parts[key]["excerpt"] for key in ("source", "test", "design"))
    if audience == "user":
        return (f"## What you see\n\n{_plain(design)}\n\n"
                f"## What to expect\n\n{_plain(source)}\n\n"
                f"## Check the result\n\n{_plain(test)}")
    return (f"## Implementation\n\n{_code(source)}\n\n"
            f"## Regression check\n\n{_code(test)}\n\n"
            f"## Interface\n\n{_plain(design)}")


def _existing(base: str, audience: str, slug: str, block_id: str, expected: str | None):
    try:
        header, _, blocks = parse_blocks(base.encode())
    except IncompletePage:
        raise GuideUpdateRefused("conflict", "Cannot inspect the guide boundaries.") from None
    _require(header.get("template") == "note" and header.get("section") == "documents"
             and header.get("audience") == audience and header.get("guide") == slug
             and header.get("ownership") in ("generated", "collaborative"),
             "This page is not the selected managed guide.", "conflict")
    # A literal marker in a fenced example, list or blockquote cannot grant ownership.
    lines = re.split(r"(?<=\n)|(?<=\r)(?!\n)", base)
    end = next((i for i, line in enumerate(lines[1:], 1) if line.strip() == "---"), None)
    _require(end, "Missing guide header.", "conflict")
    keys = [line.partition(":")[0].strip().lower() for line in lines[1:end] if ":" in line]
    _require(all(keys.count(k) == 1 for k in ("template", "section", "audience", "guide", "ownership")),
             "Ambiguous guide header.", "conflict")
    spans = {}
    opened = None
    for block in blocks:
        if block.kind != "markup":
            continue
        marker = _MARK.fullmatch(block.text)
        if not marker:
            continue
        closing, name = marker.groups()
        if closing:
            _require(opened and opened[0] == name, "Unpaired guide boundary.", "conflict")
            spans[name] = (opened[1], block.span["start_line"] - 1)
            opened = None
        else:
            _require(not opened and name not in spans, "Ambiguous guide boundaries.", "conflict")
            opened = (name, block.span["end_line"])
    _require(not opened and block_id in spans, "Missing generated guide section.", "conflict")
    first, last = spans[block_id]
    region = "".join(lines[first:last])
    prior = re.sub(r"(?:\r\n|\n|\r)\Z", "", region)
    _require(expected and prior.strip() and _sha(prior.encode()) == expected,
             "Generated section changed. Compare it first.", "conflict")
    prefix, suffix = "".join(lines[:first]), region[len(prior):] + "".join(lines[last:])
    newline = "\r\n" if prefix.endswith("\r\n") else prefix[-1]
    return prefix, suffix, newline, header["ownership"]


def plan_update(
    *, commit: str, audience: str, slug: str, title: str, proof: dict,
    artifacts: list[dict], base: str | None = None, block_id: str = "main",
    expected_block_sha256: str | None = None, proposal: str | None = None,
    verification_ref: str | None = None, policy: str = "preview", exemption_reason: str | None = None,
) -> dict:
    """Pure plan. Only a ready result may enter the publisher's separate C45 write fence."""
    _require(policy in ("preview", "generated", "collaborative") and audience in ("user", "developer"),
             "Choose an audience and a supported guide policy.")
    _require(_NAME.fullmatch(slug) and slug != "index" and len(slug) <= 120 and
             _NAME.fullmatch(block_id) and len(block_id) <= 64 and title.strip() and len(title) <= 160,
             "Choose a valid guide, title and section.")
    _require(base is None or len(base.encode()) <= _LIMIT, "Guide exceeds the page limit.")
    links = proof.get("evidence") or []
    commit_link = {"kind": "commit", "ref": commit}
    _require(_OID.fullmatch(commit) and re.fullmatch(r"T-[1-9][0-9]*", proof.get("ticket_ref") or "")
             and commit_link in links, "Missing verified ticket or commit.", "missing_evidence")
    result = dict(audience=audience, kind="docs", slug=slug, commit=commit, ticket_ref=proof["ticket_ref"],
                  base_sha256=_sha(base.encode()) if base is not None else None,
                  content=None, sha256=None, block=None, reason=None, deterministic="", proposal=proposal,
                  verification_ref=verification_ref, verified=False, sources=[])
    if exemption_reason is not None:
        _require(exemption_reason.strip() and len(exemption_reason) <= 500 and not artifacts and proposal is None,
                 "An exemption needs a reason and no proposed changes.")
        return dict(result, state="exempt", reason=exemption_reason)
    _require(not proof.get("reverted_by"), "A reverted change cannot supply a new guide.", "missing_evidence")
    parts = {item.get("role"): item for item in artifacts}
    _require(len(artifacts) == 3 and set(parts) == {"source", "test", "design"},
             "Link the source, test and approved design.", "missing_evidence")
    sources = [_passage(parts[k], commit) for k in ("source", "test", "design")]
    design = sources[-1]
    design_link = dict(kind="approved_mockup", ref=design["ref"], version=design["version"], sha256=design["sha256"])
    _require(design["version"] and design_link in links, "Design approval is missing or stale.", "missing_evidence")
    if verification_ref is not None:
        _require(re.fullmatch(r"[\w.:-]{1,120}", verification_ref), "Invalid verification receipt.")
    if proposal is not None:
        _require(proposal.strip() and len(proposal) <= 16384 and "\0" not in proposal, "Invalid proposed prose.")
    if base is None:
        _require(expected_block_sha256 is None, "The earlier guide disappeared.", "conflict")
        owner = "collaborative" if policy == "collaborative" else "generated"
        prefix = (f"---\ntemplate: note\nsection: documents\naudience: {audience}\n"
                  f"guide: {slug}\nownership: {owner}\n---\n\n# {_plain(title)}\n\n"
                  f"<!-- lens:generated {block_id} -->\n")
        suffix, nl = f"\n<!-- /lens:generated {block_id} -->\n", "\n"
    else:
        prefix, suffix, nl, owner = _existing(base, audience, slug, block_id, expected_block_sha256)
    body = _render(audience, parts).replace("\r\n", "\n").replace("\r", "\n").replace("\n", nl)
    content = prefix + body + suffix
    _require(not check_page(content, strict=True), "The updated guide fails the page checker.")
    first = _breaks(prefix) + 1
    block = dict(block_id=block_id, start_line=first, end_line=first + _breaks(body),
                 sha256=_sha(body.encode()), evidence=[commit_link, design_link])
    state, reason = "preview", None
    if proposal is not None or policy == "collaborative" or owner == "collaborative":
        state, reason = "pending_review", "Review the proposed text and the supporting evidence."
    elif policy == "generated":
        _require(verification_ref, "Publication requires a verification receipt.")
        state = "ready"
    if base == content and proposal is None:
        state, reason = "unchanged", "The extracted text is unchanged."
    return dict(result, state=state, reason=reason, deterministic=body, sources=sources,
                content=content, sha256=_sha(content.encode()), block=block, verified=bool(verification_ref))
