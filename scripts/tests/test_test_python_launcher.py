"""scripts/test-python and the root conftest guard.

These tests run under the launcher themselves (the root conftest refuses
anything else). Every victim is synthetic: a fake HOME under the pytest temp
dir, seeded with files at the paths Lens and Egregore use by default. Nothing
here reads, writes or cleans the real user's profiles or logs.

They prove that:

* an ordinary pytest run is refused before any Lens or Egregore import, from
  the repository root, src-tauri, src-tauri/src-python, a test directory and an
  absolute-path invocation, with a message naming the launcher;
* the launcher refuses, with no fallback, when the platform, unshare, the
  namespace, the interpreter or the models catalog is not right, and when the
  namespace it is given is not a new one;
* a launched run gets a fresh private sandbox, no network, the invoking
  worktree's Lens source (not the editable install's), and leaves the caller's
  HOME untouched even when the test imports Egregore;
* the sandbox is deleted on success, failure and interrupt, and kept only on
  request;
* LENS_TEST_NETWORK=loopback is the only other network mode: lo comes up in a
  fresh namespace, the process drops back to the caller's uid and gid with no
  capabilities through a nested user namespace, every step is verified before
  Python starts and refuses on failure, nothing outside 127.0.0.0/8 and ::1 is
  reachable, and loopback-marked tests fail any session outside that mode.
"""

from __future__ import annotations

import importlib.util
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest

TREE = Path(__file__).resolve().parents[2]
LAUNCHER = TREE / "scripts" / "test-python"
SRC = TREE / "src-tauri" / "src-python"
SAFE_TARGET = SRC / "lens" / "runtime" / "tests" / "test_package_entrypoint.py"
LAUNCHER_REFUSED = 3
GUARD_REFUSED = 4

# Paths Lens and Egregore write to by default, relative to HOME.
HOME_SENTINELS = (
    ".local/share/egregore-lens/egregore/state/logs/egregore-debug.log",
    ".local/share/egregore-lens/logs/lens.log",
    ".local/share/egregore-lens/state.json",
    ".local/state/egregore/logs/egregore-debug.log",
    ".config/egregore-lens/nexus.json",
    ".cache/egregore/models-dev.json",
)


def _load_guard():
    spec = importlib.util.spec_from_file_location(
        "_test_pytest_sandbox_guard", TREE / "scripts" / "pytest_sandbox_guard.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _fake_home(root: Path) -> Path:
    home = root / "fake-real-home"
    for rel in HOME_SENTINELS:
        path = home / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"synthetic user data: must not change\n")
    return home


def _state(root: Path) -> dict[str, tuple]:
    state = {}
    for dirpath, dirnames, filenames in os.walk(root):
        for name in dirnames + filenames:
            path = Path(dirpath, name)
            st = path.lstat()
            content = path.read_bytes() if path.is_file() and not path.is_symlink() else None
            state[str(path.relative_to(root))] = (st.st_mode, st.st_size, st.st_mtime_ns, st.st_ino, content)
    return state


def _caller_env(home: Path, tmp: Path, **extra: str) -> dict[str, str]:
    """An ordinary caller environment: a HOME, a TMPDIR, a PATH, nothing isolated."""

    env = {
        "HOME": str(home),
        "TMPDIR": str(tmp),
        "PATH": os.pathsep.join([str(Path(sys.executable).parent), "/usr/local/bin", "/usr/bin", "/bin"]),
        "LANG": "C.UTF-8",
        "LENS_TEST_PYTHON": sys.executable,
    }
    env.update(extra)
    return env


def _sandboxes(tmp: Path) -> list[Path]:
    return sorted(tmp.glob("lens-pytest.*"))


def _imported(stderr: str) -> list[str]:
    return [line.rsplit("|", 1)[1].strip() for line in stderr.splitlines() if line.startswith("import time:")]


def _lens_or_egregore(modules: list[str]) -> list[str]:
    return [name for name in modules if name.split(".")[0] in ("lens", "egregore")]


@pytest.fixture
def caller(tmp_path):
    home = _fake_home(tmp_path)
    tmp = tmp_path / "caller-tmp"
    tmp.mkdir()
    return home, tmp


