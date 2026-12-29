"""Lens runtime host — the pytauri entry point.

Replaces ``bridge.py``. Constructing each domain service registers its commands
(see ``lens.runtime.command``); this module just wires the host and hands pytauri
the generated handler. No god-module, no exec, no namespace soup.
"""

from __future__ import annotations

# Install the log bridge BEFORE anything else so we capture egregore's import-time
# logger output (buffers until the first command call attaches an AppHandle).
from lens import log_bridge  # noqa: F401 — side-effect import

from typing import Any

from lens.appspace import LOGS_ROOT, declare_environment

# Publish Lens's EGREGORE_* paths without importing egregore (140+ MiB RSS)
# until a local Egregore agent/session/catalog command actually runs.
declare_environment()
log_bridge.install_file_log_handler(LOGS_ROOT)

# pytauri's Rust extension (`lens.ext_mod`) only loads inside the Tauri host.
# Headless callers (tests, scripts, mcp) import `lens.runtime.*` without it, so we
# degrade to inert stubs — anything that actually dispatches hits a clear error.
try:
    from pytauri import Commands, builder_factory, context_factory

    _PYTAURI_AVAILABLE = True
except (ImportError, RuntimeError) as _pytauri_err:  # pragma: no cover - host dependent
    _PYTAURI_AVAILABLE = False
    _PYTAURI_LOAD_ERROR = repr(_pytauri_err)

    class _PytauriStub:
        def __init__(self, *a: Any, **kw: Any) -> None:
            self._registered: dict[str, Any] = {}

        def command(self, *a: Any, **kw: Any):
            def decorator(fn: Any) -> Any:
                self._registered[fn.__name__] = fn
                return fn

            return decorator

        def __call__(self, *a: Any, **kw: Any) -> "Any":
            return self

        def __getattr__(self, name: str) -> Any:
            raise RuntimeError(
                f"pytauri unavailable in headless mode ({_PYTAURI_LOAD_ERROR}); tried {name!r}"
            )

    Commands = _PytauriStub  # type: ignore[assignment,misc]
    builder_factory = lambda *a, **kw: _PytauriStub()  # type: ignore[assignment] # noqa: E731
    context_factory = lambda *a, **kw: _PytauriStub()  # type: ignore[assignment] # noqa: E731

from lens.runtime.command import to_pytauri


def construct_services() -> None:
    """Construct every domain service — construction registers its commands.

    Domains plug in here, phase by phase. Phase 0: just the boot probe.
    """
    from lens.domains.agents import AgentsService
    from lens.domains.analytics import AnalyticsService
    from lens.domains.board.service import BoardService
    from lens.domains.comments import CommentsService
    from lens.domains.context_explorer import ContextExplorerService
    from lens.domains.logs import LogsService
    from lens.domains.profiles import ProfileManager
    from lens.domains.projects import ProjectsService
    from lens.domains.scaffolds import ScaffoldsService
    from lens.domains.sessions import SessionsService
    from lens.domains.display_shape import DisplayShapeService
    from lens.domains.themes import ThemesService
    from lens.domains.usage import UsageService
    from lens.domains.workspace import WorkspaceService
    from lens.health import Health
    from lens.plugin import load_bundled_plugins

    Health()
    # Plugins register through the manifest loader — never by name here.
    # (Contract: the design notes; a plugin that fails
    # its gate fails ALONE and LOUDLY without touching the kernel boot.)
    load_bundled_plugins()
    # the Lens event bus. Lanes register as plugins load; the app
    # process delivers (nudges from CLI/MCP writers + a 30 s maintenance pass).
    from lens.bus import default_bus
    from lens.bus.commands import LanesService

    LanesService()
    default_bus().start()
    ThemesService()
    DisplayShapeService()
    ContextExplorerService()
    ScaffoldsService()  # P3 + P6a backfill: list/providers + scaffold-profile CRUD/reads
    _profiles = ProfileManager()  # Phase 4: profile.list / profile.get / profile.rename
    try:
        # Seed a starter profile when none exist + run the one-time migration of the
        # legacy editable `default` profile into the durable-pointer model. The profile
        # bootstrap was never wired into the runtime host before — without this it never
        # runs (seeding + migration are dead code).
        _profiles.bootstrap.run()
    except Exception:  # profile seeding must never crash boot
        import logging

        logging.getLogger(__name__).exception("profile bootstrap failed")
    WorkspaceService()  # Phase 5: file read/tree/edit/export
    ProjectsService()  # Phase 5 + P6a backfill: docs/git/+ CRUD/resources/action_items
    try:
        from lens.domains.projects.role_skills import ensure_default_team_rules

        ensure_default_team_rules()
    except Exception:  # noqa: BLE001 - starter rules seed must never crash boot
        import logging

        logging.getLogger(__name__).warning("could not seed default team-rules.md", exc_info=True)
    try:
        import threading
        from lens.domains.projects.project_git import ensure_existing_project_repos

        threading.Thread(
            target=ensure_existing_project_repos,
            name="lens-project-git-init",
            daemon=True,
        ).start()
    except Exception:  # noqa: BLE001 - project git sweep must never crash boot
        import logging

        logging.getLogger(__name__).warning("could not start project git initialization sweep", exc_info=True)
    from lens.domains.projects.needs_badge import install_needs_badge_publisher
    from lens.domains.projects.phone_push import install_phone_push_notifier

    install_phone_push_notifier()
    install_needs_badge_publisher()
    BoardService()  # unified Action Board revision 2 items, links, review rounds & hooks
    from lens.domains.board.scheduler import start_board_scheduler

    start_board_scheduler()
    CommentsService()  # core comment threads (typed subjects; no sending)
    AgentsService()  # P6a backfill: agents CRUD (resolve/test_run → egregore seam)
    SessionsService()  # P6a backfill: session store/metadata/projection (turn lifecycle → egregore seam)
    from lens.runtime.egregore_adapter.bus_endpoint import BusService
    BusService()  # app bus-listen endpoint: bus.subscribe / bus.unsubscribe
    UsageService()  # get_subscription_usage: consumes provider_catalog OAuth extensions
    LogsService()  # logs.*: file-backed Lens logs indexed in SQLite, with optional vector support
    AnalyticsService()  # analytics.*: body-free proxy usage, PACT/Board attribution, pricing & budgets
    # Phase 6 seam: the runtime-coupled commands (send/stop/continue/init/inject/invoke/apply/...) on egregore_adapter.


