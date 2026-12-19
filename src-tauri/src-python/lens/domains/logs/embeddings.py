from __future__ import annotations

import atexit
import importlib.util
import json
import logging
import os
from pathlib import Path
import select
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
from typing import Callable, Protocol

logger = logging.getLogger(__name__)

BGE_SMALL_MODEL_NAME = "Qdrant/bge-small-en-v1.5-onnx-Q"
BGE_SMALL_CACHE_SUBDIR = "models--Qdrant--bge-small-en-v1.5-onnx-Q"
BGE_SMALL_DIMENSIONS = 384
DEFAULT_OPENAI_EMBEDDING_URL = "https://api.openai.com/v1/embeddings"
_EMBED_BATCH_SIZE = 8
_MAX_EMBED_BATCH_SIZE = 32
_DEFAULT_WORKER_TIMEOUT_S = 30.0
_DEFAULT_WORKER_STARTUP_TIMEOUT_S = 45.0
_DEFAULT_WORKER_IDLE_SHUTDOWN_S = 15.0
_WORKER_SCRIPT = Path(__file__).with_name("onnx_embed_worker.py")


def _embed_batch_size() -> int:
    raw = os.getenv("LENS_LOG_EMBEDDING_BATCH_SIZE", "").strip()
    if not raw:
        return _EMBED_BATCH_SIZE
    try:
        parsed = int(raw)
    except ValueError:
        return _EMBED_BATCH_SIZE
    return max(1, min(_MAX_EMBED_BATCH_SIZE, parsed))


def _worker_idle_shutdown_s() -> float:
    raw = os.getenv("LENS_LOG_EMBEDDING_IDLE_SHUTDOWN_S", "").strip()
    if not raw:
        return _DEFAULT_WORKER_IDLE_SHUTDOWN_S
    try:
        parsed = float(raw)
    except ValueError:
        return _DEFAULT_WORKER_IDLE_SHUTDOWN_S
    return max(0.0, parsed)


def _worker_subprocess_env() -> dict[str, str]:
    env = dict(os.environ)
    env.setdefault("OMP_NUM_THREADS", "1")
    env.setdefault("OPENBLAS_NUM_THREADS", "1")
    env.setdefault("MKL_NUM_THREADS", "1")
    env.setdefault("VECLIB_MAXIMUM_THREADS", "1")
    env.setdefault("NUMEXPR_NUM_THREADS", "1")
    env.setdefault("TOKENIZERS_PARALLELISM", "false")
    env.setdefault("LENS_LOG_EMBEDDING_THREADS", "1")
    env.setdefault("MALLOC_ARENA_MAX", "2")
    env.setdefault("MALLOC_MMAP_THRESHOLD_", "131072")
    return env


def _worker_timeout_s(env_name: str, default: float) -> float:
    raw = os.getenv(env_name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return max(0.5, value)


def _readline_with_timeout(stream, timeout_s: float) -> str:
    """Read one newline-terminated line from a subprocess pipe with a hard deadline."""
    fd = stream.fileno()
    deadline = time.monotonic() + timeout_s
    chunks: list[bytes] = []
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"local ONNX worker timed out after {timeout_s:g}s")
        readable, _, _ = select.select([fd], [], [], remaining)
        if not readable:
            raise TimeoutError(f"local ONNX worker timed out after {timeout_s:g}s")
        chunk = os.read(fd, 1)
        if not chunk:
            break
        chunks.append(chunk)
        if chunk == b"\n":
            break
    return b"".join(chunks).decode("utf-8", errors="replace")


class EmbeddingProvider(Protocol):
    model: str
    dimensions: int

    def available_reason(self) -> str | None:
        ...

    def embed(self, texts: list[str]) -> list[list[float]]:
        ...


class DisabledEmbeddingProvider:
    model = ""
    dimensions = BGE_SMALL_DIMENSIONS

    def __init__(self, reason: str = "embedding provider is not configured") -> None:
        self._reason = reason

    def available_reason(self) -> str:
        return self._reason

    def embed(self, texts: list[str]) -> list[list[float]]:
        raise RuntimeError(self._reason)