def _launch(args, *, cwd, env, timeout=180):
    return subprocess.run(
        ["/bin/bash", str(LAUNCHER), *args],
        cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def _write_probe(directory: Path, body: str) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    probe = directory / "test_launched_probe.py"
    probe.write_text(body)
    return probe


# --- an ordinary pytest run is refused before any import ---------------------


@pytest.mark.parametrize(
    ("cwd", "target"),
    [
        (TREE, SAFE_TARGET.relative_to(TREE)),
        (TREE / "src-tauri", SAFE_TARGET.relative_to(TREE / "src-tauri")),
        (SRC, SAFE_TARGET.relative_to(SRC)),
        (SAFE_TARGET.parent, Path(SAFE_TARGET.name)),
        (Path("/"), SAFE_TARGET),
        (TREE / "src-tauri", None),  # no arguments: discovery from the cwd
        (TREE, Path("plugins/lens.nexus/lens_nexus_plugin/tests")),
    ],
    ids=["repo-root", "src-tauri", "src-python", "test-dir", "absolute-path", "src-tauri-no-args", "plugin-tests"],
)
def test_plain_pytest_is_refused_before_any_import(caller, cwd, target):
    home, tmp = caller
    before = _state(home)
    # --collect-only: refusal must happen before collection, so nothing would run anyway.
    args = [sys.executable, "-X", "importtime", "-B", "-m", "pytest", "-p", "no:cacheprovider", "-q", "--collect-only"]
    if target is not None:
        args.append(str(target))
    proc = subprocess.run(
        args, cwd=cwd, env=_caller_env(home, tmp), stdin=subprocess.DEVNULL,
        capture_output=True, text=True, timeout=120,
    )

    assert proc.returncode == GUARD_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
    assert "refusing to run Python tests outside the isolated test launcher" in proc.stderr
    assert str(LAUNCHER) in proc.stderr
    assert "writes to the real user data and log directories" in proc.stderr
    assert _lens_or_egregore(_imported(proc.stderr)) == []
    assert _state(home) == before


def test_config_discovery_anchors_every_invocation_at_the_repository_root():
    from _pytest.config.findpaths import load_config_dict_from_file, locate_config

    for invocation, args in [
        (TREE, []),
        (TREE / "src-tauri", []),
        (SRC, []),
        (SRC, [SAFE_TARGET.relative_to(SRC)]),
        (Path("/"), [SAFE_TARGET]),
        (TREE, [TREE / "plugins" / "lens.nexus"]),
    ]:
        rootdir, inifile, _cfg, _ignored = locate_config(invocation, [invocation / a for a in args])
        assert (rootdir, inifile) == (TREE, TREE / "pyproject.toml"), (invocation, args)
    # A pytest table here would stop discovery below the root conftest.
    assert load_config_dict_from_file(TREE / "src-tauri" / "pyproject.toml") is None


# --- the launcher fails closed ----------------------------------------------


def _stub_bin(tmp_path: Path, tools: dict[str, str]) -> Path:
    """A PATH directory of real coreutils plus stub scripts for ``tools``."""

    stub = tmp_path / "stub-bin"
    stub.mkdir()
    for tool in ("readlink", "uname", "mktemp", "rm", "env", "stat", "cat", "dirname"):
        real = Path("/usr/bin") / tool
        if not real.exists():
            real = Path("/bin") / tool
        (stub / tool).symlink_to(real)
    for name, script in tools.items():
        path = stub / name
        if path.is_symlink():
            path.unlink()
        path.write_text("#!/bin/bash\n" + script)
        path.chmod(0o755)
    return stub


@pytest.mark.parametrize(
    ("case", "expect"),
    [
        ("unsupported-platform", "unsupported platform"),
        ("missing-unshare", "unshare"),
        ("namespace-fails", "network namespace"),
        ("namespace-not-new", "did not create a new network namespace"),
        ("missing-interpreter", "interpreter"),
        ("missing-catalog", "models catalog"),
        ("non-json-catalog", "models catalog"),
        ("truncated-catalog", "models catalog"),
    ],
)
def test_launcher_refuses_without_fallback(tmp_path, caller, case, expect):
    home, tmp = caller
    ran = tmp_path / "probe-ran"
    probe = _write_probe(
        tmp_path / "probe",
        f"from pathlib import Path\n\ndef test_ran():\n    Path({str(ran)!r}).write_text('ran')\n",
    )
    env = _caller_env(home, tmp)
    if case == "unsupported-platform":
        env["PATH"] = f"{_stub_bin(tmp_path, {'uname': 'echo Darwin'})}:{env['PATH']}"
    elif case == "missing-unshare":
        env["PATH"] = str(_stub_bin(tmp_path, {}))
    elif case == "namespace-fails":
        env["PATH"] = f"{_stub_bin(tmp_path, {'unshare': 'echo unshare: Operation not permitted >&2; exit 1'})}:{env['PATH']}"
    elif case == "namespace-not-new":
        # Accepts the options but runs the command in the caller's namespace.
        script = 'while [[ "$1" == -* ]]; do shift; done; exec "$@"\n'
        env["PATH"] = f"{_stub_bin(tmp_path, {'unshare': script})}:{env['PATH']}"
    elif case == "missing-interpreter":
        env["LENS_TEST_PYTHON"] = str(tmp_path / "no-such-python")
    else:
        catalog = tmp_path / "models.json"
        if case == "non-json-catalog":
            catalog.write_text("README: this is not a catalog\n")
        elif case == "truncated-catalog":
            catalog.write_text('{"openai": {"models": {')
        env["LENS_TEST_MODELS_PATH"] = str(catalog)
    before = _state(home)

    proc = _launch([str(probe)], cwd=tmp_path, env=env)

    assert proc.returncode == LAUNCHER_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
    assert "test-python: refusing" in proc.stderr and expect in proc.stderr
    assert not ran.exists()  # pytest never started
    assert _state(home) == before
    assert _sandboxes(tmp) == []  # nothing left behind


def _minimal_env() -> dict[str, str]:
    return {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": "/nonexistent"}


@pytest.mark.parametrize("catalog", ["invalid", "undiscoverable"])
def test_catalog_check_runs_no_interpreter_startup_hooks(tmp_path, caller, catalog):
    # A throwaway venv whose site-packages holds a .pth that leaves a witness.
    home, tmp = caller
    venv = tmp_path / "venv"
    subprocess.run(
        [sys.executable, "-m", "venv", "--without-pip", str(venv)],
        check=True, capture_output=True, timeout=120, env=_minimal_env(),
    )
    site_packages = next((venv / "lib").glob("python*/site-packages"))
    witness = tmp_path / "startup-witness"
    (site_packages / "startup_probe.pth").write_text(
        f"import pathlib; pathlib.Path({str(witness)!r}).open('a').write('pth ran\\n')\n"
    )
    # Control: an ordinary start of this interpreter does run the hook (once per
    # site directory: the venv's lib64 -> lib symlink makes that twice).
    subprocess.run([str(venv / "bin" / "python"), "-c", "pass"], check=True, env=_minimal_env(), timeout=60)
    assert witness.read_text().startswith("pth ran\n")
    witness.unlink()

    env = _caller_env(home, tmp, LENS_TEST_PYTHON=str(venv / "bin" / "python"))
    if catalog == "invalid":
        bad = tmp_path / "invalid-models.json"
        bad.write_text("not a models catalog\n")
        env["LENS_TEST_MODELS_PATH"] = str(bad)
    proc = _launch([str(SAFE_TARGET)], cwd=tmp_path, env=env)

    assert not witness.exists()  # no .pth code ran before the catalog was validated
    assert proc.returncode == LAUNCHER_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
    assert ("models catalog" if catalog == "invalid" else "egregore") in proc.stderr
    assert _sandboxes(tmp) == []


# --- catalog discovery on every supported Python, without running site -------

_OLDER_PYTHONS = ("3.11", "3.12", "3.13")
_VALID_CATALOG = json.dumps({"p": {"id": "p", "models": {"m": {"id": "m"}}}})


def _older_python(version: str) -> str | None:
    """An installed interpreter for ``version``: on PATH, in /usr, or a uv install
    beside the running interpreter's own (absolute paths; nothing is installed)."""

    import shutil

    candidates = [shutil.which(f"python{version}"), f"/usr/bin/python{version}", f"/usr/local/bin/python{version}"]
    candidates += sorted(str(p) for p in Path(sys.base_prefix).parent.glob(f"cpython-{version}.*/bin/python{version}"))
    for candidate in candidates:
        if not candidate or not os.access(candidate, os.X_OK):
            continue
        probe = subprocess.run(
            [candidate, "-I", "-S", "-c", "import sys; print('%d.%d' % sys.version_info[:2])"],
            capture_output=True, text=True, timeout=30, env=_minimal_env(),
        )
        if probe.returncode == 0 and probe.stdout.strip() == version:
            return candidate
    return None


_OLDER = {version: _older_python(version) for version in _OLDER_PYTHONS}


def _fake_egregore(root: Path) -> Path:
    snapshot = root / "egregore" / "providers" / "catalog" / "models-snapshot.json"
    snapshot.parent.mkdir(parents=True)
    (root / "egregore" / "__init__.py").write_text("raise RuntimeError('egregore must not be imported here')\n")
    snapshot.write_text(_VALID_CATALOG)
    return snapshot


def _venv_with_witness(tmp_path: Path, interpreter: str) -> tuple[Path, Path, Path]:
    venv = tmp_path / "venv"
    subprocess.run([interpreter, "-m", "venv", "--without-pip", str(venv)],
                   check=True, capture_output=True, timeout=120, env=_minimal_env())
    site_packages = next((venv / "lib").glob("python*/site-packages"))
    witness = tmp_path / "startup-witness"
    (site_packages / "startup_probe.pth").write_text(
        f"import pathlib; pathlib.Path({str(witness)!r}).open('a').write('pth ran\\n')\n"
    )
    subprocess.run([str(venv / "bin" / "python"), "-c", "pass"], check=True, env=_minimal_env(), timeout=60)
    assert witness.read_text().startswith("pth ran\n")  # control: an ordinary start runs it
    witness.unlink()
    return venv, site_packages, witness


def test_at_least_one_older_python_is_exercised():
    assert any(_OLDER.values()), "no Python 3.11, 3.12 or 3.13 runs here; the pre-3.14 controls prove nothing"


@pytest.mark.parametrize("layout", ["pth-path-line", "symlink-in-site-packages"])
@pytest.mark.parametrize("version", _OLDER_PYTHONS)
def test_catalog_check_finds_egregore_in_an_older_python_venv(tmp_path, version, layout):
    interpreter = _OLDER[version]
    if interpreter is None:
        pytest.skip(f"python{version} is not installed on this machine")
    venv, site_packages, witness = _venv_with_witness(tmp_path, interpreter)
    snapshot = _fake_egregore(tmp_path / "egregore-src")
    if layout == "pth-path-line":
        (site_packages / "egregore_src.pth").write_text(f"{tmp_path / 'egregore-src'}\n")
    else:
        (site_packages / "egregore").symlink_to(tmp_path / "egregore-src" / "egregore", target_is_directory=True)

    proc = subprocess.run(
        [str(venv / "bin" / "python"), "-I", "-S", "-B", str(TREE / "scripts" / "pytest_sandbox_guard.py"), "--check-catalog"],
        capture_output=True, text=True, timeout=60, env=_minimal_env(),
    )

    assert not witness.exists()  # no .pth code ran
    assert proc.returncode == 0, proc.stderr
    assert Path(proc.stdout.strip()).resolve() == snapshot.resolve()


@pytest.mark.parametrize("catalog", ["invalid", "undiscoverable"])
@pytest.mark.parametrize("version", _OLDER_PYTHONS)
def test_older_python_catalog_check_runs_no_startup_hooks(tmp_path, caller, version, catalog):
    interpreter = _OLDER[version]
    if interpreter is None:
        pytest.skip(f"python{version} is not installed on this machine")
    home, tmp = caller
    venv, _site, witness = _venv_with_witness(tmp_path, interpreter)
    env = _caller_env(home, tmp, LENS_TEST_PYTHON=str(venv / "bin" / "python"))
    if catalog == "invalid":
        bad = tmp_path / "invalid-models.json"
        bad.write_text("not a models catalog\n")
        env["LENS_TEST_MODELS_PATH"] = str(bad)

    proc = _launch([str(SAFE_TARGET)], cwd=tmp_path, env=env)

    assert not witness.exists()  # no .pth code ran before the catalog was validated
    assert proc.returncode == LAUNCHER_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
    assert ("models catalog" if catalog == "invalid" else "egregore") in proc.stderr
    assert _sandboxes(tmp) == []


def _synthetic_venv(tmp_path: Path, cfg: str) -> tuple[Path, Path]:
    version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    venv = tmp_path / "venv"
    (venv / "bin").mkdir(parents=True)
    (venv / "bin" / "python").write_text("")  # only its location matters; never executed
    (venv / "pyvenv.cfg").write_text(cfg)
    site_packages = venv / "lib" / version / "site-packages"
    site_packages.mkdir(parents=True)
    return venv, site_packages


@pytest.mark.parametrize("system_site", ["false", "true", "absent"])
def test_catalog_discovery_reads_pyvenv_cfg_as_text(tmp_path, system_site):
    guard = _load_guard()
    cfg = "home = /nonexistent/bin\n"
    if system_site != "absent":
        cfg += f"include-system-site-packages = {system_site}\n"
    venv, venv_site = _synthetic_venv(tmp_path, cfg)
    base = tmp_path / "base"
    base_site = base / "lib" / venv_site.parent.name / "site-packages"
    base_site.mkdir(parents=True)

    found = guard._site_package_dirs(executable=str(venv / "bin" / "python"), base_prefixes=(str(base),))

    assert found[0] == venv_site  # the venv's own site-packages first
    # Like site: system site-packages only when the venv says so (true when absent).
    assert (base_site in found) is (system_site != "false")


# CPython's site (3.11-3.14): the value is stripped and lowercased, and only
# "true" enables system site-packages; any other explicit value disables it.
_SYSTEM_SITE_RULE = [
    ("true", True), ("TRUE", True), ("True", True), ("  true  ", True),
    ("false", False), ("FALSE", False), ("yes", False), ("1", False), ("on", False), ("", False),
]


@pytest.mark.parametrize(("value", "enabled"), _SYSTEM_SITE_RULE)
def test_include_system_site_packages_follows_cpythons_rule(tmp_path, value, enabled):
    guard = _load_guard()
    venv, venv_site = _synthetic_venv(tmp_path, f"home = /nonexistent/bin\ninclude-system-site-packages = {value}\n")
    base = tmp_path / "base"
    base_site = base / "lib" / venv_site.parent.name / "site-packages"
    base_site.mkdir(parents=True)

    found = guard._site_package_dirs(executable=str(venv / "bin" / "python"), base_prefixes=(str(base),))

    assert (base_site in found) is enabled


def _base_purelib() -> Path:
    import sysconfig

    return Path(sysconfig.get_path("purelib", vars={"base": sys.base_prefix, "platbase": sys.base_prefix}))


def test_include_system_site_packages_matches_the_running_interpreters_site(tmp_path):
    # Differential: the real interpreter's site decides, the guard must agree.
    guard = _load_guard()
    base_site = _base_purelib()
    assert base_site.is_dir(), "the base install has no site-packages; the comparison would prove nothing"
    venv = tmp_path / "venv"
    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(venv)],
                   check=True, capture_output=True, timeout=120, env=_minimal_env())
    cfg = venv / "pyvenv.cfg"
    original = cfg.read_text()
    probe = (
        "import sys, sysconfig; "
        "base = sysconfig.get_path('purelib', vars={'base': sys.base_prefix, 'platbase': sys.base_prefix}); "
        "print(base in sys.path)"
    )
    for value, _expected in _SYSTEM_SITE_RULE:
        kept = [line for line in original.splitlines() if not line.lower().startswith("include-system-site-packages")]
        cfg.write_text("\n".join(kept + [f"include-system-site-packages = {value}"]) + "\n")
        real = subprocess.run([str(venv / "bin" / "python"), "-I", "-c", probe],
                              check=True, capture_output=True, text=True, timeout=60, env=_minimal_env())
        cpython_enables = real.stdout.strip() == "True"
        ours = base_site in guard._site_package_dirs(executable=str(venv / "bin" / "python"))
        assert ours is cpython_enables, (value, cpython_enables, ours)


