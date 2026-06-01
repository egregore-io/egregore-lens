import inspect
import asyncio
from pathlib import Path
from typing import Any

from pydantic import BaseModel

from lens.commands import context_explorer, register_command_wrappers, usage, workspace


class _CaptureCommands:
    def __init__(self):
        self.handlers = []

    def command(self):
        def decorator(handler):
            self.handlers.append(handler)
            return handler

        return decorator


def _assert_app_handle_is_concrete(commands: _CaptureCommands):
    allowed_parameters = {"body", "app_handle", "webview_window", "headers"}
    assert commands.handlers
    for handler in commands.handlers:
        parameters = inspect.signature(handler).parameters
        assert set(parameters).issubset(allowed_parameters), handler.__name__
        parameter = parameters.get("app_handle")
        if parameter is None:
            continue
        assert parameter.annotation is not Any, handler.__name__


def test_context_explorer_commands_use_concrete_app_handle_annotation(tmp_path):
    commands = _CaptureCommands()

    context_explorer.register(
        commands,
        logger=object(),
        sessions_root=tmp_path,
        get_current_session_id=lambda: None,
        runtime_for_optional=lambda _session_id: None,
        get_agent=lambda: None,
        auxiliary_branch_snapshot_from_session=lambda _session_id: {},
        context_explorer_snapshot_from_artifacts=lambda *_, **__: {},
        list_rewind_snapshots_from_artifacts=lambda *_, **__: [],
        resolve_rewind_target_for_message_from_artifacts=lambda *_, **__: {},
        attach_raw_requests_to_context_debug=None,
    )

    _assert_app_handle_is_concrete(commands)


def test_workspace_commands_use_concrete_app_handle_annotation(tmp_path):
    commands = _CaptureCommands()

    workspace.register(
        commands,
        logger=object(),
        lens_data_home=tmp_path,
        default_starting_cwd=str(Path.cwd()),
        get_current_session_id=lambda: None,
        runtime_for=lambda _session_id: None,
        file_manager_state_from_cold_storage=lambda _session_id: {},
        install_frontend_log_handler=lambda _app_handle: None,
    )

    _assert_app_handle_is_concrete(commands)


def test_usage_commands_use_concrete_app_handle_annotation():
    commands = _CaptureCommands()

    usage.register(
        commands,
        logger=object(),
        get_current_session_id=lambda: None,
        profile_bundle_for_execution=lambda _session_id: ("default", {}),
        install_frontend_log_handler=lambda _app_handle: None,
        claude_code=None,
        codex=None,
        gemini=None,
    )

    _assert_app_handle_is_concrete(commands)


def test_wrapped_bridge_commands_resolve_deferred_app_handle_annotations():
    class AppHandle:
        pass

    class Payload(BaseModel):
        value: str

    namespace = {"AppHandle": AppHandle, "Payload": Payload}
    exec(
        "from __future__ import annotations\n"
        "async def sample_command(payload: Payload, app_handle: AppHandle) -> dict:\n"
        "    return {'value': payload.value, 'handle': app_handle.__class__.__name__}\n",
        namespace,
    )
    commands = _CaptureCommands()

    register_command_wrappers(commands, namespace, ["sample_command"])

    handler = commands.handlers[0]
    parameters = inspect.signature(handler).parameters
    assert list(parameters) == ["body", "app_handle"]
    assert parameters["body"].annotation is Payload
    assert parameters["app_handle"].annotation is AppHandle
    result = asyncio.run(handler(body=Payload(value="ok"), app_handle=AppHandle()))
    assert result == {"value": "ok", "handle": "AppHandle"}


def test_wrapped_bridge_commands_preserve_pydantic_results_for_tauri():
    class AppHandle:
        pass

    class Result(BaseModel):
        value: str

    async def sample_command(app_handle: AppHandle) -> Result:
        return Result(value=app_handle.__class__.__name__)

    commands = _CaptureCommands()

    register_command_wrappers(commands, locals(), ["sample_command"])

    result = asyncio.run(commands.handlers[0](app_handle=AppHandle()))
    assert isinstance(result, Result)
    assert result.model_dump() == {"value": "AppHandle"}
