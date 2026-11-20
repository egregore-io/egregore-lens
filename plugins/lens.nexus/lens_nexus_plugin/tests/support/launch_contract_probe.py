"""Disposable source-contract probe; never calls an operator Gateway or PACT."""

import asyncio
import json
import sys

from lens_nexus_plugin import backend as backend_module
from lens_nexus_plugin.bridge_models import NexusAgentLaunchArgs


class Host:
    def __init__(self):
        self.storage = {}


async def main():
    backend = backend_module.NexusBackend(Host())
    requests = []

    async def post_json(path, payload, *, timeout_s=None):
        requests.append({"method": "POST", "path": path, "body": payload})
        return {"sessionId": "s_launch_probe"}

    backend._post_json = post_json
    for payload in json.load(sys.stdin):
        count = len(requests)
        result = await backend.agent_launch(NexusAgentLaunchArgs.model_validate(payload), object())
        assert result.session_id == "s_launch_probe"
        assert len(requests) == count + 1
    print(json.dumps(requests))


if __name__ == "__main__":
    asyncio.run(main())
