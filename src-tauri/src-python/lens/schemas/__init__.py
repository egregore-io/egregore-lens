"""Per-domain typed args/results.

TRANSITION: `_legacy` is the old monolith, re-exported so un-split modules keep
importing `lens.schemas`. Each phase splits its types into `schemas/<domain>.py`
and removes them from `_legacy`; `_legacy` is deleted in Phase 8 (tracked).
"""

from lens.schemas._legacy import *  # noqa: F401,F403 — transition re-export
