# Local voice worker

For the tracked Colab supervisor the Lens model hub routes named requests
through `~/.local/state/egregore-lens/model-hub/voice.sock` on the Lens host.
The phone never needs an HTTP endpoint for the desktop. The supervisor
defaults to CPU int8; only an explicit GPU shape (e.g. `--shape T4`) uses
`large-v3-turbo`. Kokoro remains on CPU. The model label does not select
hardware or cause GPU allocation.
The local socket supports an independent readiness check on user interaction.
If the worker is still starting, Lens waits for readiness. Microphone capture
does not begin on a cold response. Other compatible servers do not need a
readiness route.

Run from this directory on Python 3.10–3.12 (including a Colab terminal).
For transcription only:

```sh
python -m pip install -r requirements.txt
python voice_server.py
```

For optional US English synthesis, use an environment with PyTorch and
`espeak-ng` installed. In Colab, PyTorch is provided; install the system
package with `apt-get install -y espeak-ng`. Then run:

```sh
python -m pip install -r requirements-kokoro.txt
VOICE_TTS_PROVIDER=kokoro python voice_server.py
```

The worker listens only on `127.0.0.1:8000` (`VOICE_PORT` overrides the port).
This does not publish a Colab endpoint. If `VOICE_API_KEY` is set in the
worker environment, both routes require a matching Bearer token.
The first request to each model may download weights. The default
[faster-whisper](https://pypi.org/project/faster-whisper/1.2.1/) model is
`base`; set `VOICE_WHISPER_MODEL` to a model size or local path.
`VOICE_WHISPER_DEVICE` defaults to `cpu` with int8 compute; an explicit
`cuda` uses the model's default compute type.
[Kokoro](https://pypi.org/project/kokoro/0.9.4/) is optional, not a required Lens voice.

## HTTP subset

Send uncompressed requests with Content-Length. One transcription and two
sentences can run concurrently; excess calls receive 429. Built-in models use server
configuration, not the client-supplied model name.

- `POST /v1/audio/transcriptions`: multipart `file` and `model`, optional
  `response_format=json`, optional UTF-8 `prompt` (up to 1,024 characters)
  used only as a Whisper context hint for this recording.
  Returns `{"text":"..."}`. Limit: 16 MiB request,
  120 seconds decoded, 65,536 transcript characters.
- `POST /v1/audio/speech`: JSON `{"input":"Hello","model":"tts-1","response_format":"wav"}`.
  Optional `voice` defaults to `af_heart` for Kokoro. Returns WAV audio, or 503
  when synthesis is disabled. Limit: 32 KiB request, 4,096 input characters,
  8 MiB response, 120 seconds for Kokoro.

To use a different provider, pass synchronous callables to
`voice_server.create_app(transcribe=..., speak=..., api_key=...)`.
`transcribe(binary_file, model, *, initial_prompt=None)` returns text. `speak(input, model, voice)`
returns WAV bytes. The file is closed and removed when the request ends.

Run `python -B -m unittest -v` for offline loopback checks with injected
providers. Tests require only aiohttp and NumPy, not models or recordings.
