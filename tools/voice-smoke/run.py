"""Local opt-in emulator probe for a fixed utterance. No user input or recording."""
from pathlib import Path
from types import SimpleNamespace
import sys
from aiohttp import web

sys.path[:0] = ["src-tauri/src-python", "plugins/lens.nexus"]
from lens_nexus_plugin import codex_speech, model_hub as hub

class Timed(codex_speech.Provider):
    async def speak(self, text):
        import time
        t = time.monotonic()
        first = True
        try:
            async for frame in super().speak(text):
                if first:
                    first = False
                    print("Codex PCM ms", round(1000*(time.monotonic()-t)), flush=True)
                yield frame
        except Exception as e:
            print("Codex failed", type(e).__name__, flush=True)
            raise

provider = Timed()
models = hub.ModelHub(hub.VoiceCommands(SimpleNamespace(storage={})), realtime=provider)
verbs = {"model_speak": hub.Sentence, "model_ready": hub.Readiness,
         "model_pull": hub.Stream, "model_cancel": hub.Stream}


async def handler(req):
    if req.host != "127.0.0.1:19856":
        raise web.HTTPForbidden()
    if req.method == "GET":
        return web.FileResponse(Path(__file__).parent / "dist/index.html")
    if req.headers.get("Origin") != "http://127.0.0.1:19856" or req.content_type != "application/json":
        raise web.HTTPForbidden()
    data = await req.json()
    name = data["verb"]
    if name == "model_registry":
        result = await models.model_registry()
    else:
        if name not in verbs:
            raise web.HTTPForbidden()
        args = verbs[name](**data["args"])
        if name == "model_speak":
            if args.text not in ("Welcome to Lens.", "This is a short test of read aloud.",
                                 "Welcome to Lens. This is a short test of read aloud."):
                raise web.HTTPForbidden()
            print("ready at dispatch", provider.ready(), flush=True)
        result = await getattr(models, name)(args)
        if name == "model_pull" and result.done:
            print("end", result.failed, "fallback", models._cooling(), flush=True)
    return web.json_response(result.model_dump())


if __name__ == "__main__":
    app = web.Application(client_max_size=8192)
    app.router.add_get("/", handler)
    app.router.add_post("/voice", handler)
    web.run_app(app, host="127.0.0.1", port=19856, access_log=None)