def _is_valid_onnx_snapshot(path: Path) -> bool:
    return (
        path.is_dir()
        and (path / "model_optimized.onnx").is_file()
        and (path / "tokenizer.json").is_file()
    )


def resolve_cached_bge_small_snapshot(model_dir: Path | None = None) -> Path | None:
    """Locate cached local Qdrant/bge-small-en-v1.5-onnx-Q ONNX model snapshot."""
    candidates: list[Path] = []
    if model_dir is not None:
        candidates.append(model_dir)
    for env_key in ("LENS_TICKET_SEARCH_MODEL_DIR", "LENS_LOG_EMBEDDING_MODEL_DIR"):
        env_dir = os.getenv(env_key, "").strip()
        if env_dir:
            candidates.append(Path(env_dir).expanduser())
    candidates.append(Path.home() / ".cache" / "lens" / "models")
    pact_cache = os.getenv("PACT_VECTOR_SEARCH_MODEL_CACHE", "").strip()
    if pact_cache:
        candidates.append(Path(pact_cache).expanduser())
    candidates.append(Path.home() / ".cache" / "pact-vector-search" / "models")

    for root in candidates:
        if _is_valid_onnx_snapshot(root):
            return root
        repo_dir = root if root.name == BGE_SMALL_CACHE_SUBDIR else root / BGE_SMALL_CACHE_SUBDIR
        if _is_valid_onnx_snapshot(repo_dir):
            return repo_dir
        snapshots_dir = repo_dir / "snapshots"
        if not snapshots_dir.is_dir():
            continue
        ref_main = repo_dir / "refs" / "main"
        if ref_main.is_file():
            try:
                rev = ref_main.read_text(encoding="utf-8").strip()
            except OSError:
                rev = ""
            if rev and _is_valid_onnx_snapshot(snapshots_dir / rev):
                return snapshots_dir / rev
        for child in sorted(snapshots_dir.iterdir(), reverse=True):
            if _is_valid_onnx_snapshot(child):
                return child
    return None


def _in_process_onnx_available() -> bool:
    return (
        importlib.util.find_spec("onnxruntime") is not None
        and importlib.util.find_spec("tokenizers") is not None
        and importlib.util.find_spec("numpy") is not None
    )


_PYTHON_PROBE_CACHE: dict[str, bool] = {}
_PYTHON_PROBE_LOCK = threading.Lock()