def _load_profile_service() -> None:
    import logging
    from lens.domains.profiles import ProfileManager

    profiles = ProfileManager()
    try:
        profiles.bootstrap.run()
    except Exception:  # profile seeding must never crash boot
        logging.getLogger(__name__).exception("profile bootstrap failed")


def _load_projects_service() -> None:
    from lens.domains.projects import ProjectsService
    from lens.domains.projects.needs_badge import install_needs_badge_publisher
    from lens.domains.projects.phone_push import install_phone_push_notifier

    ProjectsService()
    install_phone_push_notifier()
    install_needs_badge_publisher()


def construct_services_fast() -> tuple[list[str], Any]:
    """Bridge-first minimal boot: construct only instant kernel doors
    and register lazy per-domain / per-plugin loaders so the Electron bridge
    starts serving stdin RPCs in well under 200 ms.

    Returns ``(warmup_domains, lazy_plugins)`` for background warmup after
    ``read_stdin`` is already live.
    """
    # initialize the shared pydantic wire-schema package eagerly before
    # concurrent RPCs or lazy domain loaders run so no worker thread can observe
    # a half-initialized lens.schemas or deadlock on lens.schemas.* submodule locks.
    import lens.schemas  # noqa: F401
    from lens.bus import default_bus
    from lens.bus.commands import LanesService
    from lens.health import Health
    from lens.plugin.loader import register_lazy_bundled_plugins
    from lens.runtime.command import register_lazy_domain

    Health()
    LanesService()
    default_bus().start()

    lazy_plugins = register_lazy_bundled_plugins()

    def _lazy_ctor(module_path: str, class_name: str):
        def _load() -> None:
            mod = __import__(module_path, fromlist=[class_name])
            getattr(mod, class_name)()
        return _load

    kernel_loaders: list[tuple[str, Any]] = [
        ("themes", _lazy_ctor("lens.domains.themes", "ThemesService")),
        ("profile", _load_profile_service),
        ("projects", _load_projects_service),
        ("board", _lazy_ctor("lens.domains.board.service", "BoardService")),
        ("comments", _lazy_ctor("lens.domains.comments", "CommentsService")),
        ("workspace", _lazy_ctor("lens.domains.workspace", "WorkspaceService")),
        ("sessions", _lazy_ctor("lens.domains.sessions", "SessionsService")),
        ("agents", _lazy_ctor("lens.domains.agents", "AgentsService")),
        ("scaffolds", _lazy_ctor("lens.domains.scaffolds", "ScaffoldsService")),
        ("display_shape", _lazy_ctor("lens.domains.display_shape", "DisplayShapeService")),
        ("bus", _lazy_ctor("lens.runtime.egregore_adapter.bus_endpoint", "BusService")),
        ("context", _lazy_ctor("lens.domains.context_explorer", "ContextExplorerService")),
        ("usage", _lazy_ctor("lens.domains.usage", "UsageService")),
        ("analytics", _lazy_ctor("lens.domains.analytics", "AnalyticsService")),
        ("logs", _lazy_ctor("lens.domains.logs", "LogsService")),
    ]
    for domain, loader in kernel_loaders:
        register_lazy_domain(domain, loader)

    warmup_domains = (
        ["plugins"]
        + [domain for domain, _ in kernel_loaders]
        + list(lazy_plugins.namespaces)
    )
    return warmup_domains, lazy_plugins


def build_commands() -> Any:
    """Build the pytauri Commands registry from the constructed services."""
    construct_services()
    return to_pytauri(Commands())


def main() -> int:
    import asyncio
    from anyio.from_thread import start_blocking_portal
    from dotenv import load_dotenv
    from lens.domains.board import delivery as board_delivery
    from lens.domains.board import scheduler as board_scheduler
    from lens.runtime.event_loop import (
        install_preferred_event_loop,
        log_active_event_loop,
    )

    load_dotenv()
    loop_selection = install_preferred_event_loop()
    with start_blocking_portal("asyncio") as portal:
        try:
            running_loop = portal.call(asyncio.get_running_loop)
            portal.call(
                log_active_event_loop,
                running_loop,
                component="lens.runtime.app",
                selection=loop_selection,
            )
            board_delivery.set_host_async_loop(running_loop)
        except Exception:
            pass
        try:
            commands = build_commands()
            app = builder_factory().build(
                context=context_factory(),
                invoke_handler=commands.generate_handler(portal),
            )
            return app.run_return()
        finally:
            board_scheduler.stop_board_scheduler()
            board_delivery.set_host_async_loop(None)


if __name__ == "__main__":
    raise SystemExit(main())
