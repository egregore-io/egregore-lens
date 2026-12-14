"""Read-only suggestions for the optional desktop Projects guide."""

import os
import shutil
from itertools import islice
from pathlib import Path

from lens.schemas.projects import ProjectSetupSuggestions


def discover_project_setup() -> ProjectSetupSuggestions:
    tools = ["claude", "codex", "opencode", "hermes"]
    root = Path.home() / "Projects"
    folders: list[str] = []
    try:
        if not root.is_symlink():
            with os.scandir(root) as entries:
                for entry in islice(entries, 100):
                    if not entry.name.startswith(".") and entry.is_dir(follow_symlinks=False):
                        folders.append(entry.path)
    except OSError:
        # Missing or inaccessible folders don't prevent launcher suggestions.
        pass
    return ProjectSetupSuggestions(
        harnesses=[tool for tool in tools if shutil.which(tool)],
        folders=sorted(folders, key=str.casefold)[:12],
    )
