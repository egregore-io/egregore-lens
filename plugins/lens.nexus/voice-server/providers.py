"""Optional local models. Request model names never select downloads or files."""
import io
import os
import re
import wave
from functools import lru_cache
from itertools import chain

MAX_SECONDS = 120


class AudioLimit(Exception):
    pass


class InvalidVoice(Exception):
    pass


@lru_cache(maxsize=1)
def _whisper():
    from faster_whisper import WhisperModel

    device = os.getenv("VOICE_WHISPER_DEVICE", "cpu")
    return WhisperModel(os.getenv("VOICE_WHISPER_MODEL", "base"), device=device,
                        compute_type="int8" if device == "cpu" else "default")


def whisper(file, model, *, initial_prompt=None):
    import av
    import numpy as np

    # A compressed input's byte count does not bound its decoded length.
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
    frames = []
    samples = 0
    with av.open(file) as audio:
        # The final None flushes buffered samples through the same cap.
        for frame in chain(audio.decode(audio=0), [None]):
            for mono in resampler.resample(frame):
                samples += mono.samples
                if samples > 16000 * MAX_SECONDS:
                    raise AudioLimit()
                frames.append(mono.to_ndarray().reshape(-1))
    if not frames:
        raise ValueError("No audio")
    segments, _ = _whisper().transcribe(np.concatenate(frames), initial_prompt=initial_prompt)
    return "".join(segment.text for segment in segments).strip()


@lru_cache(maxsize=1)
def _kokoro():
    from kokoro import KPipeline

    return KPipeline(lang_code="a", device=os.getenv("VOICE_KOKORO_DEVICE", "cpu"))


def kokoro(text, model, voice):
    import numpy as np

    # KPipeline also accepts local voice files; this API only accepts US voice IDs.
    voice = voice or "af_heart"
    if not re.fullmatch(r"a[fm]_[a-z]{1,24}", voice):
        raise InvalidVoice()
    output = io.BytesIO()
    with wave.open(output, "wb") as wav:
        wav.setparams((1, 2, 24000, 0, "NONE", ""))
        for _, _, audio in _kokoro()(text, voice=voice):
            samples = np.asarray(audio)
            if wav.tell() + samples.size > 24000 * MAX_SECONDS:
                raise AudioLimit()
            pcm = (np.clip(samples, -1, 1) * 32767).astype("<i2")
            wav.writeframesraw(pcm.tobytes())
        if not wav.tell():
            raise ValueError("No speech")
    return output.getvalue()
