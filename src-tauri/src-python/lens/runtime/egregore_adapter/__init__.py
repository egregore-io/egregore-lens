"""egregore_adapter — the ONLY package that imports egregore (lazily).

Phase 6a, composition (B): ``LensAgent`` (root, ``agent.py``) + lazy sub-objects
(``settings`` / ``turns`` / ``snapshots`` / ``scaffolds``). ``agent_factory`` builds;
``model_catalog`` = static provider catalog; ``bus_relay`` (later) = egregore bus
subscribe → AG-UI ``STATE``/``CUSTOM``. ``domains/sessions`` drives these; this package
never imports ``lens.domains`` (no cycle — see R5).
"""

from lens.runtime.egregore_adapter.agent import LensAgent

__all__ = ["LensAgent"]
