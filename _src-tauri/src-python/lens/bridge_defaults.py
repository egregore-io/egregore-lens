"""Default bridge settings shared by bridge implementation modules."""

from __future__ import annotations

import os
from pathlib import Path

DEFAULT_STARTING_CWD = os.environ.get(
    "LENS_DEFAULT_CWD",
    str(Path.home()),
)
