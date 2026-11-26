"""Standalone user-service entrypoint, installed beside the private loop manifests."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import threading


def bus_context(manifest=None):
    previous = (manifest or {}).get("bus") or {}
    home = previous.get("nexus_home") or os.environ.get("NEXUS_HOME") or Path.home() / ".nexus"
    cli = previous.get("nexus_cli")
    if not cli or not Path(cli).is_file():
        cli = shutil.which("nexus") or cli or "nexus"
    return {"nexus_home": str(Path(home).expanduser().absolute()), "nexus_cli": cli}


def operator_environment(manifest=None):
    # Only the selected Nexus home crosses into the local operator's context.
    # Harness credentials and remote connection overrides are session-scoped.
    os_keys = {
        "HOME", "PATH", "USER", "LOGNAME", "LANG", "TZ", "TMPDIR", "TEMP", "TMP",
        "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
        "USERPROFILE", "USERNAME", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
    }
    env = {key: value for key, value in os.environ.items() if key.upper() in os_keys or key.startswith("LC_")}
    context = bus_context(manifest)
    env["NEXUS_HOME"] = context["nexus_home"]
    cli = Path(context["nexus_cli"])
    if cli.is_absolute():
        env["PATH"] = str(cli.parent) + os.pathsep + env.get("PATH", os.defpath)
    return env


def deliver(manifest, message):
    source = manifest["source"]
    # A local CLI push uses the operator's Nexus socket. The webhook signing
    # token is only for remote sources and never belongs in a unit or manifest.
    payload = json.dumps({"body": message, "summary": manifest["name"]})
    _nexus(manifest, ["push", source, "--json"], payload)
    if manifest["delivery"] == "wake":
        _nexus(manifest, ["notify", "--target", manifest["target"], "--source", source, "--stdin"], message)


def _nexus(manifest, args, data):
    subprocess.run([bus_context(manifest)["nexus_cli"], *args], input=data.encode(), check=True,
                   env=operator_environment(manifest),
                   timeout=30, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def execute(manifest):
    if manifest["kind"] == "reminder":
        deliver(manifest, manifest["command"])
        return 0
    shell = [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/s", "/c"] if os.name == "nt" else ["/bin/sh", "-c"]
    if manifest["kind"] == "script":
        result = subprocess.run([*shell, manifest["command"]], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, env=operator_environment(manifest))
        outcome = "completed" if result.returncode == 0 else "failed"
        deliver(manifest, f"{manifest['name']} {outcome}.")
        return 0 if result.returncode == 0 else 1
    # Stdout marks an event boundary. The contents may be sensitive.
    with subprocess.Popen([*shell, manifest["command"]], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=operator_environment(manifest)) as child:
        try:
            while chunk := child.stdout.readline(8192):
                if chunk.endswith(b"\n"):
                    deliver(manifest, f"{manifest['name']} detected a change.")
        except BaseException:
            child.kill()
            raise
        return child.wait()


def stop_on_parent_exit():
    # The daemon companion keeps the sole write end open. EOF also occurs
    # after an abrupt crash, when its own shutdown handlers cannot run.
    while os.read(0, 1):
        pass
    if os.name == "nt":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(os.getpid())],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        os.killpg(os.getpgrp(), signal.SIGKILL)


if __name__ == "__main__":
    try:
        if sys.argv[2:] == ["--parent-pipe"]:
            threading.Thread(target=stop_on_parent_exit, daemon=True).start()
        os.chdir(Path.home())
        with open(sys.argv[1], encoding="utf-8") as handle:
            code = execute(json.load(handle))
    except Exception:
        code = 1
    sys.exit(code)