def test_catalog_discovery_refuses_a_pyvenv_cfg_without_home(tmp_path):
    guard = _load_guard()
    venv, _site = _synthetic_venv(tmp_path, "include-system-site-packages = false\n")
    with pytest.raises(LookupError, match="home"):
        guard._site_package_dirs(executable=str(venv / "bin" / "python"), base_prefixes=(str(tmp_path / "base"),))


def test_catalog_discovery_outside_a_venv_uses_the_interpreter_install(tmp_path):
    guard = _load_guard()
    base = tmp_path / "install"
    base_site = base / "lib" / f"python{sys.version_info.major}.{sys.version_info.minor}" / "site-packages"
    base_site.mkdir(parents=True)
    (base / "bin").mkdir()
    found = guard._site_package_dirs(executable=str(base / "bin" / "python3"), base_prefixes=(str(base),))
    assert found == [base_site]


# --- the launcher owns pytest's basetemp --------------------------------------

_BASETEMP_PROBE = """
import json, os
from pathlib import Path

def test_owned(tmp_path):
    Path({report!r}).write_text(json.dumps({{
        "tmp_path": str(tmp_path),
        "sandbox": os.environ["LENS_PYTEST_SANDBOX"],
        "pytest_addopts": os.environ.get("PYTEST_ADDOPTS"),
    }}))
"""


