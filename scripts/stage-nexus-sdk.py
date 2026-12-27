"""Install only the locked, pure Python Gateway reader namespace and its license."""
import hashlib
import json
from pathlib import Path
import sys
from zipfile import ZipFile

PREFIX = "sdk/python/src/"
LICENSE = "sdk/python/LICENSE"


def stage(archive: Path, lock: dict, site: Path):
    sdk = lock["pythonSdk"]
    if sdk["sourceCommit"] != lock["linuxX64Release"]["sourceCommit"]:
        raise ValueError("Nexus SDK and runtime source commits differ")
    with ZipFile(archive) as bundle:
        if bundle.comment != sdk["sourceCommit"].encode("ascii"):
            raise ValueError("Wrong Nexus SDK source commit")
        # Hash the paths and bytes, independent of Git's ZIP timestamps/compression.
        files = sorted(n for n in bundle.namelist() if not n.endswith("/"))
        digest = hashlib.sha256()
        for name in files:
            digest.update(name.encode() + b"\0" + hashlib.sha256(bundle.read(name)).digest())
        if digest.hexdigest() != sdk["contentsSha256"]:
            raise ValueError("Wrong Nexus SDK contents")
        package = site / "egregore/nexus"
        package.mkdir(parents=True, exist_ok=False)
        for name in files:
            target = package / "LICENSE" if name == LICENSE else site / name.removeprefix(PREFIX)
            if not target.resolve().is_relative_to(package.resolve()):
                raise ValueError("Unexpected Nexus SDK path")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(bundle.read(name))


if __name__ == "__main__":
    archive, lock, site = map(Path, sys.argv[1:])
    stage(archive, json.loads(lock.read_text(encoding="utf-8")), site)
