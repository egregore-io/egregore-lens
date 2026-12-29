"""Standalone user-service entrypoint, installed beside the private loop manifests."""
import asyncio
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import threading

# Replaced in each loop's own copy with the job it runs (loop_programs.py).
EMBEDDED_JOB = None

_DURABLE_AGENT_ID_RE = re.compile(r"^(?:a_s_|a_|agt_)[A-Za-z0-9_-]{4,}$")
_NEXUS_CLI_MODULE = None


def _load_nexus_cli_module():
    global _NEXUS_CLI_MODULE
    if _NEXUS_CLI_MODULE is not None:
        return _NEXUS_CLI_MODULE
    try:
        from . import nexus_cli as module
        _NEXUS_CLI_MODULE = module
        return module
    except ImportError:
        pass
    try:
        import nexus_cli as module
        _NEXUS_CLI_MODULE = module
        return module
    except ImportError:
        pass
    for sibling in (
        Path(__file__).with_name("nexus_cli.py"),
        Path(__file__).resolve().parent.parent / "nexus_cli.py",
    ):
        if sibling.is_file():
            spec = importlib.util.spec_from_file_location("nexus_cli", sibling)
            if spec is not None and spec.loader is not None:
                module = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(module)
                _NEXUS_CLI_MODULE = module
                return module
    raise RuntimeError(
        f"Nexus CLI resolver module is missing beside {Path(__file__).name}; cannot select a safe nexus binary."
    )


def _resolve_loop_nexus_cli(home):
    return _load_nexus_cli_module().resolve_nexus_executable(nexus_home=home)


def bus_context(manifest=None):
    previous = (manifest or {}).get("bus") or {}
    home = previous.get("nexus_home") or os.environ.get("NEXUS_HOME") or Path.home() / ".nexus"
    home_abs = str(Path(home).expanduser().absolute())
    cli = previous.get("nexus_cli")
    if not cli or not Path(cli).is_file():
        cli = _resolve_loop_nexus_cli(home_abs)
    return {"nexus_home": home_abs, "nexus_cli": cli}


def loop_environment(manifest=None):
    # Only the selected Nexus home crosses into the loop's own context. The nexus
    # command identifies itself as this loop, from the unit it runs in.
    # Harness credentials and remote connection overrides are session-scoped.
    os_keys = {
        "HOME", "PATH", "USER", "LOGNAME", "LANG", "TZ", "TMPDIR", "TEMP", "TMP",
        "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR",
        "DBUS_SESSION_BUS_ADDRESS", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
        "USERPROFILE", "USERNAME", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH",
        "LENS_DATA_HOME", "EGREGORE_LENS_DATA_HOME",
        "LENS_BUNDLED_NEXUS_DIR", "NEXUS_BIN",
    }
    env = {key: value for key, value in os.environ.items() if key.upper() in os_keys or key.startswith("LC_")}
    context = bus_context(manifest)
    env["NEXUS_HOME"] = context["nexus_home"]
    cli = Path(context["nexus_cli"])
    if cli.is_absolute():
        env["PATH"] = str(cli.parent) + os.pathsep + env.get("PATH", os.defpath)
    return env


def _deliver_via_sdk(manifest, message):
    gateway_url = os.environ.get("NEXUS_GATEWAY_URL", "").strip()
    rest_token = os.environ.get("NEXUS_REST_TOKEN", "").strip()
    if not gateway_url or not rest_token:
        return False
    try:
        from egregore.nexus import Nexus
    except ImportError:
        return False

    source = manifest["source"]
    name = manifest["name"]
    delivery = manifest["delivery"]
    target = manifest.get("target")

    async def _send():
        async with Nexus(url=gateway_url, token=rest_token) as client:
            await client.messaging.publish(source, message, summary=name)
            if delivery == "wake" and target:
                raw = str(target).strip()
                if raw.lower().startswith("thread:"):
                    await client.messaging.post(raw[7:].strip(), message, summary=name)
                else:
                    ident = raw[6:].strip() if raw.lower().startswith("agent:") else raw
                    if _DURABLE_AGENT_ID_RE.fullmatch(ident):
                        await client.messaging.dm_by_id(ident, message, summary=name)
                    else:
                        await client.messaging.dm(ident, message, summary=name)

    asyncio.run(_send())
    return True


def deliver(manifest, message):
    if _deliver_via_sdk(manifest, message):
        return
    source = manifest["source"]
    # A local CLI push speaks to the daemon as this loop. The webhook signing
    # token is only for remote sources and never belongs in a unit or manifest.
    payload = json.dumps({"body": message, "summary": manifest["name"]})
    _nexus(manifest, ["push", source, "--json"], payload)
    if manifest["delivery"] == "wake" and manifest.get("target"):
        _nexus(manifest, ["notify", "--target", manifest["target"], "--source", source, "--stdin"], message)


def _nexus(manifest, args, data):
    subprocess.run([bus_context(manifest)["nexus_cli"], *args], input=data.encode(), check=True,
                   env=loop_environment(manifest),
                   timeout=30, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _resolve_working_dir(manifest):
    raw = manifest.get("working_dir")
    if isinstance(raw, str) and raw.strip():
        candidate = Path(raw.strip()).expanduser()
        if candidate.is_dir():
            return candidate
    return Path.home()


def execute(manifest):
    if manifest["kind"] == "reminder":
        deliver(manifest, manifest["command"])
        return 0
    shell = [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/s", "/c"] if os.name == "nt" else ["/bin/sh", "-c"]
    cwd = _resolve_working_dir(manifest)
    if manifest["kind"] == "script":
        result = subprocess.run([*shell, manifest["command"]], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
                                cwd=cwd, env=loop_environment(manifest))
        outcome = "completed" if result.returncode == 0 else "failed"
        try:
            deliver(manifest, f"{manifest['name']} {outcome}.")
        except Exception:
            if result.returncode == 0:
                raise
        return 0 if result.returncode == 0 else 1
    # Adopted quiet always-on services (e.g. local board servers) run without
    # emitting a bus notification for every stdout log line.
    if manifest.get("adopted_from") and manifest.get("delivery") == "quiet":
        with subprocess.Popen([*shell, manifest["command"]], stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              cwd=cwd, env=loop_environment(manifest)) as child:
            try:
                return child.wait()
            except BaseException:
                child.kill()
                raise
    # Stdout marks an event boundary. The contents may be sensitive.
    with subprocess.Popen([*shell, manifest["command"]], stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          cwd=cwd, env=loop_environment(manifest)) as child:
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
    elif hasattr(os, "killpg") and hasattr(os, "getpgrp") and hasattr(signal, "SIGKILL"):
        os.killpg(os.getpgrp(), signal.SIGKILL)
    else:
        os._exit(1)


if __name__ == "__main__":
    try:
        if sys.argv[-1] == "--parent-pipe":
            threading.Thread(target=stop_on_parent_exit, daemon=True).start()
        if EMBEDDED_JOB is not None:
            manifest = json.loads(EMBEDDED_JOB)
        else:
            with open(sys.argv[1], encoding="utf-8") as handle:
                manifest = json.load(handle)
        os.chdir(_resolve_working_dir(manifest))
        code = execute(manifest)
    except Exception as exc:
        if type(exc).__name__ == "NexusCliError" or isinstance(exc, RuntimeError):
            sys.stderr.write(f"{exc}\n")
        code = 1
    sys.exit(code)
