"""Install or remove only the Nexus Loops companion package and its optional user units."""
import argparse
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile

PACKAGE = Path(__file__).resolve().parent
MODULES = ("job_facts", "loop_companion", "loop_programs", "nexus_cli", "nexus_loops",
           "nexus_loops_fallback", "nexus_loops_systemd", "nexus_loops_runner",
           "nexus_sdk_jobs", "pending_installs")
SERVICE = "lens-nexus-loops-companion.service"
DROPIN = "70-lens-nexus-loops.conf"
OWNER = "# Installed by the Nexus Loops companion\n"


def put(path, data):
    path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    out = tempfile.NamedTemporaryFile(dir=path.parent, delete=False)
    tmp = Path(out.name)
    try:
        with out:
            out.write(data)
        tmp.replace(path)
    finally:
        tmp.unlink(missing_ok=True)


def systemctl(*argv):
    subprocess.run(["systemctl", "--user", *argv], check=True)


def preflight(root, paths):
    """Check every managed destination before the first file or service change."""
    entries = {root: stat.S_ISDIR}
    for path in paths:
        if not path.is_relative_to(root) or ".." in path.relative_to(root).parts:
            raise SystemExit(f"Destination escapes the installation root: {path}")
        for parent in reversed(path.relative_to(root).parents):
            entries[root / parent] = stat.S_ISDIR
        entries[path] = stat.S_ISREG
    for path, expected_type in entries.items():
        try:
            info = path.lstat()
        except FileNotFoundError:
            continue
        # Windows directory junctions also redirect traversal.
        if (not expected_type(info.st_mode)
                or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
            raise SystemExit(f"Unsafe companion installation path: {path}")


def install(args):
    home = Path.home().resolve()
    dest = home / ".local/share/nexus/loops-companion"
    config = Path(os.environ.get("XDG_CONFIG_HOME", ""))
    if not config.is_absolute():
        config = home / ".config"
    units = config / "systemd/user"
    service = units / SERVICE
    dropin = units / "nexus-daemon.service.d" / DROPIN
    names = ["start.py", "install.py", "loopworker/__init__.py", *[f"loopworker/{name}.py" for name in MODULES]]
    files = [dest / name for name in (*names, "config.json", ".companion-package")]
    preflight(home, files)
    marker = dest / ".companion-package"
    if dest.exists() and (not marker.is_file() or marker.read_bytes() != b"1\n"):
        raise SystemExit("The destination belongs to another installation.")
    if args.systemd or args.remove:
        config_anchor = home if config.is_relative_to(home) else Path(config.anchor)
        preflight(config_anchor, (service, dropin))
    if args.systemd:
        for path in (service, dropin):
            if path.exists() and not path.read_text().startswith(OWNER):
                raise SystemExit("An existing user unit belongs to another installation.")
    if args.remove:
        if args.systemd:
            if service.exists():
                systemctl("stop", SERVICE)
            dropin.unlink(missing_ok=True)
            service.unlink(missing_ok=True)
            systemctl("daemon-reload")
        elif service.exists() or dropin.exists():
            raise SystemExit("Use --systemd --remove to stop and remove the installed user service.")
        for path in files:
            path.unlink(missing_ok=True)
        # Preserve any files placed here by the operator.
        for path in (dest / "loopworker", dest):
            if path.is_dir() and not any(path.iterdir()):
                path.rmdir()
        return

    import sys as _sys
    plugin_root = str(PACKAGE.parent / "lens_nexus_plugin")
    if plugin_root not in _sys.path:
        _sys.path.insert(0, plugin_root)
    from nexus_cli import NexusCliError, resolve_nexus_executable
    try:
        nexus = resolve_nexus_executable()
    except NexusCliError as error:
        raise SystemExit(str(error)) from error
    cli_dir = str(Path(nexus).absolute().parent)
    settings = dict(nexus_bin_dir=cli_dir, nexus_home=os.environ.get("NEXUS_HOME"),
                    state_home=os.environ.get("XDG_STATE_HOME"))
    payload = {"start.py": (PACKAGE / "start.py").read_bytes(), "install.py": Path(__file__).read_bytes(),
               "loopworker/__init__.py": b""}
    for name in MODULES:
        path = PACKAGE.parent / "lens_nexus_plugin" / (name + ".py")
        payload["loopworker/" + path.name] = path.read_bytes()
    put(dest / ".companion-package", b"1\n")
    for name, body in payload.items():
        put(dest / name, body)
    put(dest / "config.json", json.dumps(settings).encode())
    if args.systemd:
        put(service, OWNER.encode() + (PACKAGE / SERVICE).read_bytes())
        put(dropin, OWNER.encode() + (PACKAGE / DROPIN).read_bytes())
        systemctl("daemon-reload")
        active = subprocess.run(["systemctl", "--user", "is-active", "--quiet", "nexus-daemon.service"])
        if active.returncode == 0:
            systemctl("restart", SERVICE)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--systemd", action="store_true", help="install/remove the Nexus daemon user unit drop-in")
    parser.add_argument("--remove", action="store_true", help="roll back this companion installation")
    install(parser.parse_args())
