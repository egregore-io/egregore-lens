"""Design run fixtures (T-1561 1.2): the six-screen and 97-screen runs, a legacy folder.

``python -m lens.domains.design_runs.fixtures <target> [--v2 design-run-v2.html] [--screens 97]``
publishes a run through the real publish operation. With ``--v2`` the boards are
the sample Nexus screens of the approved T-1558 mock-up, so build captures can be
compared with it board for board; otherwise each board is a small generated page.
"""

from __future__ import annotations

import argparse
import html
import json
import re
import sys
import tempfile
from pathlib import Path

from lens.domains.design_runs import manifest as runs

# The V2 sample: pages, their icons, and revisions A1 B1 C1 C2 C3 (fixtures, not product data).
SCREENS = [
    {"id": "home", "label": "Home", "icon": "Home", "states": [{"id": "default", "label": "Filled"}]},
    {"id": "agents", "label": "Agents", "icon": "Users", "states": [{"id": "default", "label": "Filled"}]},
    {"id": "channel", "label": "Channel", "icon": "Hash", "states": [{"id": "default", "label": "Filled"}]},
    {"id": "notifications", "label": "Inbox", "icon": "Bell", "states": [{"id": "default", "label": "Filled"}]},
    {"id": "manager", "label": "Accounts", "icon": "Wallet",
     "states": [{"id": "default", "label": "Filled"}, {"id": "empty", "label": "Empty"}]},
    {"id": "jobs", "label": "Jobs", "icon": "Clock", "states": [{"id": "default", "label": "Filled"}]},
]
VIEWPORTS = [
    {"id": "desktop", "kind": "desktop", "width": 1360, "height": 850},
    {"id": "phone", "kind": "phone", "width": 390, "height": 844},
]
DIRECTIONS = [
    {"id": "horizon", "letter": "A", "name": "Horizon"},
    {"id": "obsidian", "letter": "B", "name": "Obsidian"},
    {"id": "signals", "letter": "C", "name": "Signals"},
]
# id, label, direction, title, parent, V2 doc number
REVISIONS = [
    ("a1", "A1", "horizon", "Landscape", None, 1),
    ("b1", "B1", "obsidian", "Dark theme", None, 2),
    ("c1", "C1", "signals", "Typography", None, 3),
    ("c2", "C2", "signals", "Agent cards", "c1", 4),
    ("c3", "C3", "signals", "Activity", "c2", 5),
]


def _current_payload(v2: Path) -> tuple[list[str], dict, str]:
    text = v2.read_text("utf-8")
    start = text.index("const [sheets,docs]=") + len("const [sheets,docs]=")
    sheets, docs = json.loads(text[start:text.index(";\nconst $=", start)])
    font = re.search(r"@font-face\{font-family:Lens;src:url\(data:font/woff2;base64,[^)]+\)[^}]*\}", text)
    return sheets, docs, font.group(0) if font else ""


def _page(title: str, style: str, body: str) -> str:
    return (
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        f"<title>{html.escape(title)}</title><link rel=\"stylesheet\" href=\"fonts.css\">"
        # V2 renders each board inside a size container; its sample sheets use @container width queries.
        f"<style>html{{container-type:inline-size}}{style}</style></head><body style=\"margin:0\"><div class=\"root\">{body}</div></body></html>"
    )


def _write_sources(src: Path, screens: list[dict], v2: Path | None) -> None:
    payload = _current_payload(v2) if v2 else None
    for rid, label, _direction, title, _parent, doc in REVISIONS:
        folder = src / rid
        folder.mkdir(parents=True)
        (folder / "fonts.css").write_text(payload[2] if payload else "/* Lens font from the host */\n", "utf-8")
        for screen in screens:
            for state in screen["states"]:
                name = screen["id"] if state["id"] == "default" else f"{screen['id']}-{state['id']}"
                if payload:
                    sheets, docs, _ = payload
                    style, body = docs[f"{doc}{name}"]
                    page = _page(f"{label} · {screen['label']}", sheets[style].replace(":host", ":root"), body)
                else:
                    page = _page(
                        f"{label} · {screen['label']}",
                        "body{font:14px system-ui;background:#101113;color:#eee}.root{padding:32px}",
                        f"<h1>{html.escape(screen['label'])}</h1><p>{html.escape(title)} · {html.escape(state['label'])}</p>",
                    )
                (folder / f"{name}.html").write_text(page, "utf-8")