def _user_basetemp(tmp_path: Path) -> Path:
    victim = tmp_path / "user-basetemp"
    victim.mkdir()
    (victim / "user-marker.txt").write_text("synthetic user data: must survive\n")
    return victim


@pytest.mark.parametrize("form", ["separate", "equals"])
def test_launcher_refuses_a_caller_basetemp(tmp_path, caller, form):
    home, tmp = caller
    victim = _user_basetemp(tmp_path)
    report = tmp_path / "report.json"
    probe = _write_probe(tmp_path / "probe", _BASETEMP_PROBE.format(report=str(report)))
    flag = ["--basetemp", str(victim)] if form == "separate" else [f"--basetemp={victim}"]
    before = _state(victim)

    proc = _launch([str(probe), *flag], cwd=tmp_path, env=_caller_env(home, tmp))

    assert _state(victim) == before  # zero deletion
    assert proc.returncode == LAUNCHER_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
    assert "--basetemp" in proc.stderr
    assert not report.exists()
    assert _sandboxes(tmp) == []


@pytest.mark.parametrize(
    "route",
    ["override-ini-addopts", "config-file-addopts", "rootdir-ini-addopts", "pytest-addopts-env", "argfile", "conftest-option"],
)
def test_config_routes_cannot_move_basetemp(tmp_path, caller, route):
    home, tmp = caller
    victim = _user_basetemp(tmp_path)
    report = tmp_path / "report.json"
    probe_dir = tmp_path / "probe"
    probe = _write_probe(probe_dir, _BASETEMP_PROBE.format(report=str(report)))
    env = _caller_env(home, tmp)
    args = [str(probe)]
    if route == "override-ini-addopts":
        args += ["-o", f"addopts=--basetemp={victim}"]
    elif route == "config-file-addopts":
        config = tmp_path / "other.ini"
        config.write_text(f"[pytest]\naddopts = --basetemp={victim}\n")
        args += ["-c", str(config)]
    elif route == "rootdir-ini-addopts":
        (probe_dir / "pytest.ini").write_text(f"[pytest]\naddopts = --basetemp={victim}\n")
        args += ["--rootdir", str(probe_dir)]
    elif route == "pytest-addopts-env":
        env["PYTEST_ADDOPTS"] = f"--basetemp={victim}"
    elif route == "argfile":
        argfile = tmp_path / "args.txt"
        argfile.write_text(f"--basetemp={victim}\n")
        args.append(f"@{argfile}")
    elif route == "conftest-option":
        (probe_dir / "conftest.py").write_text(
            f"def pytest_configure(config):\n    config.option.basetemp = {str(victim)!r}\n"
        )
    before = _state(victim)

    proc = _launch(args, cwd=tmp_path, env=env)

    assert _state(victim) == before  # zero deletion, whatever the route
    if proc.returncode == 0:  # the launcher's basetemp stayed in force
        seen = json.loads(report.read_text())
        assert Path(seen["tmp_path"]).is_relative_to(Path(seen["sandbox"]) / "p")
        assert seen["pytest_addopts"] is None
    else:  # or the effective basetemp was checked and the run refused
        assert proc.returncode == GUARD_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
        assert "basetemp" in proc.stdout + proc.stderr
        assert not report.exists()
    assert _sandboxes(tmp) == []


