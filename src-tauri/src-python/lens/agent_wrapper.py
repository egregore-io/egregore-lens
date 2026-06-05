"""Thin wrapper around an Egregore Agent that exposes async send + snapshot.

Kept dependency-light so it can be swapped or stubbed without touching the
server. The server only sees this wrapper — never the framework directly.
"""

from __future__ import annotations

import json
import asyncio
import html
import logging
import math
import re
import time
import uuid
import functools
import contextvars
from dataclasses import asdict, is_dataclass
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable
from urllib.parse import urlparse

from .appspace import configure_egregore_appspace, egregore_session_roots

configure_egregore_appspace()

from egregore import Agent
from egregore.core.events import project_bus_messages

from .context_serializer import serialize_context
from .context_artifact_reader import _messages_from_pact as _artifact_messages_from_pact
from .context_artifact_reader import _overseer_from_component_projection
from .context_artifact_reader import tool_calls_from_pact

logger = logging.getLogger(__name__)

DEFAULT_INSTRUCTIONS = "You are a helpful assistant running inside a desktop app."

# `None` means "use Egregore's uncapped tool loop". Lens should not secretly
# turn an unset profile value into a finite cap; explicit profile/settings
# values are the only place a cap should come from.
LENS_DEFAULT_MAX_TOOL_HOPS: int | None = None

# Retry only failures that happen before the turn has produced visible model or
# tool output. Once a turn has emitted content, retrying the same user message
# risks duplicating work in PACT, so persistent errors surface to the UI.
LENS_SEND_MAX_ATTEMPTS = 3
LENS_SEND_RETRY_BASE_DELAY_SECONDS = 0.75


def _read_json_file(path: Path) -> dict[str, Any]:
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return loaded if isinstance(loaded, dict) else {}


def _resolve_transaction_history_path(
    session_dir: Path,
    meta: dict[str, Any],
) -> Path | None:
    """Resolve the canonical Egregore trace head for a Lens session.

    Older Lens metadata may still point at ``history.jsonl`` even though the
    canonical runtime state now lives in
    ``~/.local/share/egregore/sessions/<session_id>/head.json``. Hydration must
    prefer that trace head, otherwise the chat UI can project rows from PACT and
    then get clobbered by an empty runtime snapshot.
    """
    candidates: list[Path] = []

    # v0 restore authority is the canonical Pact file inside the Lens session.
    # meta["history_path"] may still point at session_manifest.json, which is
    # useful metadata but not a loadable Pact head by itself.
    for raw_current in (
        meta.get("current_pact_path"),
        meta.get("pact_file_path"),
        (meta.get("pact_cycle") or {}).get("path")
        if isinstance(meta.get("pact_cycle"), dict)
        else None,
    ):
        if raw_current:
            path = Path(str(raw_current)).expanduser()
            candidates.append(path if path.is_absolute() else session_dir / path)
    candidates.append(session_dir / "pact" / "session.pact")

    history_path = meta.get("history_path")
    if history_path:
        raw = Path(str(history_path)).expanduser()
        candidates.append(raw if raw.is_absolute() else session_dir / raw)

    manifest = _read_json_file(session_dir / "session_manifest.json")
    ids = [
        meta.get("history_id"),
        meta.get("session_id"),
        manifest.get("history_id"),
        manifest.get("session_id"),
        session_dir.name,
        meta.get("agent_id"),
        manifest.get("agent_id"),
    ]
    for value in ids:
        if not value:
            continue
        key = str(value)
        for egregore_sessions_root in egregore_session_roots():
            candidates.append(egregore_sessions_root / key / "head.json")
            candidates.append(egregore_sessions_root / key / "traces.jsonl")

    candidates.append(session_dir / "head.json")
    candidates.append(session_dir / "traces.jsonl")

    seen: set[str] = set()
    for candidate in candidates:
        marker = str(candidate)
        if marker in seen:
            continue
        seen.add(marker)
        if candidate.exists():
            return candidate
    return None


def _pact_cycle_meta(session_dir: Path) -> dict[str, Any]:
    """Read the live cycle number from the canonical Pact file.

    Lens should display the substrate's committed head boundary, not infer a
    cycle from chat rows. Chat rows are a UI projection and can legitimately be
    empty or filtered while Pact still has committed provider-visible heads.
    """

    pact_path = session_dir / "pact" / "session.pact"
    if not pact_path.exists():
        return {}
    try:
        from pactree import file as pact_file

        info = pact_file.open_head_fast(pact_path)
    except Exception:
        logger.debug("save_session: failed to read Pact cycle info", exc_info=True)
        return {}
    if not isinstance(info, dict):
        return {}

    manifest = info.get("manifest")
    if not isinstance(manifest, dict):
        manifest = {}
    head = info.get("head")
    if not isinstance(head, dict):
        head = {}

    def _int_value(*values: Any) -> int:
        for value in values:
            try:
                if value is not None:
                    return max(0, int(value))
            except (TypeError, ValueError):
                continue
        return 0

    head_count = _int_value(
        manifest.get("head_count"),
    )
    commit_count = _int_value(
        manifest.get("commit_count"),
    )
    frozen_cycle_count = _int_value(manifest.get("frozen_cycle_count"))
    cycle_range_count = _int_value(manifest.get("cycle_count"))
    current_cycle = _int_value(head.get("head_cycle"), head_count, commit_count)

    return {
        "current_cycle": current_cycle,
        "current_cycle_number": current_cycle,
        "current_cycle_source": "pact_head",
        "pact_cycle": {
            "current": current_cycle,
            "head_count": head_count,
            "commit_count": commit_count,
            "frozen_cycle_count": frozen_cycle_count,
            "cycle_range_count": cycle_range_count,
            "path": str(pact_path),
        },
    }



# --- Agent wrapper helper shard -------------------------------------------
def _load_agent_wrapper_shard(name: str) -> None:
    shard_path = Path(__file__).with_name("agent_wrapper_parts") / f"{name}.py"
    code = compile(shard_path.read_text(), str(shard_path), "exec")
    exec(code, globals(), globals())

_load_agent_wrapper_shard("helpers")



