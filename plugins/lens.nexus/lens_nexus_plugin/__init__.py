"""Lens-specific integration built on the portable ``lens_nexus`` client."""

def register(host):
    # The standalone loops companion needs only the standard library.
    from .backend import register as register_backend
    register_backend(host)


__all__ = ["register"]