def test_guard_refuses_markers_without_real_isolation(tmp_path, caller):
    # The launcher's markers copied into an ordinary process: same network
    # namespace, real routes, HOME outside the sandbox. Markers are not proof.
    home, tmp = caller
    sandbox = tmp / "lens-pytest.forged"
    sandbox.mkdir(mode=0o700)
    env = _caller_env(
        home, tmp,
        LENS_PYTEST_SANDBOX=str(sandbox),
        LENS_PYTEST_OUTER_NETNS="1",
        PYTHON_DOTENV_DISABLED="1",
    )
    proc = subprocess.run(
        [sys.executable, "-B", "-m", "pytest", "-p", "no:cacheprovider", "-q", str(SAFE_TARGET)],
        cwd=TREE, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=120,
    )

    assert proc.returncode == GUARD_REFUSED
    assert "HOME" in proc.stderr and "not under the sandbox" in proc.stderr


# What a fresh namespace really lists: two kernel reject routes on lo.
_FRESH_IPV6 = (
    "00000000000000000000000000000000 00 00000000000000000000000000000000 00 "
    "00000000000000000000000000000000 ffffffff 00000001 00000000 00200200       lo\n"
) * 2
_HOST_IPV6 = (
    "00000000000000000000000000000000 00 00000000000000000000000000000000 00 "
    "fe800000000000000000000000000001 00000400 00000001 00000000 00450003   wlp1s0\n"
)


def test_guard_network_check_reads_the_namespace_not_a_marker():
    guard = _load_guard()
    host = guard.network_problems_from(
        netns_inode=10, outer_inode=10,
        dev="Inter-|\n face |\n    lo: 0 0\n  eth0: 0 0\n",
        route="Iface\tDestination\tGateway\tFlags\neth0\t00000000\t0101A8C0\t0003\n",
        ipv6_route=_FRESH_IPV6 + _HOST_IPV6,
    )
    assert any("same network namespace" in p for p in host)
    assert any("eth0" in p for p in host)
    assert any("IPv4 route" in p for p in host)
    assert any("1 usable IPv6 route" in p for p in host)
    fresh = guard.network_problems_from(
        netns_inode=11, outer_inode=10, dev="Inter-|\n face |\n    lo: 0 0\n", route="", ipv6_route=_FRESH_IPV6,
    )
    assert fresh == []
    unparseable = guard.network_problems_from(
        netns_inode=11, outer_inode=10, dev="Inter-|\n face |\n    lo: 0 0\n", route="", ipv6_route="garbage\n",
    )
    assert unparseable  # cannot tell, so it counts as a route


def test_guard_catalog_validation_is_strict(tmp_path):
    guard = _load_guard()
    good = tmp_path / "good.json"
    good.write_text(json.dumps({"p": {"id": "p", "models": {"m": {"id": "m"}}}}))
    assert guard.catalog_problems(good) == []
    for name, text in [("readme", "README\n"), ("cut", '{"p": {"models": {'), ("empty", "{}"), ("shape", '{"p": 1}')]:
        path = tmp_path / f"{name}.json"
        path.write_text(text)
        assert guard.catalog_problems(path), name
    assert guard.catalog_problems(tmp_path / "missing.json")


def test_guard_rejects_lens_from_another_tree(tmp_path):
    guard = _load_guard()
    assert guard.lens_file_problems(TREE, str(SRC / "lens" / "__init__.py")) == []
    other = tmp_path / "other-checkout" / "src-tauri" / "src-python" / "lens" / "__init__.py"
    assert guard.lens_file_problems(TREE, str(other))


# --- a launched run ----------------------------------------------------------


@pytest.mark.parametrize(
    ("cwd", "target"),
    [
        (TREE, SAFE_TARGET.relative_to(TREE)),
        (TREE / "src-tauri", SAFE_TARGET.relative_to(TREE / "src-tauri")),
        (SRC, SAFE_TARGET.relative_to(SRC)),
        (SAFE_TARGET.parent, Path(SAFE_TARGET.name)),
        (Path("/"), SAFE_TARGET),
    ],
    ids=["repo-root", "src-tauri", "src-python", "test-dir", "absolute-path"],
)
def test_launcher_runs_tree_tests_from_any_cwd(caller, cwd, target):
    home, tmp = caller
    before = _state(home)
    proc = _launch([str(target), "-q"], cwd=cwd, env=_caller_env(home, tmp))

    assert proc.returncode == 0, proc.stdout[-3000:] + proc.stderr[-3000:]
    assert "1 passed" in proc.stdout
    assert _state(home) == before
    assert _sandboxes(tmp) == []


def test_launched_run_is_isolated_and_uses_this_worktrees_source(tmp_path, caller):
    home, tmp = caller
    report = tmp_path / "report.json"
    decoy = tmp_path / "decoy"
    (decoy / "lens").mkdir(parents=True)
    (decoy / "lens" / "__init__.py").write_text("raise RuntimeError('decoy lens imported')\n")
    probe = _write_probe(
        tmp_path / "probe",
        f"""
import errno, json, os, socket, sys
from pathlib import Path

def test_inside_the_sandbox(tmp_path):
    import lens
    import egregore  # import-time writes (debug log) must land in the sandbox
    try:
        socket.create_connection(("1.1.1.1", 443), timeout=2).close()
        network = "reachable"
    except OSError as err:
        network = errno.errorcode.get(err.errno, str(err.errno))
    Path({str(report)!r}).write_text(json.dumps({{
        "home": os.environ["HOME"],
        "sandbox": os.environ["LENS_PYTEST_SANDBOX"],
        "lens": lens.__file__,
        "cwd": os.getcwd(),
        "network": network,
        "debug_log": os.environ["EGREGORE_DEBUG_LOG"],
        "debug_log_exists": Path(os.environ["EGREGORE_DEBUG_LOG"]).is_file(),
        "pythonpath_decoy": "decoy" in os.environ.get("PYTHONPATH", ""),
        "tmp_path": str(tmp_path),
    }}))
""",
    )
    before = _state(home)

    # The caller's cwd holds a decoy `lens` package and its PYTHONPATH points
    # at it; neither may win over this worktree's source.
    proc = _launch([str(probe), "-q"], cwd=decoy, env=_caller_env(home, tmp, PYTHONPATH=str(decoy)))

    assert proc.returncode == 0, proc.stdout[-3000:] + proc.stderr[-3000:]
    seen = json.loads(report.read_text())
    sandbox = Path(seen["sandbox"])
    assert sandbox.parent == tmp and sandbox.name.startswith("lens-pytest.")
    assert Path(seen["home"]).is_relative_to(sandbox)
    assert Path(seen["lens"]) == SRC / "lens" / "__init__.py"  # not the editable install's tree
    assert Path(seen["cwd"]) == decoy  # caller's cwd preserved for path semantics
    assert seen["network"] in ("ENETUNREACH", "EHOSTUNREACH", "ENETDOWN")
    assert Path(seen["debug_log"]).is_relative_to(sandbox) and seen["debug_log_exists"]
    assert seen["pythonpath_decoy"] is False
    assert Path(seen["tmp_path"]).is_relative_to(sandbox / "p")  # short, for AF_UNIX sockets
    assert _state(home) == before
    assert _sandboxes(tmp) == []  # deleted on exit


