"""Sidecar supervisor — declaration-driven process supervision (contract §4).

One generic supervisor per plugin: spawn per activation, poll health, apply
restart policy, tie lifecycle to plugin enablement, FAIL LOUD (state machine
is a first-class read — surfaces render it; nothing dies silently).

State machine: starting → healthy | unhealthy | adopted → stopped.
(adopted = clean-exit single-instance join, contract C6 §4 — no relaunch.)
"""

from __future__ import annotations

import logging
import os
import subprocess
import threading
import time
from typing import TYPE_CHECKING

import httpx

if TYPE_CHECKING:
    from lens.plugin.manifest import PluginManifest, SidecarDecl

logger = logging.getLogger(__name__)

_HEALTH_INTERVAL_S = 5.0
_BACKOFF_BASE_S = 1.0
_BACKOFF_MAX_S = 60.0


class SidecarHandle:
    def __init__(self, supervisor: "SidecarSupervisor", sidecar_id: str):
        self._supervisor = supervisor
        self.sidecar_id = sidecar_id

    def status(self) -> str:
        return self._supervisor.status(self.sidecar_id)

    def restart(self) -> None:
        self._supervisor.restart(self.sidecar_id)


class SidecarSupervisor:
    def __init__(self, manifest: "PluginManifest"):
        self._manifest = manifest
        self._decls: dict[str, SidecarDecl] = {
            decl.id: decl for decl in manifest.sidecars
        }
        self._processes: dict[str, subprocess.Popen] = {}
        self._status: dict[str, str] = {
            sid: "stopped" for sid in self._decls
        }
        self._stop = threading.Event()
        self._threads: dict[str, threading.Thread] = {}

    # -- reads ---------------------------------------------------------------
    def status(self, sidecar_id: str) -> str:
        if sidecar_id not in self._decls:
            raise KeyError(
                f"{self._manifest.id}: no sidecar {sidecar_id!r} declared"
            )
        return self._status[sidecar_id]

    def handle(self, sidecar_id: str) -> SidecarHandle:
        self.status(sidecar_id)  # existence check
        return SidecarHandle(self, sidecar_id)

    # -- lifecycle -------------------------------------------------------------
    def start_all(self) -> None:
        for sidecar_id in self._decls:
            self._launch(sidecar_id)

    def stop_all(self) -> None:
        self._stop.set()
        for sidecar_id, process in self._processes.items():
            process.terminate()
            self._status[sidecar_id] = "stopped"
        self._processes.clear()

    def restart(self, sidecar_id: str) -> None:
        process = self._processes.pop(sidecar_id, None)
        if process is not None:
            process.terminate()
        self._launch(sidecar_id)

    # -- internals -------------------------------------------------------------
    def _launch(self, sidecar_id: str) -> None:
        decl = self._decls[sidecar_id]
        env = dict(os.environ)
        env.update(decl.env)
        env["LENS_PLUGIN_ID"] = self._manifest.id
        try:
            process = subprocess.Popen(decl.command, env=env)
        except OSError as err:
            self._status[sidecar_id] = "unhealthy"
            logger.error(
                "[sidecar] %s/%s failed to launch: %s",
                self._manifest.id, sidecar_id, err,
            )
            return
        self._processes[sidecar_id] = process
        self._status[sidecar_id] = "starting"
        thread = threading.Thread(
            target=self._watch, args=(sidecar_id,), daemon=True,
            name=f"sidecar:{self._manifest.id}:{sidecar_id}",
        )
        self._threads[sidecar_id] = thread
        thread.start()

    def _watch(self, sidecar_id: str) -> None:
        decl = self._decls[sidecar_id]
        backoff = _BACKOFF_BASE_S
        while not self._stop.is_set():
            process = self._processes.get(sidecar_id)
            if process is None:
                return
            exited = process.poll() is not None
            if exited:
                if process.returncode == 0:
                    # Contract C6 §4 (gateway-resolution): a clean exit is the
                    # single-instance JOIN — the daemon found an existing
                    # owner and refused politely. Adopt it; do NOT enter the
                    # backoff-relaunch loop (that loop against a lock-refusing
                    # daemon spins forever).
                    self._status[sidecar_id] = "adopted"
                    logger.info(
                        "[sidecar] %s/%s exited cleanly — existing instance"
                        " owns the service (single-instance join)",
                        self._manifest.id, sidecar_id,
                    )
                    return
                self._status[sidecar_id] = "stopped"
                logger.error(
                    "[sidecar] %s/%s exited with %s",
                    self._manifest.id, sidecar_id, process.returncode,
                )
                if decl.restart == "never":
                    return
                if decl.restart in ("backoff", "never"):
                    logger.warning(
                        "[plugin.sidecar.restart_scheduled] %s/%s restarting in %.1fs",
                        self._manifest.id,
                        sidecar_id,
                        backoff,
                    )
                    from lens.trace_context import emit_lens_nexus_event

                    emit_lens_nexus_event(
                        event="plugin.sidecar.restart_scheduled",
                        level="warn",
                        component="lens.plugin.sidecar",
                        outcome="retry",
                        summary=f"sidecar {self._manifest.id}/{sidecar_id} restarting in {backoff:.1f}s",
                        data={"plugin_id": self._manifest.id, "sidecar_id": sidecar_id, "backoff_s": backoff},
                    )
                    time.sleep(backoff)
                    backoff = min(backoff * 2, _BACKOFF_MAX_S)
                    self._launch(sidecar_id)
                    return  # the new launch owns a fresh watcher
            else:
                self._status[sidecar_id] = self._probe_health(decl)
                backoff = _BACKOFF_BASE_S
            self._stop.wait(_HEALTH_INTERVAL_S)

    def _probe_health(self, decl: "SidecarDecl") -> str:
        if decl.health is None or not decl.health.url.startswith("http"):
            # No pollable health (or relative URL the plugin resolves itself):
            # a running process counts as healthy.
            return "healthy"
        try:
            response = httpx.get(decl.health.url, timeout=2.0)
            if response.status_code < 500:
                return "healthy"
            logger.warning(
                "[plugin.sidecar.health_degraded] %s/%s health returned HTTP %s",
                self._manifest.id,
                decl.id,
                response.status_code,
            )
            return "unhealthy"
        except httpx.HTTPError as exc:
            logger.warning(
                "[plugin.sidecar.health_degraded] %s/%s health probe error: %s",
                self._manifest.id,
                decl.id,
                exc,
            )
            return "unhealthy"
