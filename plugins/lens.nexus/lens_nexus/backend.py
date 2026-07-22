"""Transitional alias; removed when the plugin manifest switches."""

import sys

from lens_nexus_plugin import backend as _implementation

sys.modules[__name__] = _implementation