def test_sandbox_is_deleted_when_tests_fail(tmp_path, caller):
    home, tmp = caller
    probe = _write_probe(tmp_path / "probe", "def test_fails():\n    assert False\n")
    proc = _launch([str(probe), "-q"], cwd=tmp_path, env=_caller_env(home, tmp))
    assert proc.returncode == 1
    assert _sandboxes(tmp) == []


@pytest.mark.parametrize("sig", [signal.SIGINT, signal.SIGTERM, signal.SIGHUP], ids=["INT", "TERM", "HUP"])
def test_sandbox_is_deleted_on_interrupt(tmp_path, caller, sig):
    home, tmp = caller
    started = tmp_path / "started"
    probe = _write_probe(
        tmp_path / "probe",
        "import os, time\nfrom pathlib import Path\n\n"
        f"def test_waits():\n    Path({str(started)!r}).write_text(os.environ['LENS_PYTEST_SANDBOX'])\n"
        "    time.sleep(60)\n",
    )
    proc = subprocess.Popen(
        ["/bin/bash", str(LAUNCHER), str(probe), "-q"],
        cwd=tmp_path, env=_caller_env(home, tmp), stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
    )
    try:
        deadline = time.monotonic() + 60
        while not started.exists():
            assert proc.poll() is None and time.monotonic() < deadline, "probe never started"
            time.sleep(0.1)
        sandbox = Path(started.read_text())
        assert sandbox.is_dir()
        os.killpg(proc.pid, sig)  # Ctrl-C, a hangup or a TERM delivered to the group
        proc.wait(timeout=60)
    finally:
        if proc.poll() is None:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
    assert proc.returncode != 0
    assert not sandbox.exists()
    assert _sandboxes(tmp) == []


def test_sandbox_is_kept_only_on_request(tmp_path, caller):
    home, tmp = caller
    probe = _write_probe(tmp_path / "probe", "def test_ok():\n    pass\n")
    proc = _launch([str(probe), "-q"], cwd=tmp_path, env=_caller_env(home, tmp, LENS_TEST_KEEP_SANDBOX="1"))
    try:
        assert proc.returncode == 0
        kept = _sandboxes(tmp)
        assert len(kept) == 1 and f"kept sandbox {kept[0]}" in proc.stderr
    finally:
        for path in _sandboxes(tmp):
            subprocess.run(["rm", "-rf", "--", str(path)], check=True)


# --- LENS_TEST_NETWORK=loopback ----------------------------------------------

_REAL_UNSHARE = "/usr/bin/unshare"
_REAL_IP = "/usr/bin/ip"
_MEASURED = "test-python: loopback namespace:"


def _loopback_env(home: Path, tmp: Path, **extra: str) -> dict[str, str]:
    return _caller_env(home, tmp, LENS_TEST_NETWORK="loopback", **extra)


def _stub_path(tmp_path: Path, scripts: dict[str, str], *, links: tuple[str, ...] = ()) -> Path:
    """A directory of bash stubs (each wrapping the real tool) plus real-tool symlinks."""

    stub = tmp_path / "stub-tools"
    stub.mkdir()
    for tool in links:
        (stub / tool).symlink_to(Path("/usr/bin") / tool)
    for name, body in scripts.items():
        (stub / name).write_text("#!/bin/bash\nset -euo pipefail\n" + body)
        (stub / name).chmod(0o755)
    return stub


# Each wraps the real unshare or ip and breaks exactly one setup or drop step.
_REWRITE_MAPPING = """
args=()
for a in "$@"; do
  case $a in
    {cases}
    *) args+=("$a");;
  esac
done
exec {real} "${{args[@]}}"
"""
_FAILURE_STUBS = {
    "no-root-mapping": ("unshare", f"""
for a in "$@"; do [[ $a == --map-root-user ]] && {{ echo "unshare: write failed /proc/self/uid_map: Operation not permitted" >&2; exit 1; }}; done
exec {_REAL_UNSHARE} "$@"
""", "root of a user and network namespace"),
    "nested-mapping-fails": ("unshare", f"""
for a in "$@"; do [[ $a == --map-user=* ]] && {{ echo "unshare: write failed /proc/self/uid_map: Operation not permitted" >&2; exit 1; }}; done
exec {_REAL_UNSHARE} "$@"
""", "nested user namespace"),
    "capability-remains": ("unshare", _REWRITE_MAPPING.format(
        real=_REAL_UNSHARE, cases='--map-user=*) args=(--map-root-user "${args[@]}");; --map-group=*) ;;'), "capabilit"),
    "uid-mismatch": ("unshare", _REWRITE_MAPPING.format(
        real=_REAL_UNSHARE, cases='--map-user=*) args+=("--map-user=$(( ${a#--map-user=} + 1 ))");;'), "uid"),
    "gid-mismatch": ("unshare", _REWRITE_MAPPING.format(
        real=_REAL_UNSHARE, cases='--map-group=*) args+=("--map-group=$(( ${a#--map-group=} + 1 ))");;'), "gid"),
    "lo-fails": ("ip", f"""
[[ "$*" == "link set lo up" ]] && {{ echo "RTNETLINK answers: Operation not permitted" >&2; exit 2; }}
exec {_REAL_IP} "$@"
""", "bring lo up"),
    "extra-interface": ("ip", f"""
if [[ "$*" == "link set lo up" ]]; then {_REAL_IP} link set lo up; exec {_REAL_IP} link add d0 type dummy; fi
exec {_REAL_IP} "$@"
""", "d0"),
    "default-route": ("ip", f"""
if [[ "$*" == "link set lo up" ]]; then {_REAL_IP} link set lo up; exec {_REAL_IP} route add default dev lo; fi
exec {_REAL_IP} "$@"
""", "default"),
}