def _boards(screens: list[dict]) -> list[dict]:
    return [
        {"screen": s["id"], "state": st["id"], "viewport": vp["id"],
         "entry": (s["id"] if st["id"] == "default" else f"{s['id']}-{st['id']}") + ".html"}
        for s in screens for st in s["states"] for vp in VIEWPORTS
    ]


def screens_for(count: int) -> list[dict]:
    if count == 6:
        return SCREENS
    return [
        {"id": f"s{i:03d}", "label": f"Screen {i:03d} " + ("with a very long name that must truncate" if i == 7 else ""),
         "states": [{"id": "default", "label": "Filled"}]} | ({"icon": "LayoutTemplate"})
        for i in range(1, count + 1)
    ]


def publish_fixture(target: Path, *, screens: int = 6, v2: Path | None = None, title: str = "Nexus redesign",
                    ticket: str | None = "T-1514") -> dict:
    """Publish A1, B1, C1, then C2 and C3 as a second generation, like the V2 story."""
    target = Path(target)
    screen_list = screens_for(screens)
    for item in screen_list:
        item["label"] = item["label"].strip()
    with tempfile.TemporaryDirectory(prefix="lens-design-run-src-") as tmp:
        src = Path(tmp)
        _write_sources(src, screen_list, v2)
        boards = _boards(screen_list)
        first = [r for r in REVISIONS if r[4] is None]
        later = [r for r in REVISIONS if r[4] is not None]

        def spec(row):
            rid, label, direction, title_, parent, _ = row
            return {"id": rid, "label": label, "direction": direction, "title": title_, "parent": parent,
                    "source": rid, "boards": boards}

        runs.publish(target, {
            "expectedGeneration": 0, "title": title, "ticket": ticket, "screens": screen_list,
            "viewports": VIEWPORTS, "directions": DIRECTIONS, "revisions": [spec(r) for r in first],
            "default": {"revision": "c1", "screen": screen_list[min(1, len(screen_list) - 1)]["id"],
                        "state": "default", "viewport": "desktop"},
        }, source_root=src)
        return runs.publish(target, {
            "expectedGeneration": 1, "revisions": [spec(r) for r in later],
            "default": {"revision": "c3", "screen": screen_list[min(1, len(screen_list) - 1)]["id"],
                        "state": "default", "viewport": "desktop"},
        }, source_root=src)


def legacy_folder(target: Path) -> None:
    """An ordinary mock-up folder: index, pages, -vN siblings and an owner marker, no manifest."""
    target.mkdir(parents=True, exist_ok=True)
    (target / ".mockup-owner").write_text("maintainer\n", "utf-8")
    (target / "index.html").write_text(_page("Menu", "", "<a href='home-v1.html'>Home</a>"), "utf-8")
    for name in ("home-v1", "home-v2", "settings"):
        (target / f"{name}.html").write_text(_page(name, "", f"<h1>{name}</h1>"), "utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("target", type=Path)
    parser.add_argument("--screens", type=int, default=6)
    parser.add_argument("--v2", type=Path)
    parser.add_argument("--legacy", action="store_true", help="write a legacy folder instead of a run")
    args = parser.parse_args(argv)
    if args.legacy:
        legacy_folder(args.target)
    else:
        result = publish_fixture(args.target, screens=args.screens, v2=args.v2)
        print(json.dumps({"generation": result["generation"], "revisions": len(result["manifest"]["revisions"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