def _probe_python_has_onnx(python_bin: str) -> bool:
    with _PYTHON_PROBE_LOCK:
        cached = _PYTHON_PROBE_CACHE.get(python_bin)
        if cached is not None:
            return cached
    try:
        proc = subprocess.run(
            [python_bin, "-c", "import onnxruntime, tokenizers, numpy"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=5,
            check=False,
        )
        ok = proc.returncode == 0
    except Exception:
        ok = False
    with _PYTHON_PROBE_LOCK:
        _PYTHON_PROBE_CACHE[python_bin] = ok
    return ok


def _find_worker_python() -> str | None:
    seen: set[str] = set()
    candidates: list[str] = []
    explicit = os.getenv("LENS_LOG_EMBEDDING_PYTHON", "").strip()
    if explicit:
        candidates.append(explicit)
    for name in ("/usr/bin/python3", shutil.which("python3"), shutil.which("python3.12"), shutil.which("python3.13")):
        if name:
            candidates.append(name)
    for raw in candidates:
        # Preserve symlink path (os.path.abspath, NOT Path.resolve) so virtualenv
        # interpreters keep their pyvenv.cfg and site-packages.
        normalized = os.path.abspath(os.path.expanduser(raw))
        if not normalized or normalized in seen:
            continue
        seen.add(normalized)
        if not Path(normalized).is_file():
            continue
        if _probe_python_has_onnx(normalized):
            return normalized
    return None


_IN_PROCESS_ENGINES: dict[str, Callable[[list[str]], list[list[float]]]] = {}
_IN_PROCESS_LOCK = threading.Lock()


def _get_in_process_embedder(snapshot_dir: Path) -> Callable[[list[str]], list[list[float]]]:
    key = str(snapshot_dir)
    with _IN_PROCESS_LOCK:
        cached = _IN_PROCESS_ENGINES.get(key)
        if cached is not None:
            return cached
        from lens.domains.logs.onnx_embed_worker import _load_engine

        engine = _load_engine(key)
        _IN_PROCESS_ENGINES[key] = engine
        return engine


class _PersistentOnnxWorker:
    def __init__(self, python_bin: str, snapshot_dir: Path) -> None:
        self._python_bin = python_bin
        self._snapshot_dir = snapshot_dir
        self._lock = threading.Lock()
        self._proc: subprocess.Popen[bytes] | None = None
        self._idle_timer: threading.Timer | None = None
        atexit.register(self.close)

    def _cancel_idle_timer_locked(self) -> None:
        timer = self._idle_timer
        self._idle_timer = None
        if timer is not None:
            timer.cancel()

    def _arm_idle_timer_locked(self) -> None:
        self._cancel_idle_timer_locked()
        idle_s = _worker_idle_shutdown_s()
        if idle_s <= 0 or self._proc is None:
            return
        timer = threading.Timer(idle_s, self._on_idle_timeout)
        timer.daemon = True
        self._idle_timer = timer
        timer.start()

    def _on_idle_timeout(self) -> None:
        with self._lock:
            self._idle_timer = None
            self._close_locked(reason="idle_timeout")

    def _ensure_started(self) -> subprocess.Popen[bytes]:
        if self._proc is not None and self._proc.poll() is None:
            return self._proc
        self._close_locked(reason="restart_dead_worker")
        startup_timeout = _worker_timeout_s(
            "LENS_LOG_EMBEDDING_STARTUP_TIMEOUT_S",
            _DEFAULT_WORKER_STARTUP_TIMEOUT_S,
        )
        proc = subprocess.Popen(
            [self._python_bin, "-u", str(_WORKER_SCRIPT), str(self._snapshot_dir)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=_worker_subprocess_env(),
            bufsize=0,
        )
        self._proc = proc
        try:
            assert proc.stdout is not None
            ready_line = _readline_with_timeout(proc.stdout, startup_timeout)
            if not ready_line:
                raise RuntimeError("local ONNX worker failed to start: eof")
            ready = json.loads(ready_line)
            if not isinstance(ready, dict) or not ready.get("ok"):
                err = ready.get("error", "unknown") if isinstance(ready, dict) else "invalid handshake"
                raise RuntimeError(f"local ONNX worker error: {err}")
        except Exception:
            self._close_locked()
            raise
        return proc

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        batch_timeout = _worker_timeout_s(
            "LENS_LOG_EMBEDDING_TIMEOUT_S",
            _DEFAULT_WORKER_TIMEOUT_S,
        )
        batch_size = _embed_batch_size()
        out: list[list[float]] = []
        # Acquire/release self._lock per small batch so an interactive 1-query semantic
        # search can interleave immediately instead of queuing behind a multi-batch job.
        for idx in range(0, len(texts), batch_size):
            batch = texts[idx : idx + batch_size]
            with self._lock:
                self._cancel_idle_timer_locked()
                proc = self._ensure_started()
                try:
                    assert proc.stdin is not None and proc.stdout is not None
                    payload = (json.dumps({"texts": batch}, ensure_ascii=False) + "\n").encode("utf-8")
                    proc.stdin.write(payload)
                    proc.stdin.flush()
                    raw_resp = _readline_with_timeout(proc.stdout, batch_timeout)
                    if not raw_resp:
                        raise RuntimeError("local ONNX worker exited unexpectedly")
                    resp = json.loads(raw_resp)
                except Exception:
                    self._close_locked()
                    raise
                if not isinstance(resp, dict) or not resp.get("ok"):
                    err = resp.get("error", "unknown") if isinstance(resp, dict) else "invalid response"
                    raise RuntimeError(f"local ONNX embed failed: {err}")
                vectors = resp.get("embeddings")
                if not isinstance(vectors, list) or len(vectors) != len(batch):
                    raise RuntimeError("local ONNX worker returned unexpected embedding count")
                out.extend(vectors)
                self._arm_idle_timer_locked()
        return out

    def _close_locked(self, reason: str = "close") -> bool:
        self._cancel_idle_timer_locked()
        proc = self._proc
        self._proc = None
        if proc is None:
            return False
        pid = getattr(proc, "pid", None)
        try:
            if proc.stdin:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.terminate()
            proc.wait(timeout=2)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        try:
            from lens.trace_context import emit_lens_nexus_event

            emit_lens_nexus_event(
                event="lens.memory.onnx_worker_closed",
                summary=f"Closed persistent ONNX embed worker (pid={pid}, reason={reason})",
                level="info",
                component="lens.memory",
                outcome="ok",
                data={"pid": pid, "reason": reason},
            )
        except Exception:
            pass
        return True

    def close(self, reason: str = "close") -> bool:
        with self._lock:
            return self._close_locked(reason=reason)


_WORKERS: dict[tuple[str, str], _PersistentOnnxWorker] = {}
_WORKERS_LOCK = threading.Lock()


def _get_worker(python_bin: str, snapshot_dir: Path) -> _PersistentOnnxWorker:
    key = (python_bin, str(snapshot_dir))
    with _WORKERS_LOCK:
        worker = _WORKERS.get(key)
        if worker is None:
            worker = _PersistentOnnxWorker(python_bin, snapshot_dir)
            _WORKERS[key] = worker
        return worker


def close_onnx_workers(reason: str = "explicit") -> int:
    """Close any idle/active persistent ONNX embed workers to release ~165 MB PSS immediately (T-1874)."""
    with _WORKERS_LOCK:
        workers = list(_WORKERS.values())
    closed = 0
    for worker in workers:
        if worker._proc is not None and worker.close(reason=reason):
            closed += 1
    return closed


class LocalOnnxBgeSmallProvider:
    """Zero-config local semantic embeddings using the cached bge-small ONNX model."""

    model = BGE_SMALL_MODEL_NAME
    dimensions = BGE_SMALL_DIMENSIONS

    def __init__(
        self,
        *,
        model_dir: Path | None = None,
        worker_python: str | None = None,
    ) -> None:
        self._explicit_model_dir = model_dir
        self._explicit_worker_python = worker_python

    def _resolve_runtime(self) -> tuple[Path | None, str | None, str | None]:
        snapshot = resolve_cached_bge_small_snapshot(self._explicit_model_dir)
        if snapshot is None:
            expected = (
                str(self._explicit_model_dir)
                if self._explicit_model_dir is not None
                else os.getenv("LENS_LOG_EMBEDDING_MODEL_DIR")
                or os.getenv("PACT_VECTOR_SEARCH_MODEL_CACHE")
                or str(Path.home() / ".cache" / "pact-vector-search" / "models")
            )
            return (
                None,
                None,
                f"local bge-small ONNX model not found in {expected}",
            )
        if self._explicit_worker_python:
            if _probe_python_has_onnx(self._explicit_worker_python):
                return snapshot, self._explicit_worker_python, None
            return (
                snapshot,
                None,
                f"onnxruntime/tokenizers/numpy not available in {self._explicit_worker_python}",
            )
        if _in_process_onnx_available():
            # T-662: Prefer the idle-reaping subprocess worker over permanently
            # pinning ~130 MiB of onnxruntime + tokenizers + model weights in the
            # long-lived Lens Python bridge; allow explicit opt-in via env var.
            if os.getenv("LENS_LOG_EMBEDDING_IN_PROCESS", "").strip() == "1":
                return snapshot, "__in_process__", None
            if sys.executable and Path(sys.executable).is_file():
                return snapshot, os.path.abspath(sys.executable), None
            return snapshot, "__in_process__", None
        worker_py = _find_worker_python()
        if worker_py is not None:
            return snapshot, worker_py, None
        return (
            snapshot,
            None,
            f"onnxruntime is not installed in {sys.executable} or system python3",
        )

    def available_reason(self) -> str | None:
        _, _, reason = self._resolve_runtime()
        return reason

    def embed(self, texts: list[str]) -> list[list[float]]:
        snapshot, runtime, reason = self._resolve_runtime()
        if reason or snapshot is None or runtime is None:
            raise RuntimeError(reason or "local bge-small ONNX provider unavailable")
        if not texts:
            return []
        if runtime == "__in_process__":
            embedder = _get_in_process_embedder(snapshot)
            out: list[list[float]] = []
            for idx in range(0, len(texts), _EMBED_BATCH_SIZE):
                out.extend(embedder(texts[idx : idx + _EMBED_BATCH_SIZE]))
            return out
        worker = _get_worker(runtime, snapshot)
        return worker.embed(texts)


class OpenAICompatibleEmbeddingProvider:
    def __init__(self) -> None:
        self.custom_url = os.getenv("LENS_LOG_EMBEDDING_URL", "").strip()
        self.url = self.custom_url or DEFAULT_OPENAI_EMBEDDING_URL
        self.api_key = (
            os.getenv("LENS_LOG_EMBEDDING_API_KEY")
            or os.getenv("OPENAI_API_KEY")
            or ""
        ).strip()
        self.model = os.getenv("LENS_LOG_EMBEDDING_MODEL", "text-embedding-3-small")
        raw_dims = os.getenv("LENS_LOG_EMBEDDING_DIMENSIONS", "").strip()
        try:
            self.dimensions = max(1, int(raw_dims)) if raw_dims else 1536
        except ValueError:
            self.dimensions = 1536

    def available_reason(self) -> str | None:
        # Custom endpoints (e.g. Ollama at http://localhost:11434/v1/embeddings) may not require a key.
        if not self.api_key and not self.custom_url:
            return "embedding provider is not configured"
        return None

    def embed(self, texts: list[str]) -> list[list[float]]:
        reason = self.available_reason()
        if reason:
            raise RuntimeError(reason)
        body = json.dumps({"model": self.model, "input": texts}).encode("utf-8")
        headers = {"Content-Type": "application/json"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        req = urllib.request.Request(
            self.url,
            data=body,
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=30) as response:
            payload = json.loads(response.read().decode("utf-8"))
        return [item["embedding"] for item in payload["data"]]


def default_embedding_provider() -> EmbeddingProvider:
    mode = os.getenv("LENS_LOG_EMBEDDING_PROVIDER", "").strip().lower()
    if mode in {"off", "none", "disabled"}:
        return DisabledEmbeddingProvider("semantic log embeddings disabled by LENS_LOG_EMBEDDING_PROVIDER")

    explicit_remote = bool(
        os.getenv("LENS_LOG_EMBEDDING_URL", "").strip()
        or os.getenv("LENS_LOG_EMBEDDING_API_KEY", "").strip()
    )
    if mode in {"openai", "remote", "ollama"} or explicit_remote:
        remote = OpenAICompatibleEmbeddingProvider()
        remote_reason = remote.available_reason()
        if remote_reason is None:
            return remote
        return DisabledEmbeddingProvider(remote_reason)

    local = LocalOnnxBgeSmallProvider()
    local_reason = local.available_reason()
    if local_reason is None:
        return local

    if mode != "local" and os.getenv("OPENAI_API_KEY", "").strip():
        remote = OpenAICompatibleEmbeddingProvider()
        if remote.available_reason() is None:
            return remote

    return DisabledEmbeddingProvider(local_reason)