@pytest.mark.parametrize("value", ["", "none", "host", "LOOPBACK", "loopback "])
def test_launcher_refuses_any_other_network_mode(tmp_path, caller, value):
    home, tmp = caller
    ran = tmp_path / "probe-ran"
    probe = _write_probe(tmp_path / "probe", f"from pathlib import Path\n\ndef test_ran():\n    Path({str(ran)!r}).write_text('ran')\n")
    proc = _launch([str(probe)], cwd=tmp_path, env=_caller_env(home, tmp, LENS_TEST_NETWORK=value))
    assert proc.returncode == LAUNCHER_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
    assert "LENS_TEST_NETWORK" in proc.stderr
    assert not ran.exists()
    assert _sandboxes(tmp) == []


_LOOPBACK_PROBE = """
import errno, json, os, socket
from pathlib import Path
import pytest

@pytest.mark.loopback
def test_loopback_only(tmp_path):
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen(1)
    client = socket.create_connection(server.getsockname(), timeout=5)
    conn, _ = server.accept()
    conn.sendall(b"ok")
    local = client.recv(2).decode()
    try:
        socket.create_connection(("1.1.1.1", 443), timeout=2).close()
        external = "reachable"
    except OSError as err:
        external = errno.errorcode.get(err.errno, str(err.errno))
    status = dict(line.split(":", 1) for line in Path("/proc/self/status").read_text().splitlines() if ":" in line)
    Path({report!r}).write_text(json.dumps({{
        "local": local,
        "external": external,
        "uid": status["Uid"].split(),
        "gid": status["Gid"].split(),
        "caps": {{k: status[k].strip() for k in ("CapInh", "CapPrm", "CapEff", "CapAmb")}},
        "netns": os.stat("/proc/self/ns/net").st_ino,
        "home": os.environ["HOME"],
        "sandbox": os.environ["LENS_PYTEST_SANDBOX"],
        "tmp_path": str(tmp_path),
    }}))
"""


def test_loopback_mode_has_only_loopback_and_the_callers_identity(tmp_path, caller):
    home, tmp = caller
    report = tmp_path / "report.json"
    probe = _write_probe(tmp_path / "probe", _LOOPBACK_PROBE.format(report=str(report)))
    before = _state(home)

    proc = _launch([str(probe), "-q", "-p", "no:warnings"], cwd=tmp_path, env=_loopback_env(home, tmp))

    assert proc.returncode == 0, proc.stdout[-3000:] + proc.stderr[-3000:]
    seen = json.loads(report.read_text())
    assert seen["local"] == "ok"  # loopback works
    assert seen["external"] in ("ENETUNREACH", "EHOSTUNREACH", "ENETDOWN")  # nothing else does
    assert seen["uid"] == [str(os.getuid())] * 4 and seen["gid"] == [str(os.getgid())] * 4
    assert set(seen["caps"].values()) == {"0000000000000000"}
    assert seen["netns"] != os.stat("/proc/self/ns/net").st_ino
    sandbox = Path(seen["sandbox"])
    assert Path(seen["home"]).is_relative_to(sandbox) and Path(seen["tmp_path"]).is_relative_to(sandbox / "p")
    measured = [line for line in proc.stderr.splitlines() if line.startswith(_MEASURED)]
    assert len(measured) == 1  # printed once, from inside, before Python started
    for item in (f"uid={os.getuid()}", f"gid={os.getgid()}", "CapInh=0", "CapPrm=0", "CapEff=0", "CapAmb=0",
                 "interfaces=lo<", "UP"):
        assert item in measured[0], (item, measured[0])
    assert _state(home) == before
    assert _sandboxes(tmp) == []


@pytest.mark.parametrize("case", list(_FAILURE_STUBS) + ["missing-ip"])
def test_every_loopback_setup_and_drop_step_refuses_on_failure(tmp_path, caller, case):
    home, tmp = caller
    ran = tmp_path / "probe-ran"
    probe = _write_probe(tmp_path / "probe", f"from pathlib import Path\n\ndef test_ran():\n    Path({str(ran)!r}).write_text('ran')\n")
    env = _loopback_env(home, tmp)
    if case == "missing-ip":
        tools = ("readlink", "uname", "mktemp", "rm", "env", "stat", "cat", "dirname", "id", "unshare")
        env["PATH"] = str(_stub_path(tmp_path, {}, links=tools))
        expect = "'ip'"
    else:
        tool, body, expect = _FAILURE_STUBS[case]
        env["PATH"] = f"{_stub_path(tmp_path, {tool: body})}:{env['PATH']}"
    before = _state(home)

    proc = _launch([str(probe)], cwd=tmp_path, env=env)

    assert proc.returncode == LAUNCHER_REFUSED, proc.stdout[-2000:] + proc.stderr[-3000:]
    assert "test-python: refusing" in proc.stderr and expect in proc.stderr, proc.stderr[-3000:]
    assert not any(line.startswith(_MEASURED) for line in proc.stderr.splitlines())
    assert not ran.exists()  # Python never started
    assert _state(home) == before
    assert _sandboxes(tmp) == []


def test_marked_tests_outside_loopback_mode_fail_the_session(tmp_path, caller):
    home, tmp = caller
    ran = tmp_path / "ran"
    probe = _write_probe(tmp_path / "probe", (
        "import pytest\nfrom pathlib import Path\n\n"
        f"@pytest.mark.loopback\ndef test_marked():\n    Path({str(ran)!r}).write_text('marked')\n\n"
        "def test_plain():\n    pass\n"
    ))
    refused = _launch([str(probe), "-q", "-p", "no:warnings"], cwd=tmp_path, env=_caller_env(home, tmp))
    assert refused.returncode == GUARD_REFUSED, refused.stdout[-2000:] + refused.stderr[-3000:]
    assert "loopback" in refused.stdout + refused.stderr
    assert not ran.exists()

    deselected = _launch([str(probe), "-q", "-p", "no:warnings", "-m", "not loopback"], cwd=tmp_path, env=_caller_env(home, tmp))
    assert deselected.returncode == 0, deselected.stdout[-2000:] + deselected.stderr[-3000:]
    assert "1 passed, 1 deselected" in deselected.stdout
    assert not ran.exists()
    assert _sandboxes(tmp) == []


