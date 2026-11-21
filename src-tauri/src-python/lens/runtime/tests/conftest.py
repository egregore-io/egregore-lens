"""Keep lens/runtime tests away from the user's real Lens and Egregore roots.

Importing ``lens.runtime.app`` or ``egregore`` configures storage and log files
at import time (Egregore truncates its debug log; the host attaches
``lens.log``), so no fixture can redirect them afterwards. Tests here that need
real service construction run it in an isolated child process
(``lens.runtime.tests._isolation.run_isolated``).

This conftest is the tripwire for everything else: while this directory is
collected or run, importing the runtime host or Egregore in this process, or
calling ``construct_services`` after an earlier test imported it, fails fast
unless every root this process resolves is already temporary.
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