class LensAgent:
    """Wraps an Agent + emits structured events the server can fan out."""

    def __init__(
        self,
        provider: str,
        scaffolds: list | None = None,
        instructions: str = DEFAULT_INSTRUCTIONS,
        agent_id: str | None = None,
        session_id: str | None = None,
        session_storage_root: str | Path | None = None,
        auxiliaries: dict[str, Any] | None = None,
    ) -> None:
        if not provider:
            raise ValueError("provider is required (e.g. 'openai:gpt-4o', 'anthropic:claude-3-5-sonnet-20241022')")
        self._provider = provider
        self._scaffolds = scaffolds or []
        self._auxiliary_profile_refs = dict(auxiliaries or {})
        # Hold the raw user-supplied instructions so save_session can persist
        # them as-is. _compose_instructions augments them with the
        # scaffold-mental-model preamble at agent boot, but on restore we
        # re-compose from the raw string (scaffolds may differ).
        self._raw_instructions = instructions

        # DEV-ONLY (see lens/auth.py): "anthropic-oauth:..." pseudo-provider
        # routes through Claude Code's OAuth tokens. Strip the suffix so
        # egregore sees the real provider name; remember the flag so we can
        # pass oauth_requested=True on each call.
        self._oauth_requested = provider.startswith("anthropic-oauth:")
        # Parallel for Codex CLI's ChatGPT login. Routes through
        # chatgpt.com/backend-api/codex/responses (Responses API, not
        # Chat Completions) via the egregore-codex extension's patches.
        self._codex_oauth_requested = provider.startswith("codex-oauth:")
        # Parallel for Gemini CLI's Google login. Routes through
        # cloudcode-pa.googleapis.com/v1internal:streamGenerateContent
        # via the egregore-gemini-cli extension's patches.
        self._gemini_oauth_requested = provider.startswith("gemini-oauth:")
        if self._oauth_requested:
            real_provider = provider.replace("anthropic-oauth:", "anthropic:", 1)
        elif self._codex_oauth_requested:
            real_provider = provider.replace("codex-oauth:", "openai:", 1)
        elif self._gemini_oauth_requested:
            real_provider = provider.replace("gemini-oauth:", "gemini:", 1)
        else:
            real_provider = provider

        # Refresh egregore's OAuth tokens from Claude Code's file before
        # the agent boots. Claude Code may have refreshed since the last
        # bridge; this picks up the latest. No-op if not OAuth or the
        # creds file is missing.
        oauth_access_token: str | None = None
        codex_access_token: str | None = None
        codex_account_id: str | None = None
        if self._oauth_requested:
            try:
                from . import auth as _cc_auth
                _cc_auth.bridge_to_disk_directly()
                # Read the just-written token so we can hand it to the
                # Anthropic SDK as `auth_token` (NOT `api_key`). Without
                # this, the SDK is constructed in apiKey mode regardless
                # of which headers the interceptor swaps post-hoc, and
                # the Anthropic API treats the call as API-credit-billable
                # — returns 400 "Your credit balance is too low" even when
                # the user has an active Claude Max subscription. Claude
                # Code does the same thing (clientConfig.authToken vs
                # clientConfig.apiKey) — it's the canonical fix.
                claude_oauth = _cc_auth._read_claude_code_credentials()
                if claude_oauth:
                    oauth_access_token = claude_oauth.get("accessToken")
            except Exception:
                logger.exception("[oauth] token bridge at agent boot failed")
        elif self._codex_oauth_requested:
            try:
                from . import auth as _cc_auth
                tokens = _cc_auth._read_codex_credentials()
                if tokens:
                    codex_access_token = tokens.get("access_token")
                    codex_account_id = tokens.get("account_id")
            except Exception:
                logger.exception("[oauth-codex] token read at agent boot failed")

        gemini_access_token: str | None = None
        gemini_project_id: str | None = None
        if self._gemini_oauth_requested:
            try:
                import egregore_gemini_cli as _gem
                creds = _gem.read_gemini_credentials() or {}
                gemini_access_token = creds.get("access_token")
                gemini_project_id = _gem.resolve_project_id()
            except Exception:
                logger.exception("[oauth-gemini] token read at agent boot failed")

        full_instructions = self._compose_instructions(instructions, self._scaffolds)
        auxiliary_instances, auxiliary_settings = _resolve_auxiliary_profiles(
            self._auxiliary_profile_refs
        )
        agent_kwargs: dict[str, Any] = {
            "provider": real_provider,
            "scaffolds": self._scaffolds,
            "auxiliaries": auxiliary_instances,
            "instructions": full_instructions,
            "max_tool_hops": LENS_DEFAULT_MAX_TOOL_HOPS,
            **auxiliary_settings,
        }
        if self._oauth_requested and oauth_access_token:
            # provider_config flows into GeneralPurposeProvider's __init__
            # which forwards the kwargs to any-llm's BaseAnthropicProvider
            # which passes them straight to AsyncAnthropic(**kwargs). The
            # SDK accepts `auth_token` as a sibling of `api_key` —
            # passing it (and explicitly nulling api_key) flips the
            # client into Bearer/subscription mode end-to-end. The
            # interceptor still adds the `anthropic-beta:
            # oauth-2025-04-20` header on top, which the API requires.
            agent_kwargs["provider_config"] = {
                "oauth_requested": True,
                "auth_token": oauth_access_token,
                "api_key": None,
            }
            # Also set api_key=None at the AgentConfig level so egregore
            # doesn't fall back to the env-var ANTHROPIC_API_KEY (which
            # would also engage credit billing).
            agent_kwargs["api_key"] = None
            logger.info(
                "[oauth] LensAgent booting in OAuth mode (provider=%s, model=%s, token_len=%d)",
                real_provider, real_provider.split(":", 1)[-1], len(oauth_access_token),
            )
        elif self._codex_oauth_requested and codex_access_token and codex_account_id:
            # The codex_oauth flag flows to OpenaiProvider.config; the
            # patched _acompletion sees it and routes to chatgpt.com/
            # backend-api/codex/responses instead of the regular
            # api.openai.com chat-completions path. account_id goes
            # into the chatgpt-account-id header on every request.
            agent_kwargs["provider_config"] = {
                "codex_oauth": True,
                "auth_token": codex_access_token,
                "account_id": codex_account_id,
                "api_key": None,
            }
            agent_kwargs["api_key"] = None
            logger.info(
                "[oauth-codex] LensAgent booting in Codex OAuth mode (model=%s, token_len=%d)",
                real_provider.split(":", 1)[-1], len(codex_access_token),
            )
        elif self._gemini_oauth_requested and gemini_access_token:
            # gemini_oauth flag flows to GeneralPurposeProvider.config;
            # the patched acall/astream see it and route to
            # cloudcode-pa.googleapis.com/v1internal:streamGenerateContent.
            # project_id is required by the Code Assist envelope.
            agent_kwargs["provider_config"] = {
                "gemini_oauth": True,
                "auth_token": gemini_access_token,
                "project_id": gemini_project_id or "",
                "api_key": None,
            }
            agent_kwargs["api_key"] = None
            logger.info(
                "[oauth-gemini] LensAgent booting in Gemini OAuth mode "
                "(model=%s, token_len=%d, project=%s)",
                real_provider.split(":", 1)[-1],
                len(gemini_access_token),
                gemini_project_id or "<unresolved>",
            )
        elif self._oauth_requested:
            logger.warning(
                "[oauth] OAuth requested but no token available "
                "(~/.claude/.credentials.json missing or unreadable). "
                "Falling back to api_key path — call WILL hit credit billing."
            )
        elif self._codex_oauth_requested:
            logger.warning(
                "[oauth-codex] OAuth requested but no Codex token available "
                "(~/.codex/auth.json missing or auth_mode != chatgpt). "
                "Falling back to api_key path — call WILL hit credit billing."
            )
        elif self._gemini_oauth_requested:
            logger.warning(
                "[oauth-gemini] OAuth requested but no Gemini token available "
                "(~/.gemini/oauth_creds.json missing or unreadable). "
                "Falling back to api_key path."
            )
        else:
            logger.info("[oauth] LensAgent booting in regular api_key mode (provider=%s)", real_provider)
        if agent_id is not None:
            agent_kwargs["agent_id"] = agent_id
        if session_id is not None:
            agent_kwargs["session_id"] = session_id
        if session_storage_root is not None:
            agent_kwargs["session_storage_root"] = str(session_storage_root)
        self._agent = Agent(**agent_kwargs)
        self._provider_request_count = 0
        self._provider_request_counts_by_turn: dict[str, int] = {}
        self._outbound_ai_request_count = 0
        self._outbound_ai_request_counts_by_turn: dict[str, int] = {}
        self._outbound_ai_request_log: list[dict[str, Any]] = []
        self._active_provider_turn_id: str | None = None
        self._install_provider_request_counter()
        _install_outbound_ai_http_counter()

        # Per-call event sinks. send() sets these for the duration of a
        # turn so hooks can stream events to the UI; cleared in finally so
        # registered hooks become no-ops between turns.
        self._tool_event_cb: Callable[[dict], None] | None = None
        self._snapshot_cb: Callable[[dict], None] | None = None
        self._overseer_event_cb: Callable[[dict], None] | None = None
        self._overseer_step_choice_cb: Callable[[dict], Awaitable[str | None]] | None = None
        self._emitted_response_chars: dict[str, int] = {}
        self._emitted_response_reasoning_chars: dict[str, int] = {}
        self._emitted_response_opaque_reasoning: set[str] = set()
        self._install_overseer_event_bridge()
        self._register_tool_hooks()

    def _install_overseer_event_bridge(self) -> None:
        """Emit Lens-visible events around Egregore's overseer wake path.

        Egregore owns the actual wake policy. Lens only wraps the public
        wake_overseer method so the UI can confirm that the auxiliary woke,
        skipped, completed, or failed during a running turn.
        """

        original = getattr(self._agent, "wake_overseer", None)
        if not callable(original):
            logger.debug("[overseer-ui] agent has no wake_overseer method")
            return
        if getattr(self._agent, "_lens_overseer_event_bridge_installed", False):
            return

        def lens_auxiliary_lifecycle(payload: dict) -> None:
            cb = self._overseer_event_cb
            if cb is None:
                return
            current_trigger_id = getattr(
                self._agent,
                "_lens_overseer_current_trigger_id",
                None,
            )
            event_payload = dict(payload)
            if current_trigger_id:
                event_payload.setdefault("trigger_id", current_trigger_id)
            event_payload.setdefault("auxiliary_kind", "overseer")
            event_payload.setdefault("timestamp_ms", int(time.time() * 1000))
            try:
                cb(event_payload)
            except Exception:
                logger.exception("[overseer-ui] lifecycle event emit failed")

        async def lens_wake_overseer(kind: str, reason: str, *args, **kwargs):
            started = time.perf_counter()
            cb = self._overseer_event_cb
            choice_cb = self._overseer_step_choice_cb
            trigger_id = f"aux-step:{uuid.uuid4().hex}"
            base_payload = {
                "trigger_id": trigger_id,
                "phase": "start",
                "kind": kind,
                "reason": reason,
                "branch_id": kwargs.get("branch_id"),
                "run_id": kwargs.get("run_id"),
                "event_ids": list(kwargs.get("event_ids") or []),
                "hop": kwargs.get("hop"),
                "tool_count": kwargs.get("tool_count"),
                "timestamp_ms": int(time.time() * 1000),
            }
            if cb is not None:
                try:
                    cb(dict(base_payload))
                except Exception:
                    logger.exception("[overseer-ui] start event emit failed")
            logger.info(
                "[overseer-ui] wake start kind=%s reason=%s branch=%s",
                kind,
                reason,
                kwargs.get("branch_id"),
            )
            if choice_cb is not None:
                try:
                    choice = (await choice_cb(dict(base_payload))) or "sandbox"
                except asyncio.TimeoutError:
                    choice = "sandbox"
                    logger.warning("[overseer-ui] step choice timed out; using sandbox")
                except Exception:
                    choice = "sandbox"
                    logger.exception("[overseer-ui] step choice failed; using sandbox")
                if choice == "simulation":
                    duration_ms = int((time.perf_counter() - started) * 1000)
                    if cb is not None:
                        try:
                            cb(
                                {
                                    **base_payload,
                                    "phase": "skip",
                                    "reason": "simulation selected",
                                    "duration_ms": duration_ms,
                                    "result": {"simulated": True},
                                    "timestamp_ms": int(time.time() * 1000),
                                }
                            )
                        except Exception:
                            logger.exception("[overseer-ui] simulation skip event emit failed")
                    logger.info("[overseer-ui] wake simulated kind=%s", kind)
                    return None
            try:
                setattr(self._agent, "_lens_overseer_current_trigger_id", trigger_id)
                result = await original(kind, reason, *args, **kwargs)
            except Exception as exc:
                duration_ms = int((time.perf_counter() - started) * 1000)
                if cb is not None:
                    try:
                        cb(
                            {
                                **base_payload,
                                "phase": "error",
                                "error": str(exc),
                                "duration_ms": duration_ms,
                                "timestamp_ms": int(time.time() * 1000),
                            }
                        )
                    except Exception:
                        logger.exception("[overseer-ui] error event emit failed")
                logger.exception("[overseer-ui] wake error kind=%s", kind)
                raise
            finally:
                try:
                    setattr(self._agent, "_lens_overseer_current_trigger_id", None)
                except Exception:
                    pass

            duration_ms = int((time.perf_counter() - started) * 1000)
            summary = _summarize_overseer_result(result)
            phase = "skip" if result is None else "end"
            if cb is not None:
                try:
                    cb(
                        {
                            **base_payload,
                            "phase": phase,
                            "duration_ms": duration_ms,
                            "result": summary,
                            "timestamp_ms": int(time.time() * 1000),
                        }
                    )
                except Exception:
                    logger.exception("[overseer-ui] completion event emit failed")
            if result is not None and self._snapshot_cb is not None:
                try:
                    self._snapshot_cb(self.snapshot(include_file_tree=False))
                except Exception:
                    logger.exception("[overseer-ui] completion snapshot emit failed")
            logger.info(
                "[overseer-ui] wake %s kind=%s duration_ms=%d summary=%s",
                phase,
                kind,
                duration_ms,
                summary,
            )
            return result

        setattr(self._agent, "wake_overseer", lens_wake_overseer)
        setattr(self._agent, "_lens_auxiliary_lifecycle_cb", lens_auxiliary_lifecycle)
        try:
            setattr(self._agent, "_lens_overseer_event_bridge_installed", True)
        except Exception:
            pass

    def _install_provider_request_counter(self) -> None:
        """Count each actual provider method invocation as it starts.

        Egregore's own provider_calls_count increments after a response. Lens
        needs a raw-request counter that moves at send time so a stuck or
        duplicate provider call is visible while the turn is still running.
        """
        provider = getattr(self._agent, "_provider", None)
        if provider is None or getattr(provider, "_lens_request_counter_installed", False):
            return

        for name in ("call", "acall", "stream", "astream"):
            method = getattr(provider, name, None)
            if not callable(method):
                continue

            if name == "acall":
                @functools.wraps(method)
                async def async_counted(*args, __method=method, __name=name, **kwargs):
                    self._record_provider_request_start(__name)
                    return await __method(*args, **kwargs)

                setattr(provider, name, async_counted)
            elif name == "astream":
                @functools.wraps(method)
                async def async_stream_counted(*args, __method=method, __name=name, **kwargs):
                    self._record_provider_request_start(__name)
                    async for chunk in __method(*args, **kwargs):
                        yield chunk

                setattr(provider, name, async_stream_counted)
            else:
                @functools.wraps(method)
                def counted(*args, __method=method, __name=name, **kwargs):
                    self._record_provider_request_start(__name)
                    return __method(*args, **kwargs)

                setattr(provider, name, counted)

        try:
            setattr(provider, "_lens_request_counter_installed", True)
        except Exception:
            pass

    def _record_provider_request_start(self, method_name: str) -> None:
        self._provider_request_count += 1
        turn_id = self._active_provider_turn_id
        if turn_id:
            self._provider_request_counts_by_turn[turn_id] = (
                self._provider_request_counts_by_turn.get(turn_id, 0) + 1
            )
        logger.info(
            "[provider-requests] start count=%d turn=%s turn_count=%d method=%s",
            self._provider_request_count,
            (turn_id or "-")[:8],
            self._provider_request_counts_by_turn.get(turn_id, 0) if turn_id else 0,
            method_name,
        )

    def _record_outbound_ai_request_start(
        self,
        method: str,
        url: str,
        metrics: dict[str, Any] | None = None,
    ) -> None:
        self._outbound_ai_request_count += 1
        turn_id = self._active_provider_turn_id
        if turn_id:
            self._outbound_ai_request_counts_by_turn[turn_id] = (
                self._outbound_ai_request_counts_by_turn.get(turn_id, 0) + 1
            )
        try:
            parsed = urlparse(url)
            host = parsed.hostname or ""
            path = parsed.path
        except Exception:
            host = ""
            path = url
        record = {
            "at": int(time.time() * 1000),
            "turn_id": turn_id,
            "method": method,
            "host": host,
            "path": path,
            "count": self._outbound_ai_request_count,
            "turn_count": self._outbound_ai_request_counts_by_turn.get(turn_id, 0)
            if turn_id
            else 0,
        }
        if metrics:
            record.update(metrics)
        self._outbound_ai_request_log.append(record)
        if len(self._outbound_ai_request_log) > 200:
            self._outbound_ai_request_log = self._outbound_ai_request_log[-200:]
        logger.warning(
            "[outbound-ai-requests] start count=%d turn=%s turn_count=%d %s %s%s",
            self._outbound_ai_request_count,
            (turn_id or "-")[:8],
            record["turn_count"],
            method,
            host,
            path,
        )
        if metrics:
            logger.warning(
                "[outbound-ai-requests] payload count=%d turn=%s model=%s "
                "body_bytes=%s visible_chars=%s tokens_estimate=%s messages=%s",
                self._outbound_ai_request_count,
                (turn_id or "-")[:8],
                metrics.get("model") or "-",
                metrics.get("request_body_bytes"),
                metrics.get("request_visible_chars"),
                metrics.get("request_tokens_estimate"),
                metrics.get("request_message_count"),
            )

    @property
    def provider_request_count(self) -> int:
        return self._provider_request_count

    def provider_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return self._provider_request_counts_by_turn.get(turn_id, 0)

    @property
    def outbound_ai_request_count(self) -> int:
        return self._outbound_ai_request_count

    def outbound_ai_request_count_for_turn(self, turn_id: str | None) -> int:
        if not turn_id:
            return 0
        return self._outbound_ai_request_counts_by_turn.get(turn_id, 0)

    def provider_request_counters(self) -> dict[str, Any]:
        return {
            "provider_request_count": self._provider_request_count,
            "provider_request_counts_by_turn": dict(self._provider_request_counts_by_turn),
            "outbound_ai_request_count": self._outbound_ai_request_count,
            "outbound_ai_request_counts_by_turn": dict(self._outbound_ai_request_counts_by_turn),
            "outbound_ai_request_log": list(self._outbound_ai_request_log),
        }

    def restore_provider_request_counters(self, meta: dict[str, Any]) -> None:
        try:
            self._provider_request_count = int(meta.get("provider_request_count") or 0)
        except Exception:
            self._provider_request_count = 0
        raw_turn_counts = meta.get("provider_request_counts_by_turn") or {}
        if isinstance(raw_turn_counts, dict):
            self._provider_request_counts_by_turn = {
                str(k): int(v or 0)
                for k, v in raw_turn_counts.items()
                if k
            }
        try:
            self._outbound_ai_request_count = int(meta.get("outbound_ai_request_count") or 0)
        except Exception:
            self._outbound_ai_request_count = 0
        raw_outbound_turn_counts = meta.get("outbound_ai_request_counts_by_turn") or {}
        if isinstance(raw_outbound_turn_counts, dict):
            self._outbound_ai_request_counts_by_turn = {
                str(k): int(v or 0)
                for k, v in raw_outbound_turn_counts.items()
                if k
            }
        raw_log = meta.get("outbound_ai_request_log") or []
        if isinstance(raw_log, list):
            self._outbound_ai_request_log = [
                item for item in raw_log[-200:] if isinstance(item, dict)
            ]

    def _register_tool_hooks(self) -> None:
        """Forward egregore's tool lifecycle to the per-call event sink so
        the UI can render an inline 'running tool …' chip during a turn."""
        @self._agent.hooks.tool.pre_call
        def _on_tool_pre(ctx):
            cb = self._tool_event_cb
            if cb is None:
                return
            try:
                cb({
                    "phase": "start",
                    "name": getattr(ctx, "tool_name", "?"),
                    "params": _safe_jsonable(getattr(ctx, "tool_params", {}) or {}),
                })
            except Exception:
                logger.exception("tool pre_call event emit failed")

        @self._agent.hooks.tool.post_call
        def _on_tool_post(ctx):
            cb = self._tool_event_cb
            if cb is not None:
                try:
                    raw_result = getattr(ctx, "tool_result", None)
                    params = _safe_jsonable(getattr(ctx, "tool_params", {}) or {})
                    rendered_result = _render_result_for_ui(raw_result)
                    cb({
                        "phase": "end",
                        "name": _recover_tool_name_for_ui(
                            getattr(ctx, "tool_name", "?"),
                            params,
                            rendered_result,
                        ),
                        "params": params,
                        # Show the LLM's view of the result, not the raw
                        # Pydantic model dump. For XMLComponent results
                        # (ScaffoldResult, ToolResult), this is the
                        # rendered XML — the same string the model sees in
                        # the next prompt. Falls back to the JSON dump for
                        # results that don't render to a string.
                        "result": rendered_result,
                        "duration_ms": _to_ms(getattr(ctx, "execution_time", None)),
                        "ok": not getattr(ctx, "validation_rejected", False),
                    })
                except Exception:
                    logger.exception("tool post_call event emit failed")
            # Push a fresh snapshot so scaffold panels update mid-turn
            # rather than waiting for send() to return at end of turn.
            snap_cb = self._snapshot_cb
            if snap_cb is not None:
                try:
                    snap_cb(self.snapshot())
                except Exception:
                    logger.exception("post-tool snapshot push failed")

        @self._agent.hooks.tool.on_error
        def _on_tool_error(ctx):
            cb = self._tool_event_cb
            if cb is None:
                return
            try:
                cb({
                    "phase": "error",
                    "name": getattr(ctx, "tool_name", "?"),
                    "error": str(getattr(ctx, "error", None) or "tool error"),
                })
            except Exception:
                logger.exception("tool on_error event emit failed")

    @staticmethod
    def _compose_instructions(base: str, scaffolds: list) -> str:
        """Augment the base system instruction with a description of each
        mounted scaffold and the operations the agent can call. Without this
        the LLM sees raw scaffold XML in the system block but has no
        explanation of *what those things are* or *how to use them*.
        """
        if not scaffolds:
            return base

        from egregore.core.context_scaffolds.decorators import get_scaffold_operations

        sections = [base.rstrip(), "", "## How scaffolds work in this runtime"]
        sections.append(
            "Scaffolds are stateful workspace components rendered as XML "
            "blocks in the system message above (e.g. `<shell …>`, "
            "`<file_manager …>`, `<internal_notes …>`). Three things to "
            "internalize about them — they are unlike scaffolding in other "
            "agent frameworks:"
        )
        sections.append("")
        sections.append(
            "1. **The XML you see is live.** It is re-rendered with current "
            "state at the start of every turn. There is no caching, no "
            "staleness, no need to refresh. After any tool call mutates a "
            "scaffold, the next turn shows the updated state automatically."
        )
        sections.append(
            "2. **You and the user share these scaffolds.** Mutations by you "
            "are visible to the user immediately; mutations by the user are "
            "visible to you on the next turn. This is a co-occupied workspace, "
            "not a private context."
        )
        sections.append(
            "3. **Viewport-control operations don't fetch new data.** "
            "Operations like `shell_show_recent`, `shell_scroll_up`, "
            "`shell_scroll_down`, `shell_clear_history` only change *which "
            "slice* of the scaffold's history is rendered next turn. They "
            "do not refresh state — state is already current. Reach for "
            "them only when you genuinely want a different historical "
            "window included in your context, not when you suspect data "
            "is stale (it isn't)."
        )
        sections.append("")
        sections.append("## Available scaffolds")
        sections.append("")

        for s in scaffolds:
            type_name = getattr(s, "type", type(s).__name__)
            cls_doc = (s.__class__.__doc__ or "").strip()
            short_doc = cls_doc.split("\n\n", 1)[0].replace("\n    ", " ").strip()
            sections.append(f"### `{type_name}`")
            if short_doc:
                sections.append(short_doc)

            try:
                ops = get_scaffold_operations(s)
            except Exception:
                ops = {}

            if ops:
                sections.append("")
                sections.append("Operations:")
                for op_name, meta in ops.items():
                    desc = (meta.description or "").strip().split("\n", 1)[0]
                    params = ", ".join(meta.parameters.keys()) if meta.parameters else ""
                    tool_name = f"{type_name}_{op_name}"
                    sig = f"`{tool_name}({params})`"
                    sections.append(f"- {sig} — {desc}" if desc else f"- {sig}")
            sections.append("")

        return "\n".join(sections).rstrip() + "\n"

    @property
    def agent_id(self) -> str:
        return self._agent.agent_id

    @property
    def provider(self) -> str:
        return self._provider

    @property
    def scaffold_types(self) -> list[str]:
        return [getattr(s, "type", type(s).__name__) for s in self._scaffolds]

    def get_scaffold(self, scaffold_type: str):
        """Look up a mounted scaffold by its `type` (e.g. 'shell')."""
        for s in self._scaffolds:
            if getattr(s, "type", None) == scaffold_type:
                return s
        return None

    async def invoke_scaffold(self, scaffold_type: str, operation: str, params: dict) -> dict:
        """Call a scaffold's @operation method directly, bypassing the agent.

        This is the user → scaffold → LLM direction: the user mutates scaffold
        state from the UI, the LLM sees it on the next turn (because the
        scaffold renders into the prompt).
        """
        scaffold = self.get_scaffold(scaffold_type)
        if scaffold is None:
            raise ValueError(f"Scaffold {scaffold_type!r} is not mounted")
        if scaffold_type == "internal_notes" and operation == "update_note":
            note_id = str(params.get("id") or "").strip()
            content = str(params.get("content") or "").strip()
            if not note_id:
                raise ValueError("internal_notes.update_note requires id")
            if not content:
                raise ValueError("internal_notes.update_note requires content")

            notes = list(getattr(scaffold.state, "notes", []) or [])
            if not notes and note_id.startswith("internal-notes-"):
                scaffold.state.content = content
                try:
                    scaffold.state.token_count = scaffold._count_tokens(content)
                except Exception:
                    scaffold.state.token_count = max(1, len(content) // 4)
                return {
                    "ok": True,
                    "result": {
                        "success": True,
                        "message": f"Updated note {note_id}",
                    },
                }
            for note in notes:
                if getattr(note, "id", None) == note_id:
                    note.content = content
                    note.operation_type = "edit"
                    scaffold.state.notes = notes
                    return {
                        "ok": True,
                        "result": {
                            "success": True,
                            "message": f"Updated note {note_id}",
                        },
                    }
            return {
                "ok": True,
                "result": {
                    "success": False,
                    "message": f"No note with id {note_id!r}",
                },
            }
        if scaffold_type == "internal_notes" and operation == "remove":
            note_id = str(params.get("id") or "").strip()
            if not note_id:
                raise ValueError("internal_notes.remove requires id")
            content = str(getattr(scaffold.state, "content", "") or "")
            if note_id.startswith("internal-notes-") and content:
                scaffold.state.content = ""
                scaffold.state.token_count = 0
                return {
                    "ok": True,
                    "result": {
                        "success": True,
                        "message": f"Removed note {note_id}",
                    },
                }
            return {
                "ok": True,
                "result": {
                    "success": False,
                    "message": f"No note with id {note_id!r}",
                },
            }
        method = getattr(scaffold, operation, None)
        if method is None or not callable(method):
            raise ValueError(f"{scaffold_type!r} has no operation {operation!r}")

        import inspect as _inspect
        result = method(**params)
        if _inspect.iscoroutine(result):
            result = await result

        # StateOperatorResult is a Pydantic model — serialize cleanly
        if hasattr(result, "model_dump"):
            return {"ok": True, "result": result.model_dump(mode="json")}
        return {"ok": True, "result": str(result) if result is not None else None}

    def rewind_snapshots(self) -> list[dict[str, Any]]:
        """Return user-addressable history snapshots for Lens rewind UI."""
        history = self._agent.history
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[rewind] pending snapshot flush skipped", exc_info=True)
        out: list[dict[str, Any]] = []
        for index, snapshot in enumerate(getattr(history, "snapshots", []) or []):
            out.append({
                "index": index,
                "id": getattr(snapshot, "id", ""),
                "message_cycle": getattr(snapshot, "message_cycle", 0),
                "trigger": getattr(snapshot, "trigger", ""),
                "turn_id": getattr(snapshot, "turn_id", ""),
                "timestamp": getattr(snapshot, "timestamp", None).isoformat()
                if getattr(snapshot, "timestamp", None) is not None
                else None,
                "provider_name": getattr(snapshot, "provider_name", None),
            })
        return out

    def message_turn_first_seen_index(self) -> dict[str, dict[str, Any]]:
        """Index when each message_turn first appears across history cycles.

        PACT depth is present-oriented (`d0` is now), but forks and chat
        hydration need birth-oriented lookup. The cheap invariant is: iterate
        persisted cycle snapshots in order, inspect message turns only, and
        record the first cycle/snapshot/position where a turn id appears.
        Later snapshots can repeat the same turn; the first-seen entry stays
        stable and becomes the reconstruction/fork anchor.
        """
        history = self._agent.history
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[first-seen] pending snapshot flush skipped", exc_info=True)

        index: dict[str, dict[str, Any]] = {}
        for snapshot_index, snapshot in enumerate(getattr(history, "snapshots", []) or []):
            cycle = getattr(snapshot, "message_cycle", snapshot_index)
            snapshot_id = getattr(snapshot, "id", None)
            timestamp = getattr(snapshot, "timestamp", None)
            timestamp_iso = timestamp.isoformat() if hasattr(timestamp, "isoformat") else None
            for position, turn in enumerate(self._message_turns_from_snapshot(snapshot)):
                turn_id = str(turn.get("id") or "")
                if not turn_id or turn_id in index:
                    continue
                index[turn_id] = {
                    "message_turn_id": turn_id,
                    "role": turn.get("role") if turn.get("role") in {"user", "assistant"} else None,
                    "depth": turn.get("depth"),
                    "cycle": cycle,
                    "first_seen_cycle": cycle,
                    "first_seen_snapshot": snapshot_id,
                    "first_seen_snapshot_index": snapshot_index,
                    "first_seen_position": position,
                    "timestamp": timestamp_iso,
                    "parent_id": turn.get("parent_id"),
                }
        return index

    def ensure_rewind_history(self, session_dir: Path) -> bool:
        """Ensure the agent has persisted trace checkpoints loaded.

        Branch/edit rewinding is backed by transaction trace boundaries. Lens
        asks Egregore to load the session's trace head/current PACT path; old
        snapshot stacks are not a supported fallback.
        """
        meta_path = session_dir / "meta.json"
        if not meta_path.exists():
            return False
        try:
            meta = json.loads(meta_path.read_text())
        except Exception:
            logger.exception("[rewind] failed to read session meta: %s", meta_path)
            return False

        history_path = meta.get("history_path")
        history = self._agent.history
        current_count = len(getattr(history, "trace_checkpoints", []) or [])
        if current_count > 0:
            return True
        if not history_path or not Path(history_path).exists():
            logger.warning(
                "[rewind] cannot load trace history for %s; history_path missing: %r",
                session_dir.name,
                history_path,
            )
            return False

        logger.info(
            "[rewind] loading trace history for %s (current=%s path=%s)",
            session_dir.name,
            current_count,
            history_path,
        )
        ok = history.load_history(history_path)
        logger.info(
            "[rewind] trace history load for %s returned %s (trace_checkpoints=%s)",
            session_dir.name,
            ok,
            len(getattr(history, "trace_checkpoints", []) or []),
        )
        return bool(ok)

    def resolve_rewind_target_for_message(
        self,
        message_id: str,
        *,
        mode: str = "before",
    ) -> dict[str, Any]:
        """Resolve a message turn id to the best rewind snapshot target.

        Message turn ids are structural PACT ids, so the same id appears
        in every later snapshot until it falls out of context. The useful
        boundary is the first snapshot where the id appears: that is the
        earliest point where the message entered the saved context. `before`
        returns the immediately preceding snapshot so editing can replace
        the message; `at` returns that first containing snapshot.
        """
        history = self._agent.history
        snapshots = list(getattr(history, "snapshots", []) or [])
        normalized_mode = "at" if mode == "at" else "before"
        target_id = str(message_id or "").strip()
        if not target_id:
            return {
                "target": None,
                "mode": normalized_mode,
                "message_id": target_id,
                "reason": "missing_message_id",
            }

        resolve_node = getattr(history, "resolve_rewind_target_for_node", None)
        if callable(resolve_node):
            resolved = resolve_node(target_id, mode=normalized_mode, node_type="message_turn")
            if resolved.get("target") is not None or resolved.get("reason") != "node_id_not_found":
                birth = resolved.get("birth") or {}
                first_index = resolved.get("first_snapshot_index")
                first_ids: list[str] = []
                if isinstance(first_index, int) and 0 <= first_index < len(snapshots):
                    first_ids = self._message_turn_ids_from_snapshot(snapshots[first_index])
                return {
                    "target": resolved.get("target"),
                    "target_index": resolved.get("target_index"),
                    "mode": normalized_mode,
                    "message_id": target_id,
                    "first_snapshot_id": resolved.get("first_snapshot_id"),
                    "first_snapshot_index": first_index,
                    "first_snapshot_message_cycle": resolved.get("first_snapshot_message_cycle"),
                    "message_is_latest_in_first_snapshot": bool(first_ids and first_ids[-1] == target_id),
                    "message_turn_ids": first_ids,
                    "snapshot_count": resolved.get("snapshot_count") or len(snapshots),
                    "reason": resolved.get("reason"),
                    "node_birth": birth,
                }

        first_seen = self.message_turn_first_seen_index().get(target_id)
        first_index = (
            int(first_seen["first_seen_snapshot_index"])
            if first_seen and isinstance(first_seen.get("first_seen_snapshot_index"), int)
            else None
        )
        first_ids = (
            self._message_turn_ids_from_snapshot(snapshots[first_index])
            if first_index is not None and 0 <= first_index < len(snapshots)
            else []
        )

        if first_index is None:
            return {
                "target": None,
                "mode": normalized_mode,
                "reason": "message_id_not_found",
                "message_id": target_id,
                "snapshot_count": len(snapshots),
            }

        containing_snapshot = snapshots[first_index]
        if normalized_mode == "before":
            target_index = first_index - 1
        else:
            target_index = first_index

        target_snapshot = snapshots[target_index] if target_index >= 0 else None
        return {
            "target": getattr(target_snapshot, "id", None) if target_snapshot is not None else None,
            "target_index": target_index if target_snapshot is not None else None,
            "mode": normalized_mode,
            "message_id": target_id,
            "first_snapshot_id": getattr(containing_snapshot, "id", None),
            "first_snapshot_index": first_index,
            "first_snapshot_message_cycle": getattr(containing_snapshot, "message_cycle", None),
            "message_is_latest_in_first_snapshot": bool(first_ids and first_ids[-1] == target_id),
            "message_turn_ids": first_ids,
            "snapshot_count": len(snapshots),
            "node_birth": first_seen,
        }

    @staticmethod
    def _message_turns_from_snapshot(snapshot: Any) -> list[dict[str, Any]]:
        tree = getattr(snapshot, "pact_tree", None)
        if not isinstance(tree, dict):
            return []

        ah_node = LensAgent._find_active_message_turn(tree)
        historical = LensAgent._historical_message_turns(tree)
        ordered = sorted(historical, key=LensAgent._message_turn_order_key)
        if isinstance(ah_node, dict):
            ordered.append(ah_node)
        return [node for node in ordered if isinstance(node, dict)]

    @staticmethod
    def _message_turn_depth(node: Any) -> int:
        if isinstance(node, dict):
            raw = node.get("pact_depth") or node.get("depth") or 0
        else:
            raw = getattr(node, "pact_depth", None)
            if raw is None:
                raw = getattr(node, "depth", 0)
        try:
            return int(raw or 0)
        except Exception:
            return 0

    @staticmethod
    def _message_turn_created_ns(node: Any) -> int:
        if isinstance(node, dict):
            raw = node.get("created_at_ns") or 0
        else:
            raw = getattr(node, "created_at_ns", 0)
        try:
            return int(raw or 0)
        except Exception:
            return 0

    @staticmethod
    def _message_turn_created_ms(node: Any, fallback: int) -> int:
        ns = LensAgent._message_turn_created_ns(node)
        return ns // 1_000_000 if ns > 0 else fallback

    @staticmethod
    def _message_turn_order_key(node: Any) -> tuple[int, int, int]:
        """Chronological display order for PACT depth-addressed turns.

        PACT depth is present-oriented: `d0` is the current turn and positive
        depths grow older (`dN ... d2 d1 d0`). Chat hydration must therefore
        render positive depths descending, with `d0` last.
        """

        depth = LensAgent._message_turn_depth(node)
        created = LensAgent._message_turn_created_ns(node)
        if depth > 0:
            return (0, -depth, created)
        if depth == 0:
            return (1, 0, created)
        return (2, depth, created)

    @staticmethod
    def _find_active_message_turn(node: dict[str, Any]) -> dict[str, Any] | None:
        if (node.get("componentType") or node.get("nodeType")) == "^ah":
            return node
        for child in node.get("children", []) or []:
            if not isinstance(child, dict):
                continue
            found = LensAgent._find_active_message_turn(child)
            if found is not None:
                return found
        return None

    @staticmethod
    def _historical_message_turns(node: dict[str, Any]) -> list[dict[str, Any]]:
        turns: list[dict[str, Any]] = []
        for child in node.get("children", []) or []:
            if not isinstance(child, dict):
                continue
            node_type = child.get("componentType") or child.get("nodeType")
            if node_type == "^ah":
                continue
            if node_type == "message_turn":
                turns.append(child)
                continue
            turns.extend(LensAgent._historical_message_turns(child))
        return turns

    @staticmethod
    def _message_turn_ids_from_snapshot(snapshot: Any) -> list[str]:
        return [
            str(node.get("id"))
            for node in LensAgent._message_turns_from_snapshot(snapshot)
            if node.get("id")
        ]

    def rewind_to(
        self,
        target: int | str,
        *,
        context_only: bool | str = True,
        freeze_components: str | list[str] | None = None,
        materialize_components: str | list[str] | None = None,
        reason: str | None = None,
        actor: str = "user",
        fork_session_id: str | None = None,
    ) -> dict[str, Any]:
        """Fork this agent to a previous snapshot and adopt the fork identity.

        Egregore's core rewind mutates the live Agent into a forked session.
        Lens also needs the fork to become a distinct Lens session, so after
        core returns the fork id we move the Agent/ContextHistory identity to
        that id. The parent Lens session stays restorable from its previous
        saved meta/history.
        """
        history = self._agent.history
        logger.info(
            "[branch] LensAgent.rewind_to target=%r requested_fork=%s history=%s parent=%s",
            target,
            fork_session_id,
            getattr(history, "id", None),
            getattr(history, "parent_id", None),
        )
        record = history.rewind_to(
            target,
            context_only=context_only,
            freeze_components=freeze_components,
            materialize_components=materialize_components,
            reason=reason,
            actor=actor,
            fork_session_id=fork_session_id,
        )
        if not record:
            raise RuntimeError(f"rewind failed for target {target!r}")

        fork_session_id = record.get("fork_session_id")
        if isinstance(fork_session_id, str) and fork_session_id:
            self._adopt_rewind_fork_identity(fork_session_id, history)
            logger.info(
                "[branch] LensAgent adopted fork identity fork=%s parent=%s",
                fork_session_id,
                getattr(self._agent.history, "parent_id", None),
            )
        return record

    def _adopt_rewind_fork_identity(self, fork_session_id: str, old_history: Any) -> None:
        """Make the fork a first-class Agent/History identity for Lens."""
        try:
            from egregore.core.context_management.history.context_history import ContextHistory

            new_history = ContextHistory(
                folder=getattr(old_history, "folder_name", "default"),
                max_retries=getattr(old_history, "max_retries", 3),
                enable_logging=getattr(old_history, "enable_logging", True),
                id=fork_session_id,
                parent_id=getattr(old_history, "parent_id", None),
                agent_id=fork_session_id,
                agent=self._agent,
            )
            new_history.trace_checkpoints = list(getattr(old_history, "trace_checkpoints", []) or [])
            new_history._trace_checkpoints_by_id = {
                getattr(trace, "id", ""): trace
                for trace in new_history.trace_checkpoints
                if getattr(trace, "id", None)
            }
            if hasattr(old_history, "_node_birth_index"):
                new_history._node_birth_index = dict(getattr(old_history, "_node_birth_index", {}) or {})
            new_history.execution_groups = dict(getattr(old_history, "execution_groups", {}) or {})
            new_history.groups_by_trace = dict(getattr(old_history, "groups_by_trace", {}) or {})
            new_history.groups_by_turn = dict(getattr(old_history, "groups_by_turn", {}) or {})

            self._agent.agent_id = fork_session_id
            self._agent.session_id = fork_session_id
            self._agent._context_history = new_history
            try:
                self._agent.tool_executor.set_context_history(new_history)
            except Exception:
                logger.debug("[rewind] tool executor history rebinding failed", exc_info=True)

            ctx = getattr(self._agent.context, "_context", self._agent.context)
            if ctx is not None:
                try:
                    ctx._agent_id = fork_session_id
                except Exception:
                    pass
                set_history = getattr(ctx, "_set_context_history", None)
                if callable(set_history):
                    set_history(new_history)
                manager = getattr(ctx, "context_manager", None)
                if manager is not None:
                    setattr(manager, "context_history", new_history)
        except Exception:
            logger.exception("[rewind] failed to adopt fork identity %s", fork_session_id)
            raise

    def chat_messages(self) -> list[dict[str, Any]]:
        """Walk the agent's context depth array and emit the message
        stream in chat-friendly shape: [{id, role, content, timestamp}].

        Used by the frontend after a session restore to repopulate the
        chat pane. We walk the *context* (not the thread) because context
        is what the substrate restore actually rebuilds — restored agents
        come back with messages in the depth array via add_user/
        add_assistant replay; the ProviderThread isn't replayed (it's
        runtime-only state that the LLM call populates, not part of the
        persisted snapshot).
        """
        out: list[dict[str, Any]] = []
        try:
            ctx = getattr(self._agent.context, "_context", self._agent.context)
            content = getattr(ctx, "content", None)
            if content is None:
                logger.warning("[chat_messages] ctx.content is None")
                return out

            # Depth components are present-oriented: -1 (system), 0
            # (active/current), 1, 2, … (older as depth grows). Render
            # message turns as dN ... d2 d1 d0.
            turns: list[Any] = []
            ah_turn: Any = None
            seen_types: dict[str, int] = {}
            for c in content:
                t = getattr(c, "type", type(c).__name__)
                seen_types[t] = seen_types.get(t, 0) + 1
                if getattr(c, "type", None) != "message_turn":
                    continue
                if getattr(c, "depth", None) == 0:
                    ah_turn = c
                else:
                    turns.append(c)
            logger.debug("[chat_messages] walked ctx.content: types=%s, found %d historical + %s active",
                         seen_types, len(turns), "1" if ah_turn else "0")
            ordered = sorted(turns, key=LensAgent._message_turn_order_key)
            if ah_turn is not None:
                ordered.append(ah_turn)

            for i, turn in enumerate(ordered):
                role = (getattr(turn, "role", None) or "").lower()
                if role not in ("user", "assistant"):
                    logger.debug("[chat_messages] skip turn[%d] role=%r", i, role)
                    continue
                text = self._extract_turn_text(turn)
                worker_visible_xml = self._worker_visible_xml_messages_from_turn(turn)
                if not text and not worker_visible_xml:
                    logger.warning("[chat_messages] turn[%d] role=%s extracted EMPTY text — content type=%s",
                                   i, role, type(getattr(turn, "content", None)).__name__)
                    continue
                # Use the message_turn's PACT id so the frontend can
                # dedup across snapshot pushes. Fallback to position-
                # based id only when no PACT id available (shouldn't
                # happen in practice).
                turn_id = str(getattr(turn, "id", None) or f"turn-{i}")
                base_timestamp = LensAgent._message_turn_created_ms(
                    turn,
                    int(time.time() * 1000) + i,
                )
                if text:
                    out.append({
                        "id": turn_id,
                        "role": role,
                        "content": text,
                        "timestamp": base_timestamp,
                    })
                for xml_index, message in enumerate(worker_visible_xml):
                    message.setdefault("timestamp", base_timestamp + xml_index + 1)
                    out.append(message)
            logger.debug("[chat_messages] returning %d messages (skipped %d turns)",
                         len(out), len(ordered) - len(out))
        except Exception:
            logger.exception("chat_messages failed")
        return out

    # Component types that are NOT plain conversational text. Tool calls
    # carry serialized JSON args (egregore stores `content = json.dumps(
    # parameters)` for selector-search, so a naive walker grabs the JSON
    # as text). Tool/scaffold results carry execution output. Including
    # them in chat repopulation makes restored sessions show garbled
    # streams of `{"command": "..."}` and `<shell>...</shell>` blobs.
    #
    # Both pairs need to be listed because egregore has scaffold-specific
    # subclasses (ScaffoldCall extends ToolCall, ScaffoldResult extends
    # ToolResult) with different `.type` ClassVars. Almost every tool-use
    # in a Lens session goes through a scaffold, so missing scaffold_call
    # would let nearly all tool traffic leak into the chat panel.
    _NON_TEXT_COMPONENT_TYPES: set[str] = {
        "tool_call",
        "scaffold_call",
        "tool_result",
        "scaffold_result",
    }
    _WORKER_VISIBLE_XML_COMPONENT_TYPES: set[str] = {
        "internal_thought",
        "internal_thoughts",
        "notification",
    }

    @staticmethod
    def _is_worker_visible_xml_component(node: Any) -> bool:
        component_type = getattr(node, "type", None)
        if isinstance(component_type, str) and component_type in LensAgent._WORKER_VISIBLE_XML_COMPONENT_TYPES:
            return True
        node_type = getattr(node, "componentType", None) or getattr(node, "nodeType", None)
        if isinstance(node_type, str) and node_type in LensAgent._WORKER_VISIBLE_XML_COMPONENT_TYPES:
            return True
        metadata = getattr(node, "metadata", None)
        for attr in ("kind", "type"):
            value = getattr(metadata, attr, None)
            if isinstance(value, str) and value in LensAgent._WORKER_VISIBLE_XML_COMPONENT_TYPES:
                return True
        return False

    @staticmethod
    def _component_text(node: Any) -> str:
        content = getattr(node, "content", None)
        if isinstance(content, str) and content:
            return content
        if hasattr(content, "__iter__"):
            for child in content:
                found = LensAgent._component_text(child)
                if found:
                    return found
        return ""

    @staticmethod
    def _wrap_worker_visible_xml(node: Any, text: str) -> tuple[str, str, str] | None:
        stripped = text.strip()
        if not stripped:
            return None
        component_type = str(getattr(node, "type", None) or getattr(node, "componentType", None) or getattr(node, "nodeType", None) or "")
        if component_type in {"internal_thought", "internal_thoughts"}:
            if re.search(r"<internal_thoughts?(?:\s[^>]*)?>", stripped, re.I):
                return stripped, "internal_thought", "internal_thoughts"
            return (
                "<internal_thoughts>\n" + html.escape(stripped) + "\n</internal_thoughts>",
                "internal_thought",
                "internal_thoughts",
            )
        if component_type == "notification":
            if re.search(r"<notification(?:\s[^>]*)?>", stripped, re.I):
                return stripped, "notification", "notification"
            return (
                "<notification>\n" + html.escape(stripped) + "\n</notification>",
                "notification",
                "notification",
            )
        return None

    @staticmethod
    def _worker_visible_xml_messages_from_turn(turn: Any) -> list[dict[str, Any]]:
        messages: list[dict[str, Any]] = []
        content = getattr(turn, "content", None)
        if content is None:
            return messages

        def visit(node: Any) -> None:
            if LensAgent._is_worker_visible_xml_component(node):
                rendered = LensAgent._wrap_worker_visible_xml(node, LensAgent._component_text(node))
                if rendered is not None:
                    xml_content, render_kind, xml_kind = rendered
                    metadata = getattr(node, "metadata", None)
                    messages.append({
                        "id": str(getattr(node, "id", None) or f"{getattr(turn, 'id', 'turn')}-xml-{len(messages)}"),
                        "role": "assistant",
                        "content": xml_content,
                        "timestamp": LensAgent._message_turn_created_ms(
                            node,
                            LensAgent._message_turn_created_ms(turn, int(time.time() * 1000)) + len(messages) + 1,
                        ),
                        "metadata": metadata if isinstance(metadata, dict) else {},
                        "chat_kind": "worker_chat",
                        "render_kind": render_kind,
                        "xml_kind": xml_kind,
                    })
                return
            if LensAgent._is_non_text_component(node):
                return
            sub_content = getattr(node, "content", None)
            if hasattr(sub_content, "__iter__") and not isinstance(sub_content, str):
                for child in sub_content:
                    visit(child)

        for sub in content:
            visit(sub)
        return messages

    @staticmethod
    def _is_non_text_component(node: Any) -> bool:
        metadata = getattr(node, "metadata", None)
        aux = getattr(metadata, "aux", None) if metadata is not None else None
        if isinstance(aux, dict) and aux.get("scaffold") == "true":
            return True
        component_type = getattr(node, "type", None)
        return isinstance(component_type, str) and component_type in LensAgent._NON_TEXT_COMPONENT_TYPES

    @staticmethod
    def _extract_turn_text(turn: Any) -> str:
        """Walk a message_turn → message_container → text_content leaf
        and return the text body. Mirrors the helper egregore uses on
        the restore side, but in-memory (not dict-based).

        SKIPS scaffold subtrees AND tool_call/tool_result components.
        - Scaffolds (Shell with position="active", any non-system mount)
          render XML into the same message_turn as the user/assistant text;
          without filtering, the XML envelope leaks into the chat UI as
          if the user typed it. Detected via `metadata.aux['scaffold']`.
        - Tool calls carry the serialized JSON args; tool results carry
          execution output. Both share the message_turn but neither is
          conversational text. Detected via component `.type` against the
          known set so the chat repopulation only surfaces actual prose.
        """
        def _is_scaffold(node) -> bool:
            md = getattr(node, "metadata", None)
            if md is None:
                return False
            aux = getattr(md, "aux", None)
            if not isinstance(aux, dict):
                return False
            return aux.get("scaffold") == "true"

        def _is_tool_traffic(node) -> bool:
            t = getattr(node, "type", None)
            return isinstance(t, str) and t in LensAgent._NON_TEXT_COMPONENT_TYPES

        def _skip(node) -> bool:
            return (
                _is_scaffold(node)
                or _is_tool_traffic(node)
                or LensAgent._is_worker_visible_xml_component(node)
            )

        content = getattr(turn, "content", None)
        if content is None:
            return ""
        for sub in content:
            if _skip(sub):
                continue
            sub_content = getattr(sub, "content", None)
            if isinstance(sub_content, str):
                return sub_content
            if hasattr(sub_content, "__iter__"):
                for leaf in sub_content:
                    if _skip(leaf):
                        continue
                    t = getattr(leaf, "content", None)
                    if isinstance(t, str) and t:
                        return t
        return ""

    def _context_debug_snapshot(self, ctx: Any) -> dict[str, Any] | None:
        started = time.perf_counter()
        pact_tree = self._safe_context_pact(ctx)
        pact_ms = int(round((time.perf_counter() - started) * 1000))

        normalize_started = time.perf_counter()
        normalized_pact = _normalize_pact_tree(pact_tree)
        normalize_ms = int(round((time.perf_counter() - normalize_started) * 1000))

        total_ms = int(round((time.perf_counter() - started) * 1000))
        if total_ms > 100:
            logger.warning(
                "[context-debug] built PACT debug payload in %dms "
                "(pact=%dms normalize=%dms)",
                total_ms,
                pact_ms,
                normalize_ms,
            )

        argument_values: dict[str, Any] = {}
        argument_sources: dict[str, Any] = {}
        try:
            state = getattr(self._agent, "state", None)
            get_argument_values = getattr(state, "get_argument_values", None)
            if callable(get_argument_values):
                argument_values = dict(get_argument_values())
            argument_sources = dict(getattr(state, "_argument_sources", {}) or {})
        except Exception:
            logger.exception("[context-debug] resolved argument values unavailable")

        bus_messages: list[dict[str, Any]] = []
        try:
            bus = getattr(self._agent, "_bus_engine", None)
            snapshot = getattr(bus, "snapshot", None)
            if callable(snapshot):
                bus_messages = project_bus_messages(snapshot()[-400:], include_payload=False)
        except Exception:
            logger.exception("[context-debug] bus projection unavailable")

        component_projection = self._context_component_projection(ctx)
        return {
            "pact": pact_tree,
            "normalized_pact": normalized_pact,
            "component_projection": component_projection,
            "component_transactions": (
                component_projection.get("component_transactions")
                if isinstance(component_projection, dict)
                else []
            ),
            "overseer": _overseer_from_component_projection(component_projection),
            "provider_request": self._last_wire_request(),
            "provider_request_log": list(self._outbound_ai_request_log),
            "bus_messages": bus_messages,
            "argument_values": _safe_jsonable(argument_values, max_depth=8),
            "argument_sources": _safe_jsonable(argument_sources, max_depth=4),
        }

    def snapshot(
        self,
        *,
        include_context_debug: bool = False,
        fast_usage: bool = False,
        include_file_tree: bool = True,
    ) -> dict[str, Any]:
        """Serialize context tree + token usage + provider for the inspector."""
        snapshot_started_at = time.perf_counter()
        ctx = getattr(self._agent.context, "_context", self._agent.context)
        serialize_started_at = time.perf_counter()
        snap = serialize_context(ctx, include_file_tree=include_file_tree)
        serialize_ms = int((time.perf_counter() - serialize_started_at) * 1000)

        # The panel UI reads scaffold state from snapshots. Pact owns the
        # durable context boundary, but the live scaffold instances own the
        # freshly mutated state during a turn, so expose those instances here
        # and de-dupe against any scaffold records already found in the tree.
        runtime_scaffold_started_at = time.perf_counter()
        self._expose_runtime_scaffold_state(
            snap,
            include_file_tree=include_file_tree,
        )
        runtime_scaffold_ms = int((time.perf_counter() - runtime_scaffold_started_at) * 1000)

        usage_started_at = time.perf_counter()
        snap["usage"] = self._usage_summary(include_loaded=not fast_usage)
        usage_ms = int((time.perf_counter() - usage_started_at) * 1000)
        snap["provider"] = self._provider
        if include_context_debug:
            try:
                snap["context_debug"] = self._context_debug_snapshot(ctx)
            except Exception:
                logger.exception("[snapshot] context explorer debug snapshot failed")

        pact_tree = None
        tool_projection_started_at = time.perf_counter()
        try:
            pact_tree = self._safe_context_pact(ctx)
            snap["tool_calls"] = tool_calls_from_pact(pact_tree)
        except Exception:
            logger.exception("[snapshot] PACT tool projection failed; tool_calls omitted")
            snap["tool_calls"] = []
        tool_projection_ms = int(
            (time.perf_counter() - tool_projection_started_at) * 1000
        )

        # Full chat-shaped message thread. Frontend reads this each
        # snapshot and reconciles its chat history against it — so the
        # UI sees mid-turn assistant messages (between tool calls) live
        # without needing per-message hooks/events. Snapshots already
        # push at every safe checkpoint; this rides the same channel.
        chat_started_at = time.perf_counter()
        try:
            snap["messages"] = self.chat_messages()
            if not snap["messages"] and isinstance(pact_tree, dict):
                snap["messages"] = _artifact_messages_from_pact(pact_tree)
        except Exception:
            logger.exception("[snapshot] chat_messages failed; messages omitted")
            snap["messages"] = []
        chat_ms = int((time.perf_counter() - chat_started_at) * 1000)
        total_ms = int((time.perf_counter() - snapshot_started_at) * 1000)
        if total_ms > 100:
            logger.info(
                "[boot-timing] snapshot total=%dms serialize=%dms runtime_scaffolds=%dms usage=%dms chat=%dms pact_tools=%dms",
                total_ms,
                serialize_ms,
                runtime_scaffold_ms,
                usage_ms,
                chat_ms,
                tool_projection_ms,
            )
        return snap

    def _expose_runtime_scaffold_state(
        self,
        snapshot: dict[str, Any],
        *,
        include_file_tree: bool = True,
    ) -> None:
        """Add actual mounted scaffold state to a live snapshot.

        This is deliberately a state exposure path, not a replay path: the
        source is each scaffold object's current ``state``.
        """
        from .context_serializer import _serialize_scaffold, _is_scaffold

        seen_ids = {str(s.get("id")) for s in snapshot.get("scaffolds", []) if isinstance(s, dict)}
        seen_types = {str(s.get("type")) for s in snapshot.get("scaffolds", []) if isinstance(s, dict)}
        for sc in self._scaffolds:
            if not _is_scaffold(sc):
                continue
            sid = str(getattr(sc, "id", "") or "")
            scaffold_type = str(getattr(sc, "type", type(sc).__name__) or "")
            if sid and sid in seen_ids:
                continue
            if not sid and scaffold_type and scaffold_type in seen_types:
                continue
            try:
                row = _serialize_scaffold(sc, include_file_tree=include_file_tree)
            except Exception:
                logger.exception("Failed to serialize runtime scaffold %s", sid or scaffold_type)
                continue
            snapshot.setdefault("scaffolds", []).append(row)
            if sid:
                seen_ids.add(sid)
            if scaffold_type:
                seen_types.add(scaffold_type)

    def context_explorer_snapshot(self, selector: int | str = "current") -> dict[str, Any]:
        """Return a Context Explorer snapshot for the live or historical PACT tree."""
        normalized = str(selector or "current")
        if normalized in {"current", "live", "now"}:
            snap = self.snapshot(include_context_debug=False)
            ctx = getattr(self._agent.context, "_context", self._agent.context)
            snap["context_debug"] = self._context_debug_snapshot(ctx)
            snap["message_turn_first_seen"] = self.message_turn_first_seen_index()
            return snap

        history = self._agent.history
        try:
            flush = getattr(history, "flush", None)
            if callable(flush):
                flush(timeout=5.0)
        except Exception:
            logger.debug("[context-explorer] pending snapshot flush skipped", exc_info=True)

        snapshots = list(getattr(history, "snapshots", []) or [])
        if not snapshots:
            return self.context_explorer_snapshot("current")

        if normalized == "latest":
            index = len(snapshots) - 1
            historical = snapshots[index]
        else:
            index, historical = self._resolve_history_snapshot(normalized, snapshots)

        pact_tree = _safe_jsonable(getattr(historical, "pact_tree", None), max_depth=18)
        messages = self._messages_from_pact_snapshot(historical)
        provider = getattr(historical, "provider_name", None) or self._provider
        return {
            "episode": getattr(historical, "message_cycle", index),
            "scaffolds": [],
            "history": [],
            "active": None,
            "provider": provider,
            "messages": messages,
            "message_turn_first_seen": self.message_turn_first_seen_index(),
            "usage": self._usage_summary(),
            "context_debug": {
                "pact": pact_tree,
                "normalized_pact": _normalize_pact_tree(pact_tree),
                "provider_request": None,
                "provider_request_log": [],
                "argument_values": {},
                "argument_sources": {},
                "snapshot": {
                    "index": index,
                    "id": getattr(historical, "id", None),
                    "message_cycle": getattr(historical, "message_cycle", None),
                    "trigger": getattr(historical, "trigger", None),
                    "turn_id": getattr(historical, "turn_id", None),
                    "timestamp": getattr(getattr(historical, "timestamp", None), "isoformat", lambda: None)(),
                    "provider_name": getattr(historical, "provider_name", None),
                },
            },
        }

    def _resolve_history_snapshot(
        self,
        selector: str,
        snapshots: list[Any],
    ) -> tuple[int, Any]:
        try:
            index = int(selector)
        except Exception:
            index = -1
        if 0 <= index < len(snapshots):
            return index, snapshots[index]
        for index, snapshot in enumerate(snapshots):
            if getattr(snapshot, "id", None) == selector:
                return index, snapshot
        raise KeyError(f"context snapshot not found: {selector}")

    def _safe_context_pact(self, ctx: Any) -> Any:
        try:
            to_pact = getattr(ctx, "to_pact", None)
            if callable(to_pact):
                return _safe_jsonable(to_pact(), max_depth=18)
        except Exception:
            logger.exception("[context-explorer] failed to render current PACT")
        return None

    def _context_component_projection(self, ctx: Any) -> dict[str, Any]:
        components: list[dict[str, Any]] = []
        transactions: list[dict[str, Any]] = []
        try:
            get_components = getattr(ctx, "pact_component_projections", None)
            if callable(get_components):
                raw_components = get_components()
                if isinstance(raw_components, list):
                    components = _safe_jsonable(raw_components, max_depth=10)
        except Exception:
            logger.exception("[context-explorer] failed to read PACT component projections")

        try:
            get_projection = getattr(ctx, "pact_canonical_projection", None)
            projection = get_projection() if callable(get_projection) else None
            raw_transactions = (
                projection.get("component_transactions")
                if isinstance(projection, dict)
                else None
            )
            if isinstance(raw_transactions, list):
                transactions = [
                    dict(item)
                    for item in raw_transactions[-200:]
                    if isinstance(item, dict)
                ]
        except Exception:
            logger.exception("[context-explorer] failed to read PACT component transactions")

        return {
            "schema": "egregore.pact.live_component_projection.v1",
            "source": "live_pact",
            "components": components,
            "component_transactions": _safe_jsonable(transactions, max_depth=10),
        }

    def _last_wire_request(self) -> Any:
        provider = getattr(self._agent, "_provider", None)
        getter = getattr(provider, "last_wire_request", None)
        if not callable(getter):
            return None
        try:
            return getter()
        except Exception:
            logger.exception("[context-explorer] failed to read last wire request")
            return None

    def _messages_from_pact_snapshot(self, snapshot: Any) -> list[dict[str, Any]]:
        pact_tree = getattr(snapshot, "pact_tree", None)
        if not isinstance(pact_tree, dict):
            return []
        return _artifact_messages_from_pact(pact_tree)

    def _extract_pact_turns(self, node: dict[str, Any]) -> list[dict[str, Any]]:
        class _Snapshot:
            pact_tree = node

        return self._message_turns_from_snapshot(_Snapshot())

    def _extract_pact_turn_text(self, node: dict[str, Any]) -> str | None:
        if (node.get("componentType") or node.get("nodeType")) == "text_content":
            org = node.get("org") if isinstance(node.get("org"), dict) else {}
            text = org.get("text") or node.get("content")
            return text if isinstance(text, str) and text else None
        for child in node.get("children", []) or []:
            if isinstance(child, dict):
                found = self._extract_pact_turn_text(child)
                if found:
                    return found
        return None

    def _usage_summary(self, *, include_loaded: bool = True) -> dict[str, Any]:
        """Per-turn + cumulative token counts derived from thread messages.

        Egregore's `agent.usage` sums tokens across *every history snapshot*,
        which double-counts: each snapshot holds the full context up to that
        turn, so the total grows roughly quadratically with conversation
        length. We bypass it and walk the thread directly — every message
        carries the API-reported usage from the call that produced it, so
        summing per-message gives honest cumulative spend, and the last
        ProviderResponse gives last-turn spend.
        """
        out = {
            "input": 0, "output": 0, "total": 0,
            "last_input": 0, "last_output": 0,
            "loaded": 0,
            "provider_requests": self._provider_request_count,
            "outbound_ai_requests": self._outbound_ai_request_count,
        }

        def apply_pending_usage() -> None:
            store = getattr(getattr(self._agent, "state", None), "store", {}) or {}
            input_by_cycle = store.get("pending_input_tokens") or {}
            output_by_cycle = store.get("pending_output_tokens") or {}
            if isinstance(input_by_cycle, dict):
                out["input"] = sum(int(v or 0) for v in input_by_cycle.values())
            if isinstance(output_by_cycle, dict):
                out["output"] = sum(int(v or 0) for v in output_by_cycle.values())
            out["total"] = out["input"] + out["output"]
            out["loaded"] = out["total"]

        try:
            if not include_loaded:
                apply_pending_usage()
                return out

            current = self._agent.thread.current  # ProviderThread snapshot
            messages = getattr(current, "messages", []) or []

            last_response_usage = None
            for msg in messages:
                u = getattr(msg, "usage", None)
                if u is None:
                    continue
                out["input"] += int(getattr(u, "input_tokens", 0) or 0)
                out["output"] += int(getattr(u, "output_tokens", 0) or 0)
                # Track the most-recent provider response's usage as "last turn"
                if type(msg).__name__ == "ProviderResponse":
                    last_response_usage = u

            out["total"] = out["input"] + out["output"]

            if last_response_usage is not None:
                out["last_input"] = int(getattr(last_response_usage, "input_tokens", 0) or 0)
                out["last_output"] = int(getattr(last_response_usage, "output_tokens", 0) or 0)

            # Currently-loaded estimate — what's actually in the post-retention
            # thread right now (after tool-call nuking, scaffold collapsing,
            # render-time pruning). Cumulative numbers above grow forever; this
            # one shrinks when context is compacted. Heuristic: chars/4.
            out["loaded"] = self._estimate_loaded_chars(messages) // 4
        except Exception as exc:
            if self._is_mid_turn_provider_projection_error(exc):
                apply_pending_usage()
                logger.debug("usage summary skipped while provider thread has unpaired tools")
            else:
                logger.exception("usage summary failed")

        return out

    @staticmethod
    def _is_mid_turn_provider_projection_error(exc: Exception) -> bool:
        current: BaseException | None = exc
        while current is not None:
            message = str(current)
            if (
                "Readonly ProviderThread render failed" in message
                or "provider projection refuses to emit" in message
                or "tool call(s) unpaired" in message
            ):
                return True
            current = current.__cause__ or current.__context__
        return False

    @staticmethod
    def _estimate_loaded_chars(messages: list) -> int:
        """Sum char length of all message-part text in the live thread.
        Cheap chars/4 → tokens approximation lives at the call site."""
        total = 0
        for msg in messages:
            for part in getattr(msg, "content", []) or []:
                # ContentBlock subclasses (TextContent, ClientToolResponse, etc.)
                # all carry a `content: str` field.
                text = getattr(part, "content", None)
                if isinstance(text, str):
                    total += len(text)
                # ProviderToolCall has no content field — count name + params
                tool_name = getattr(part, "tool_name", None)
                if isinstance(tool_name, str):
                    total += len(tool_name)
                params = getattr(part, "parameters", None)
                if isinstance(params, dict):
                    try:
                        total += len(json.dumps(params))
                    except Exception:
                        pass
        return total

    def _emit_pending_assistant_text(self) -> None:
        """Push any not-yet-emitted text from each provider response in
        the live context out via the on_token callback. Called from the
        tool.pre_call hook (so mid-turn replies surface live before the
        tool fires) and at the end of acall/call (to flush the final reply).

        Why this exists: acall/call modes don't stream tokens. Without
        emitting at these checkpoints, the UI sees nothing from the model
        until the entire turn completes — so mid-turn assistant text
        ("Let me check that file…") never renders.

        Per-response char counter ensures we only emit the *new* delta
        each time, not the full text repeatedly across hops.
        """
        cb = self._token_cb
        if cb is None:
            return
        try:
            ctx = getattr(self._agent.context, "_context", self._agent.context)
            content = getattr(ctx, "content", None)
            if content is None:
                return
            # Walk the active turn (d0) for ProviderResponse components.
            # Multi-hop turns have multiple at d0; we want each one's
            # latest text content.
            from egregore.core.messaging import ProviderResponse  # type: ignore
            for depth_node in content:
                inner = getattr(depth_node, "content", None)
                if inner is None or isinstance(inner, str):
                    continue
                for child in inner:
                    if not isinstance(child, ProviderResponse):
                        continue
                    rid = str(getattr(child, "id", id(child)))
                    opaque_reasoning_count = _extract_provider_reasoning_opaque_count(child)
                    if opaque_reasoning_count and rid not in self._emitted_response_opaque_reasoning:
                        self._emitted_response_opaque_reasoning.add(rid)
                        try:
                            cb({
                                "delta": "opaque",
                                "channel": "reasoning",
                                "visibility": "opaque",
                            })
                        except Exception:
                            logger.exception("on_token opaque provider reasoning emit failed")
                    reasoning = _extract_provider_reasoning_text(child) or ""
                    reasoning_already = self._emitted_response_reasoning_chars.get(rid, 0)
                    if len(reasoning) > reasoning_already:
                        delta = reasoning[reasoning_already:]
                        self._emitted_response_reasoning_chars[rid] = len(reasoning)
                        try:
                            cb({"delta": delta, "channel": "reasoning"})
                        except Exception:
                            logger.exception("on_token provider reasoning emit failed")
                    text = _extract_text(child) or ""
                    already = self._emitted_response_chars.get(rid, 0)
                    if len(text) > already:
                        delta = text[already:]
                        self._emitted_response_chars[rid] = len(text)
                        try:
                            cb(delta)
                        except Exception:
                            logger.exception("on_token emit failed")
        except Exception:
            logger.exception("_emit_pending_assistant_text walk failed")

    async def _refresh_oauth_provider_token(self) -> None:
        """Refresh live OAuth provider config before a send.

        The agent may have been mounted with a Claude Code access token that
        later expired. Updating the provider's config in place lets existing
        restored sessions keep running without a full agent rebuild.
        """
        if not self._oauth_requested:
            return

        from . import auth as _cc_auth

        token = await _cc_auth.get_valid_anthropic_oauth_token()
        if not token:
            raise RuntimeError(
                "Claude Code OAuth token is expired and could not be refreshed. "
                "Open Claude Code and sign in again, then retry in Lens."
            )

        provider = getattr(self._agent, "_provider", None)
        provider_config = getattr(provider, "config", None)
        if isinstance(provider_config, dict):
            provider_config["oauth_requested"] = True
            provider_config["auth_token"] = token
            provider_config["api_key"] = None

        agent_config = getattr(self._agent, "_agent_config", None)
        agent_provider_config = getattr(agent_config, "provider_config", None)
        if isinstance(agent_provider_config, dict):
            agent_provider_config["oauth_requested"] = True
            agent_provider_config["auth_token"] = token
            agent_provider_config["api_key"] = None

    async def send(
        self,
        content: str,
        mode: str = "call",
        session_id: str | None = None,
        turn_id: str | None = None,
        on_token: Callable[[Any], None] | None = None,
        on_tool_event: Callable[[dict], None] | None = None,
        on_snapshot: Callable[[dict], None] | None = None,
        on_overseer_event: Callable[[dict], None] | None = None,
        on_overseer_step_choice: Callable[[dict], Awaitable[str | None]] | None = None,
        queue_priority: str = "normal",
        queue_source: str = "user",
        queue_kind: str = "message",
        replay_of_turn_id: str | None = None,
    ) -> str:
        """Send a user message and return the assistant's final reply.

        Lens uses Egregore's typed events API as the single turn protocol.
        UI labels are intentionally small:
          - "call"   -> agent.events(..., mode="acall")
          - "stream" -> agent.events(..., mode="acall")
        Older values ("acall", "astream", "events") are accepted as aliases so
        saved sessions/profiles keep working while the UI converges.

        Provider token streaming is not yet equivalent to the full task loop:
        some streamed provider responses return plain text with no tool-use
        chunks, so there is nothing for the orchestrator to execute. Until that
        path is reliable, Lens routes the stream UI through the tool-safe loop.

        Mid-turn user steering is routed through the Egregore session queue by
        the Lens session runner. `Context.queue_injection(...)` remains a
        lower-level scaffold/auxiliary notification primitive, not the normal
        chat transport.
        """
        # Tool/snapshot UI is now driven from agent.events(...). The hook
        # bridge can stay registered globally, but leaving these per-turn
        # callbacks unset prevents duplicate tool chips.
        self._tool_event_cb = None
        self._snapshot_cb = None
        self._overseer_event_cb = on_overseer_event
        self._overseer_step_choice_cb = on_overseer_step_choice
        previous_turn_id = self._active_provider_turn_id
        self._active_provider_turn_id = turn_id
        outbound_token = _ACTIVE_OUTBOUND_COUNTER.set(
            self._record_outbound_ai_request_start
        )
        try:
            await self._refresh_oauth_provider_token()

            event_mode = _normalise_lens_send_mode(mode)
            parts: list[str] = []
            for attempt in range(1, LENS_SEND_MAX_ATTEMPTS + 1):
                attempt_parts: list[str] = []
                attempt_had_visible_output = False
                attempt_had_agent_event = False
                provider_requests_before = self._provider_request_count
                outbound_requests_before = self._outbound_ai_request_count
                try:
                    agent_error: str | None = None
                    async with self._agent.session(session_id=session_id) as session:
                        stream = session.send(
                            content,
                            mode=event_mode,
                            verbose=True,
                            _queue_priority=queue_priority,
                            _queue_source=queue_source,
                            _queue_kind=queue_kind,
                            _replay_of_turn_id=replay_of_turn_id,
                        )
                        if not hasattr(stream, "__aiter__"):
                            raise TypeError(
                                f"agent.session(...).send(...) returned non-async-iterable {type(stream).__name__}"
                            )
                        async for ev in stream:
                            attempt_had_agent_event = True
                            before_chars = sum(len(part) for part in attempt_parts)
                            updates_visible_state = _event_updates_visible_state(ev)
                            _absorb_agent_event(
                                ev,
                                attempt_parts,
                                on_token=on_token,
                                on_tool_event=on_tool_event,
                            )
                            after_chars = sum(len(part) for part in attempt_parts)
                            if updates_visible_state or after_chars > before_chars:
                                attempt_had_visible_output = True
                            if on_snapshot is not None and updates_visible_state:
                                try:
                                    on_snapshot(self.snapshot())
                                except Exception:
                                    logger.exception("event snapshot push failed")
                            err = _event_error_message(ev)
                            if err:
                                agent_error = err
                                break
                            if _event_interrupted(ev):
                                raise asyncio.CancelledError()

                    if agent_error:
                        raise RuntimeError(agent_error)
                    parts.extend(attempt_parts)
                    return "".join(parts)
                except Exception as exc:
                    attempt_sent_provider_request = (
                        self._provider_request_count > provider_requests_before
                        or self._outbound_ai_request_count > outbound_requests_before
                    )
                    if (
                        attempt >= LENS_SEND_MAX_ATTEMPTS
                        or attempt_had_visible_output
                        or attempt_had_agent_event
                        or attempt_sent_provider_request
                        or not _is_retryable_send_error(exc)
                    ):
                        raise
                    delay = LENS_SEND_RETRY_BASE_DELAY_SECONDS * attempt
                    logger.warning(
                        "[lens-io] send retrying after transient error attempt=%d/%d delay=%.2fs error=%s",
                        attempt,
                        LENS_SEND_MAX_ATTEMPTS,
                        delay,
                        exc,
                    )
                    await asyncio.sleep(delay)

            return "".join(parts)
        finally:
            _ACTIVE_OUTBOUND_COUNTER.reset(outbound_token)
            self._active_provider_turn_id = previous_turn_id
            self._tool_event_cb = None
            self._snapshot_cb = None
            self._overseer_event_cb = None
            self._overseer_step_choice_cb = None

    async def shutdown(self) -> None:
        try:
            await self._agent.shutdown()
        except Exception as e:
            logger.warning("Agent shutdown error: %s", e)

    # ----- settings -----------------------------------------------------

    # Single source of truth for the agent params Lens exposes in the
    # settings UI. Keeping this in one place stops the get/set surfaces
    # from drifting apart and makes adding a new field a one-line change.
    SETTINGS_FIELDS: tuple[str, ...] = (
        "instructions",
        "max_tool_executions",
        "max_tool_hops",
        "tool_retention",
        "token_budget",
        "reasoning",
        "reasoning_effort",
        "api_call_delay",
        "auxiliaries",
        "overseer_concurrency",
    )

    def get_settings(self) -> dict[str, Any]:
        """Return the current agent config as a flat dict keyed by field
        name. Includes immutable fields (provider, api_key, provider_config)
        as read-only so the UI can display them without re-querying.
        """
        cfg = self._agent._agent_config
        out: dict[str, Any] = {
            # Immutable surface — UI shows these read-only or routes
            # changes through full agent rebuild.
            "provider": cfg.provider,
            "scaffolds": [
                getattr(s, "type", type(s).__name__) for s in self._scaffolds
            ],
            # Mutable surface
            "instructions": self._raw_instructions,
            "max_tool_executions": cfg.max_tool_executions,
            "max_tool_hops": cfg.max_tool_hops,
            "tool_retention": cfg.tool_retention,
            "token_budget": getattr(cfg, "token_budget", None),
            "reasoning": cfg.reasoning,
            "reasoning_effort": getattr(cfg, "reasoning_effort", "auto"),
            "api_call_delay": cfg.api_call_delay,
            "auxiliaries": dict(self._auxiliary_profile_refs),
            "overseer_concurrency": getattr(cfg, "overseer_concurrency", "concurrent"),
        }
        return out

    def update_settings(self, updates: dict[str, Any]) -> dict[str, Any]:
        """Apply mutable-field updates via ConfigAccessor.

        Only fields in SETTINGS_FIELDS are honored; immutable fields
        (provider, scaffolds) require rebuilding the agent and are
        handled by init_agent / new_session at the Tauri-command layer,
        not here.

        Returns the post-update settings dict so the caller can refresh
        the UI without a separate get_settings round-trip.
        """
        for key, value in updates.items():
            if key not in self.SETTINGS_FIELDS:
                logger.debug("update_settings: ignoring unknown key %r", key)
                continue
            try:
                if key == "instructions":
                    # We re-augment with the scaffold preamble; the agent
                    # only ever sees the full composed string, but we
                    # store the raw user-supplied version for save/restore
                    # round-trips.
                    self._raw_instructions = value or DEFAULT_INSTRUCTIONS
                    full = self._compose_instructions(self._raw_instructions, self._scaffolds)
                    self._agent.config.set("instructions", full)
                elif key == "max_tool_hops" and value in (None, "", "default"):
                    self._agent.config.set(key, LENS_DEFAULT_MAX_TOOL_HOPS)
                elif key == "auxiliaries":
                    self._update_auxiliary_profiles(value)
                else:
                    self._agent.config.set(key, value)
            except Exception:
                logger.exception("update_settings: failed to set %r", key)
                raise
        return self.get_settings()

    def _update_auxiliary_profiles(self, refs: Any) -> None:
        """Hot-apply the kind-keyed Egregore auxiliary profile map."""
        next_refs = dict(refs or {}) if isinstance(refs, dict) else {}
        if next_refs == self._auxiliary_profile_refs:
            logger.info(
                "[auxiliary] profile refs unchanged agent=%s refs=%s; keeping mounted peers",
                self.agent_id,
                sorted(next_refs),
            )
            return
        auxiliary_instances, auxiliary_settings = _resolve_auxiliary_profiles(next_refs)
        cfg = self._agent._agent_config
        cfg.auxiliaries = auxiliary_instances
        for key, value in auxiliary_settings.items():
            if hasattr(cfg, key):
                setattr(cfg, key, value)
        self._auxiliary_profile_refs = next_refs
        reset_auxiliaries = getattr(self._agent, "_reset_overseer", None)
        if callable(reset_auxiliaries):
            reset_auxiliaries()
            logger.info(
                "[auxiliary] applied profile refs agent=%s refs=%s",
                self.agent_id,
                sorted(next_refs),
            )

    # ----- workspace cwd ------------------------------------------------

    def set_workspace_cwd(self, cwd: str) -> None:
        """Set the workspace cwd everywhere it needs to land.

        Writes to `agent.state.store['cwd']` (IPS — the source of truth)
        AND mirrors into each Shell scaffold's local
        `state.current_directory` / `state.cwd` fields. The mirror is
        required because Shell reads IPS at __init__ but that runs
        before the scaffold's `agent` reference is wired (during
        Agent.__init__'s scaffold-system bootstrap), so Shell's initial
        IPS read returns None and falls through to os.getcwd() — which
        in Lens is the desktop-app launch dir, not the user's
        workspace. This method is the catch-up.
        """
        try:
            abs_cwd = str(Path(cwd).expanduser().resolve())
        except Exception:
            abs_cwd = str(cwd)

        try:
            self._agent.state.store["cwd"] = abs_cwd
        except Exception:
            logger.exception("set_workspace_cwd: IPS write failed")
            return

        for s in self._scaffolds:
            if getattr(s, "type", None) == "shell":
                try:
                    s.state.current_directory = abs_cwd
                    s.state.cwd = abs_cwd
                except Exception:
                    logger.exception("set_workspace_cwd: shell sync failed")

    # ----- session persistence -----------------------------------------

    def save_session(self, session_dir: Path, title: str | None = None) -> dict[str, Any]:
        """Persist the agent's history + a meta sidecar into session_dir.

        Layout:
          {session_dir}/meta.json        provider, scaffolds, instructions, history_path
          {history_path}                 written by egregore under the Lens session root

        Returns the meta dict that was written (callers usually want the
        title / updated_at fields back).
        """
        session_dir.mkdir(parents=True, exist_ok=True)

        # Bind storage to the Lens session directory name before touching
        # agent.history. Draft agents may be created before a durable Lens
        # session id exists, so save is the last safe rebinding point.
        session_id = session_dir.name
        self._agent.session_id = session_id
        self._agent.session_storage_root = session_dir.parent
        bind_pact_storage = getattr(getattr(self._agent, "_context", None), "configure_session_storage", None)
        if callable(bind_pact_storage):
            bind_pact_storage(
                session_storage_root=session_dir.parent,
                session_id=session_id,
            )
        existing_history = getattr(self._agent, "_context_history", None)
        if existing_history is not None:
            if getattr(existing_history, "id", None) != session_id:
                set_history_identity = getattr(existing_history, "_set_history_identity", None)
                if callable(set_history_identity):
                    set_history_identity(session_id, None)
                else:
                    setattr(existing_history, "id", session_id)
                    if hasattr(existing_history, "parent_id"):
                        setattr(existing_history, "parent_id", None)
            existing_history.storage_root = session_dir.parent

        # Touch agent.history FIRST. The property lazy-attaches the
        # ContextHistory to the underlying Context — without it, seal()
        # raises ContextHistoryError and the snapshot list stays empty,
        # which silently produces a save with zero messages.
        history = self._agent.history
        try:
            self._agent.context.seal(trigger="lens_session_save", flush=True)
        except TypeError:
            try:
                self._agent.context.seal(trigger="lens_session_save")
                flush = getattr(history, "flush", None)
                if callable(flush):
                    flush(timeout=10.0)
            except Exception:
                logger.debug("seal() during save_session was a no-op", exc_info=True)
        except Exception:
            # Genuinely empty contexts (no messages added yet) can still
            # raise; tolerate that — we'll save an empty history file.
            logger.debug("seal() during save_session was a no-op", exc_info=True)
        history_path = history.save()

        scaffold_ids = [getattr(s, "type", type(s).__name__) for s in self._scaffolds]
        # Snapshot agent.state.store. This is the IPS — workspace-shared
        # state set by scaffolds (cwd via Shell, custom keys, etc).
        # Without persisting this, restored sessions lose the working
        # directory and any other inter-scaffold state, so on reload the
        # StatusBar shows the wrong cwd and FileManager / Shell start
        # fresh in the default location. Sources (`_sources`) are not
        # round-tripped — they re-set themselves on next scaffold action.
        try:
            state_store = {
                str(k): v for k, v in dict(self._agent.state.store).items()
            }
        except Exception:
            logger.exception("save_session: failed to capture state.store")
            state_store = {}

        meta = {
            "version": 1,
            "agent_id": self._agent.agent_id,
            "history_id": getattr(history, "id", None),
            "parent_id": getattr(history, "parent_id", None),
            "provider": self._provider,
            "scaffolds": scaffold_ids,
            "instructions": self._raw_instructions,
            "history_path": str(history_path),
            "state_store": state_store,
            "updated_at": int(time.time() * 1000),
            **self.provider_request_counters(),
        }
        try:
            chat_messages = self.chat_messages()
            head_message = chat_messages[-1] if chat_messages else {}
            message_count = len(chat_messages)
            meta["chat_head"] = {
                "message_count": message_count,
                "head_message_id": head_message.get("id"),
                "head_message_role": head_message.get("role"),
            }
            pact_cycle_meta = _pact_cycle_meta(session_dir)
            if pact_cycle_meta:
                meta.update(pact_cycle_meta)
        except Exception:
            logger.exception("save_session: failed to capture chat head")

        meta_path = session_dir / "meta.json"
        # Preserve fields the agent doesn't track across saves. `created_at`
        # is obvious; `call_mode` is the per-session send-mode override Lens
        # writes via _set_session_call_mode — without merging it here, applying
        # a profile then sending a message would silently revert the user's
        # mode pick (the next save would clobber it). `title` is preserved
        # from prior meta when no explicit override is passed — otherwise
        # autosaves (every send, every provider switch) would clobber a
        # user-renamed session with the auto-derived title.
        prior_title: str | None = None
        if meta_path.exists():
            try:
                prior = json.loads(meta_path.read_text())
                meta["created_at"] = prior.get("created_at", meta["updated_at"])
                if "call_mode" in prior:
                    meta["call_mode"] = prior["call_mode"]
                prior_title = prior.get("title")
            except Exception:
                meta["created_at"] = meta["updated_at"]
        else:
            meta["created_at"] = meta["updated_at"]

        # Title resolution: explicit override wins; else preserve prior
        # meta's title if it exists; else auto-derive. The middle case is
        # the bug fix — without it, every autosave overwrites a renamed
        # session's title.
        if title is not None:
            meta["title"] = title
        elif prior_title:
            meta["title"] = prior_title
        else:
            meta["title"] = _derive_session_title(self._agent)

        # Drain any pending call_mode set before this session had a meta file.
        # _set_session_call_mode parks the value in `lens._pending_call_mode`
        # when meta.json doesn't exist yet (it used to write a stub, which
        # corrupted the session — see _set_session_call_mode docstring).
        try:
            from . import _pending_call_mode  # type: ignore[attr-defined]
            session_id = session_dir.name
            pending = _pending_call_mode.pop(session_id, None)
            if pending is not None:
                meta["call_mode"] = pending
        except Exception:
            pass  # Best-effort; missing pending dict is not fatal

        meta_path.write_text(json.dumps(_safe_jsonable(meta, max_depth=10), indent=2))
        logger.info("[session] saved %s (history=%s)", meta_path, history_path)
        return meta

    @classmethod
    def restore_session(
        cls,
        session_dir: Path,
        scaffold_factory: Callable[[list[str]], list],
        instructions_override: str | None = None,
        agent_id_override: str | None = None,
    ) -> tuple["LensAgent", dict[str, Any]]:
        """Rebuild a LensAgent from a previously saved session_dir.

        scaffold_factory receives the saved scaffold-id list and returns
        fresh scaffold instances; we don't try to serialize scaffold
        instances directly (the save side just stored their type ids).

        instructions_override: explicit instructions string from the resolved
        profile/session markdown.
        """
        meta_path = session_dir / "meta.json"
        if not meta_path.exists():
            raise FileNotFoundError(f"no session meta at {meta_path}")
        restore_started_at = time.perf_counter()
        meta = json.loads(meta_path.read_text())

        scaffolds_started_at = time.perf_counter()
        scaffolds = scaffold_factory(meta.get("scaffolds", []))
        logger.info(
            "[boot-timing] restore_session scaffold_factory session=%s took=%dms",
            session_dir.name,
            int((time.perf_counter() - scaffolds_started_at) * 1000),
        )
        agent_started_at = time.perf_counter()
        wrapper = cls(
            provider=meta["provider"],
            scaffolds=scaffolds,
            instructions=instructions_override
            if instructions_override is not None
            else meta.get("instructions", DEFAULT_INSTRUCTIONS),
            agent_id=agent_id_override or meta.get("agent_id") or session_dir.name,
            session_id=session_dir.name,
            session_storage_root=session_dir.parent,
        )
        logger.info(
            "[boot-timing] restore_session LensAgent init session=%s took=%dms",
            session_dir.name,
            int((time.perf_counter() - agent_started_at) * 1000),
        )
        wrapper.restore_provider_request_counters(meta)

        # Restore IPS state (cwd + any custom keys scaffolds set). Done
        # BEFORE load_history so the restored snapshots see the right
        # workspace cwd if any state-aware bookkeeping reads it.
        state_store = meta.get("state_store") or {}
        ips_started_at = time.perf_counter()
        if isinstance(state_store, dict) and state_store:
            try:
                wrapper._agent.state.store.update(state_store)
                logger.info("[session] restored IPS state: %s", list(state_store.keys()))
            except Exception:
                logger.exception("[session] IPS state restore failed")
            # Push cwd through to Shell scaffold local state. Without
            # this the StatusBar / FileManager / shell renderer all
            # show the Lens launch dir instead of the saved workspace.
            cwd = state_store.get("cwd")
            if cwd:
                wrapper.set_workspace_cwd(cwd)
        logger.info(
            "[boot-timing] restore_session IPS restore session=%s took=%dms",
            session_dir.name,
            int((time.perf_counter() - ips_started_at) * 1000),
        )

        # Fast path: the Egregore transaction trace head/current-PACT artifact is
        # the only normal restore path. Old checkpoint/snapshot artifacts must
        # fail at the Egregore boundary instead of being silently adapted here.
        history = wrapper._agent.history
        logger.info("[hydrate] start agent_id=%s scaffolds=%s",
                    wrapper._agent.agent_id, [getattr(s, 'type', '?') for s in scaffolds])
        history_started_at = time.perf_counter()
        applied_trace_head = False
        history_path = _resolve_transaction_history_path(session_dir, meta)
        if history_path:
            try:
                logger.info("[hydrate] loading transaction trace history: %s", history_path)
                applied_trace_head = bool(history.load_history(history_path))
                logger.info("[hydrate] transaction trace history returned %s", applied_trace_head)
            except Exception:
                logger.exception("[hydrate] transaction trace history raised")
                applied_trace_head = False
        else:
            logger.warning(
                "[hydrate] transaction history missing for session=%s meta_history_path=%r",
                session_dir.name,
                meta.get("history_path"),
            )
        if applied_trace_head:
            logger.info("[hydrate] transaction trace history applied successfully")
        elif (session_dir / "pact" / "session.pact").exists():
            raise RuntimeError(
                f"failed to bind canonical Pact history for session {session_dir.name}"
            )

        # Walk the rebuilt context tree and report what we got. Any mismatch
        # between the loaded trace head/current PACT and ctx.content tells us
        # where hydration broke.
        try:
            ctx = getattr(wrapper._agent.context, "_context", wrapper._agent.context)
            content = getattr(ctx, "content", None)
            depth_summary = []
            type_counts: dict[str, int] = {}
            if content is not None:
                for c in content:
                    depth_summary.append(
                        f"depth={getattr(c, 'depth', '?')} type={getattr(c, 'type', type(c).__name__)} "
                        f"role={getattr(c, 'role', '?')} children={len(getattr(c, 'content', []) or [])}"
                    )
                    t = getattr(c, "type", type(c).__name__)
                    type_counts[t] = type_counts.get(t, 0) + 1
            logger.info("[hydrate] ctx.content has %d depth components: %s",
                        len(depth_summary), type_counts)
            for line in depth_summary[:10]:
                logger.info("[hydrate]   %s", line)

            msgs = wrapper.chat_messages()
            logger.info("[hydrate] chat_messages returned %d messages", len(msgs))
            for i, m in enumerate(msgs[:3]):
                logger.info("[hydrate]   msg[%d] role=%s text=%r",
                            i, m.get("role"), (m.get("content") or "")[:80])
        except Exception:
            logger.exception("[hydrate] post-restore inspection failed")

        logger.info(
            "[boot-timing] restore_session history hydrate session=%s took=%dms total=%dms",
            session_dir.name,
            int((time.perf_counter() - history_started_at) * 1000),
            int((time.perf_counter() - restore_started_at) * 1000),
        )
        return wrapper, meta
