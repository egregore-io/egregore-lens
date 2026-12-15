"""Explicit local inputs survive the isolation launcher's environment reset."""


def pytest_addoption(parser):
    group = parser.getgroup("Nerve Center evaluation")
    group.addoption("--nerve-model-dir", help="Absolute path to the pinned local MiniLM snapshot.")
    group.addoption("--nerve-numpy-dir", help="Optional site-packages of an installed ABI-compatible NumPy.")
