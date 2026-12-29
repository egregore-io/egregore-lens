"""Read the recording directory chosen by Nexus without creating it."""
from pathlib import Path
import tomllib


def configured_recording_root(home: Path) -> Path | None:
    try:
        with (home / "nexus.toml").open("rb") as settings:
            section = tomllib.load(settings).get("recording", {})
    except FileNotFoundError:
        return None
    if not isinstance(section, dict):
        raise ValueError("Invalid recording settings in nexus.toml")
    if "root" not in section:
        return None
    raw = section["root"]
    if not isinstance(raw, str) or not Path(raw).is_absolute() or ".." in Path(raw).parts:
        raise ValueError("Invalid recording folder in nexus.toml")
    root = Path(raw)
    if root.is_symlink() or not root.is_dir():
        raise ValueError("The configured PACT recording folder is unavailable")
    return root
