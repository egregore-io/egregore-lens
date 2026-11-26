"""Install or remove only the Nexus Loops companion package and its optional user units."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

PACKAGE = Path(__file__).resolve().parent
MODULES = ("loop_companion", "nexus_loops", "nexus_loops_fallback", "nexus_loops_systemd",
           "nexus_loops_runner")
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


def install(args):
    home = Path.home()
    dest = home / ".local/share/nexus/loops-companion"
    config = Path(os.environ.get("XDG_CONFIG_HOME") or home / ".config")
    units = config / "systemd/user"
    service = units / SERVICE
    dropin = units / "nexus-daemon.service.d" / DROPIN
    if dest.is_symlink() or (dest.exists() and not (dest / ".companion-package").is_file()):
        raise SystemExit("The destination belongs to another installation.")
    if args.systemd:
        for path in (service, dropin):
            if path.is_symlink() or (path.exists() and not path.read_text().startswith(OWNER)):
                raise SystemExit("An existing user unit belongs to another installation.")
    names = ["start.py", "install.py", "loopworker/__init__.py", *[f"loopworker/{name}.py" for name in MODULES]]
    if args.remove:
        if args.systemd:
            if service.exists():
                systemctl("stop", SERVICE)
            dropin.unlink(missing_ok=True)
            service.unlink(missing_ok=True)
            systemctl("daemon-reload")
        elif service.exists() or dropin.exists():
            raise SystemExit("Use --systemd --remove to stop and remove the installed user service.")
        for name in (*names, "config.json", ".companion-package"):
            (dest / name).unlink(missing_ok=True)
        # Preserve any files placed here by the operator.
        for path in (dest / "loopworker", dest):
            if path.is_dir() and not any(path.iterdir()):
                path.rmdir()
        return

    nexus = shutil.which("nexus")
    if not nexus:
        raise SystemExit("Install Nexus and put its CLI on PATH first.")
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
