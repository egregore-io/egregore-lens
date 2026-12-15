"""Verify fixed public evaluation sources and data-only model files, offline."""
from __future__ import annotations

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re

CASES = Path(__file__).with_name("cases.json")
ROOT = CASES.resolve().parents[2]
PINNED = {
    "model.safetensors": "53aa51172d142c89d9012cce15ae4d6cc0ca6895895114379cacb4fab128d9db",
    "tokenizer.json": "be50c3628f2bf5bb5e3a7f17b1f74611b2561a3a27eeab05e5aa30f411572037",
}


def verify_snapshot(snapshot: Path) -> None:
    if not snapshot.is_absolute():
        raise ValueError("Supply the absolute path of the model snapshot.")
    for name, expected in PINNED.items():
        digest = sha256()
        with (snapshot / name).open("rb") as stream:
            for chunk in iter(lambda: stream.read(1 << 20), b""):
                digest.update(chunk)
        if digest.hexdigest() != expected:
            raise ValueError(f"Unexpected offline model artifact: {name}")


def _excerpt(source):
    path = (ROOT / source["file"]).resolve()
    if not (path.is_relative_to(ROOT / "docs") or
            path == ROOT / "plugins/lens.nexus/ui/components/Dashboard.test.tsx"):
        raise ValueError("Only public documentation and the Jobs navigation test are allowed.")
    lines = path.read_text(encoding="utf-8").splitlines()
    first, last = source["lines"]
    size = last - first + 1

    def sample(i):
        text = "\n".join(lines[i:i + size])
        return text if sha256(text.encode()).hexdigest() == source["sha256"] else None

    text = sample(first - 1)
    if text is None:
        # Contracts grow above existing sections. Accept a unique relocation,
        # never silently grade an edited passage against yesterday's answer.
        matches = [item for i in range(len(lines) - size + 1) if (item := sample(i))]
        if len(matches) != 1:
            raise ValueError(f"Check pinned excerpt {source['file']}:{first}-{last}")
        text = matches[0]
    return text


def corpus():
    cases = json.loads(CASES.read_text(encoding="utf-8"))
    pages = {}
    for key, source in cases["sources"].items():
        if not re.fullmatch("[a-z-]+", key):
            raise ValueError("Invalid fixture slug")
        body = _excerpt(source)
        if key != "table":
            # One gradable passage per source. Keep the real question table
            # intact to test row-level source coordinates as well.
            body = " ".join(re.sub(r"^(?:#+ |- )", "", line.strip())
                            for line in body.splitlines() if line.strip())
        pages[key] = (body + "\n").encode("utf-8")
    questions = cases["queries"]
    if (cases["version"] != 1 or len(pages) != 23 or len(questions) != 20 or
            len({q["query"] for q in questions}) != len(questions) or
            any(q["answer"] not in pages for q in questions)):
        raise ValueError("Unexpected evaluation set")
    return pages, questions


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", type=Path)
    args = parser.parse_args()
    pages, questions = corpus()
    if args.model_dir:
        verify_snapshot(args.model_dir)
    print(json.dumps({"sources": len(pages), "queries": len(questions),
                      "fixture_sha256": sha256(CASES.read_bytes()).hexdigest(),
                      "verified_artifacts": list(PINNED) if args.model_dir else []}))
