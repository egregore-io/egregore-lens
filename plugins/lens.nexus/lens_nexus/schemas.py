"""Transitional alias; bridge schemas belong to ``lens_nexus_plugin``."""

import sys

from lens_nexus_plugin import bridge_models as _implementation

sys.modules[__name__] = _implementation
