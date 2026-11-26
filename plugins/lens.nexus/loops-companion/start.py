"""Installed, checkout-independent supervisor entry point (Python 3.10+)."""
import json
import os
from pathlib import Path
import sys

if __name__ == "__main__":
    sys.dont_write_bytecode = True
    install = Path(__file__).resolve().parent
    config = json.loads((install / "config.json").read_text(encoding="utf-8"))
    os.environ["PATH"] = os.pathsep.join([config["nexus_bin_dir"], os.environ.get("PATH", os.defpath)])
    if config.get("nexus_home"):
        os.environ["NEXUS_HOME"] = config["nexus_home"]
    if config.get("state_home"):
        os.environ["XDG_STATE_HOME"] = config["state_home"]
    # Isolated Python ignores cwd/user site packages. Import only installed modules.
    sys.path.insert(0, str(install))
    from loopworker.loop_companion import main
    main()
