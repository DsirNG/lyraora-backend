"""Offline narration and an original music bed. No story text leaves the renderer."""
import subprocess
import sys
import wave
from pathlib import Path
import numpy as np

RATE = 24000


def speak(text, lang, path):
    if sys.platform == "win32":
        import pythoncom
        from win32com.client import Dispatch
        pythoncom.CoInitialize()
        try:
            voice = Dispatch("SAPI.SpVoice")
            token = "804" if lang == "zh-CN" else "409"
            voice.Voice = next(v for v in voice.GetVoices() if v.GetAttribute("Language") == token)
            voice.Rate = -1
            stream = Dispatch("SAPI.SpFileStream")
            stream.Open(str(path.resolve()), 3, False)
            try:
                voice.AudioOutputStream = stream
                voice.Speak(text, 16)  # SVSFIsNotXML
            finally:
                stream.Close()
        finally:
            pythoncom.CoUninitialize()
    else:
        subprocess.run(["espeak-ng", "-v", "cmn" if lang == "zh-CN" else "en-us",
                        "-s", "146", "-w", str(path), "--stdin"], input=text.encode(), check=True, timeout=15)
    with wave.open(str(path)) as src:
        if src.getsampwidth() != 2 or src.getnchannels() != 1:
            raise ValueError("Expected mono PCM")
        raw = np.frombuffer(src.readframes(src.getnframes()), dtype="<i2").astype(float)
        rate = src.getframerate()
    if not len(raw) or max(abs(raw)) == 0:
        raise ValueError("Empty speech")
    return np.interp(np.arange(0, len(raw), rate / RATE), np.arange(len(raw)), raw) / max(abs(raw))


def soundtrack(book, directory, fps):
    chunks, lengths = [], []
    for i, scene in enumerate(book["scenes"]):
        speech = speak(scene["narration"], book["language"], directory / f"{i}.wav")
        start = int(RATE * (1.6 if i == 0 else .18))
        tail = 1.8 if i == len(book["scenes"]) - 1 else .5
        frames = int(np.ceil((len(speech) + start + RATE * tail) * fps / RATE))
        lengths.append(frames)
        if sum(lengths) > 95 * fps:
            raise ValueError("Narration exceeds 95 seconds")
        chunk = np.zeros(frames * RATE // fps)
        chunk[start:start + len(speech)] = speech * .75
        chunks.append(chunk)
    mix = np.concatenate(chunks)

    def note(start, hz, volume, seconds):
        offset = int(start * RATE)
        target = mix[offset:offset + int(seconds * RATE)]
        t = np.arange(len(target)) / RATE
        envelope = (1 - np.exp(-t * 75)) * np.exp(-t * 4 / seconds)
        target += volume * envelope * (np.sin(2*np.pi*hz*t) + .23*np.sin(4*np.pi*hz*t))

    melody = [0, 7, 12, 16, 9, 16, 19, 14, 5, 12, 16, 21, 7, 14, 11, 7]
    for i, start in enumerate(np.arange(0, len(mix) / RATE, .67)):
        note(start, 196 * 2**(melody[i % len(melody)] / 12), .043, 2.4)
        if i % 4 == 0:
            note(start, 98 * 2**(melody[i % len(melody)] / 12), .033, 3.8)
    for offset, scene in zip(np.cumsum([0] + lengths), book["scenes"]):
        if scene["focus"] == "firefly":
            for i, pitch in enumerate([784, 988, 1175]):
                note(offset / fps + .16 * i, pitch, .055, 1.2)
    mix[-RATE:] *= np.linspace(1, 0, RATE)
    with wave.open(str(directory / "sound.wav"), "wb") as dest:
        dest.setparams((1, 2, RATE, 0, "NONE", ""))
        dest.writeframes((np.clip(mix, -1, 1) * 32767).astype("<i2").tobytes())
    return lengths
