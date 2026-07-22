"""Transitional alias; renderer projection belongs to the integration."""

import sys

from lens_nexus_plugin.projections import observe as _implementation

sys.modules[__name__] = _implementation