def test_unmarked_tests_in_loopback_mode_keep_every_sandbox_rule(tmp_path, caller):
    home, tmp = caller
    report = tmp_path / "report.json"
    probe = _write_probe(tmp_path / "probe", f"""
import json, os
from pathlib import Path

def test_plain(tmp_path):
    Path({str(report)!r}).write_text(json.dumps({{k: os.environ.get(k) for k in (
        "HOME", "TMPDIR", "LENS_DATA_HOME", "EGREGORE_DEBUG_LOG", "PYTHON_DOTENV_DISABLED",
        "EGREGORE_MODELS_URL", "LENS_PYTEST_SANDBOX", "PYTEST_ADDOPTS")}} | {{"tmp_path": str(tmp_path)}}))
""")
    proc = _launch([str(probe), "-q"], cwd=tmp_path, env=_loopback_env(home, tmp, PYTEST_ADDOPTS="-p no:randomly"))
    assert proc.returncode == 0, proc.stdout[-2000:] + proc.stderr[-3000:]
    seen = json.loads(report.read_text())
    sandbox = Path(seen["LENS_PYTEST_SANDBOX"])
    for key in ("HOME", "TMPDIR", "LENS_DATA_HOME", "EGREGORE_DEBUG_LOG"):
        assert Path(seen[key]).is_relative_to(sandbox), key
    assert Path(seen["tmp_path"]).is_relative_to(sandbox / "p")
    assert seen["PYTHON_DOTENV_DISABLED"] == "1" and seen["PYTEST_ADDOPTS"] is None
    assert seen["EGREGORE_MODELS_URL"] == "http://127.0.0.1:9"

    victim = _user_basetemp(tmp_path)
    before = _state(victim)
    refused = _launch([str(probe), "--basetemp", str(victim)], cwd=tmp_path, env=_loopback_env(home, tmp))
    assert refused.returncode == LAUNCHER_REFUSED and _state(victim) == before


_LOOPBACK_DEV = "Inter-|\n face |\n    lo: 0 0\n"
_LOOPBACK_IPV6 = _FRESH_IPV6 + (
    "00000000000000000000000000000001 80 00000000000000000000000000000000 00 "
    "00000000000000000000000000000000 00000000 00000002 00000000 80200001       lo\n"
)
_ROUTE_HEADER = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n"


def test_guard_loopback_check_accepts_only_loopback():
    guard = _load_guard()

    def check(**overrides):
        args = dict(netns_inode=11, outer_inode=10, dev=_LOOPBACK_DEV, route=_ROUTE_HEADER,
                    ipv6_route=_LOOPBACK_IPV6, mode="loopback", lo_up=True)
        args.update(overrides)
        return guard.network_problems_from(**args)

    assert check() == []
    assert any("lo is down" in p for p in check(lo_up=False))
    assert any("d0" in p for p in check(dev=_LOOPBACK_DEV + "    d0: 0 0\n"))
    assert any("IPv4 route" in p for p in check(route=_ROUTE_HEADER + "lo\t00000000\t00000000\t0001\t0\t0\t0\t00000000\n"))
    assert any("IPv6 route" in p for p in check(ipv6_route=_LOOPBACK_IPV6 + _HOST_IPV6))
    assert any("same network namespace" in p for p in check(netns_inode=10))
    # The default mode is unchanged: with lo up its ::1 route counts as a route.
    assert any("IPv6 route" in p for p in check(mode="none"))


def test_guard_identity_check_reads_proc_status():
    guard = _load_guard()
    status = (
        "Uid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\n"
        "CapInh:\t0000000000000000\nCapPrm:\t0000000000000000\nCapEff:\t0000000000000000\n"
        "CapBnd:\t000001ffffffffff\nCapAmb:\t0000000000000000\n"
    )
    assert guard.identity_problems_from(status, uid=1000, gid=1000) == []
    assert any("CapEff" in p for p in guard.identity_problems_from(status.replace("CapEff:\t0000000000000000", "CapEff:\t000001ffffffffff"), uid=1000, gid=1000))
    assert any("CapAmb" in p for p in guard.identity_problems_from(status.replace("CapAmb:\t0000000000000000", "CapAmb:\t0000000000001000"), uid=1000, gid=1000))
    assert any("uid" in p for p in guard.identity_problems_from(status, uid=1001, gid=1000))
    assert any("gid" in p for p in guard.identity_problems_from(status, uid=1000, gid=1001))


@pytest.mark.parametrize("fault", ["default-route", "extra-interface"])
def test_guard_measures_a_real_namespace_not_a_marker(tmp_path, fault):
    # A real user+net namespace with lo up plus one fault, and the launcher's
    # loopback markers: the guard's own /proc and ioctl measurement refuses it.
    add = "route add default dev lo" if fault == "default-route" else "link add d0 type dummy"
    script = (
        "import importlib.util, json, sys;"
        f"spec = importlib.util.spec_from_file_location('g', {str(TREE / 'scripts' / 'pytest_sandbox_guard.py')!r});"
        "g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g);"
        "print(json.dumps(g.network_problems({'LENS_PYTEST_NETWORK_MODE': 'loopback', 'LENS_PYTEST_OUTER_NETNS': sys.argv[1]})))"
    )
    outer = str(os.stat("/proc/self/ns/net").st_ino)
    proc = subprocess.run(
        [_REAL_UNSHARE, "--user", "--net", "--map-root-user", "/bin/bash", "-c",
         f'{_REAL_IP} link set lo up && {_REAL_IP} {add} && exec "$@"', "fault",
         sys.executable, "-I", "-S", "-c", script, outer],
        capture_output=True, text=True, timeout=60, env=_minimal_env(),
    )
    assert proc.returncode == 0, proc.stderr
    problems = json.loads(proc.stdout)
    assert problems and any(("IPv4 route" if fault == "default-route" else "d0") in p for p in problems), problems
