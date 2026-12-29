"""The SDK tests use the same safe identity stand-ins as the plugin tests."""
from pathlib import Path
import sys

_PLUGIN_ROOT = str(Path(__file__).resolve().parents[1])
if _PLUGIN_ROOT not in sys.path:
    sys.path.insert(0, _PLUGIN_ROOT)

from lens_nexus_plugin.tests.conftest import registered_lens  # noqa: E402, F401
