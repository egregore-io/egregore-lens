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

def _load_lens_agent_method_shard(name: str, namespace: dict[str, Any]) -> None:
    shard_path = Path(__file__).with_name("agent_wrapper_parts") / f"{name}.py"
    code = compile(shard_path.read_text(), str(shard_path), "exec")
    exec(code, globals(), namespace)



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

    _load_lens_agent_method_shard("lens_agent_methods_01", locals())
    _load_lens_agent_method_shard("lens_agent_methods_02", locals())
    _load_lens_agent_method_shard("lens_agent_methods_03", locals())
