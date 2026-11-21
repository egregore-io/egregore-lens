"""Keep lens/runtime tests away from the user's real Lens and Egregore roots.

Importing ``lens.runtime.app`` or ``egregore`` configures storage and log files
at import time (Egregore truncates its debug log; the host attaches
``lens.log``), so no fixture can redirect them afterwards. Tests here that need
real service construction run it in an isolated child process
(``lens.runtime.tests._isolation.run_isolated``).

This conftest is a tripwire, always armed: while this directory is collected
or run, a later import of the runtime host or Egregore in this process fails
fast, and so does calling ``construct_services``/``build_commands`` if the
host module is already loaded. No environment switches it off. It cannot undo
anything a module already did when it was imported before the tripwire was
installed (for example by another test directory earlier in the session);
only a launcher that isolates the whole process before it starts can.
"""

import pytest

from lens.runtime.tests._isolation import in_process_runtime_guard


@pytest.hookimpl(wrapper=True)
def pytest_make_collect_report(collector):
    # Module-level imports happen while a test module is collected.
    with in_process_runtime_guard(f"collecting {collector.nodeid}"):
        return (yield)


@pytest.fixture(scope="module", autouse=True)
def _refuse_in_process_runtime_on_real_roots(request):
    with in_process_runtime_guard(f"running {request.node.nodeid}"):
        yield
