import io
import math
import os
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import wave

import numpy as np
from fastapi.testclient import TestClient

import app as service
from audio_processor import resolve_ffmpeg, transcode_to_mp3, transcribe_music_bytes


def synthesize_melody_wav(notes_hz: list[tuple[float, float]], sr: int = 22050) -> bytes:
    """Synthesizes a harmonic violin-like melody into 16-bit PCM WAV bytes."""
    chunks: list[np.ndarray] = []
    for freq, dur_sec in notes_hz:
        count = int(sr * dur_sec)
        t = np.linspace(0.0, dur_sec, count, endpoint=False)
        if freq <= 0:
            chunks.append(np.zeros(count, dtype=np.float32))
            continue
        # Rich harmonic tone (fundamental + 2nd + 3rd harmonics) with attack/release envelope.
        tone = (
            0.65 * np.sin(2 * math.pi * freq * t)
            + 0.25 * np.sin(2 * math.pi * (2 * freq) * t)
            + 0.10 * np.sin(2 * math.pi * (3 * freq) * t)
        )
        attack = min(count // 6, int(0.025 * sr))
        release = min(count // 5, int(0.035 * sr))
        env = np.ones(count, dtype=np.float32)
        if attack > 0:
            env[:attack] = np.linspace(0.0, 1.0, attack)
        if release > 0:
            env[-release:] = np.linspace(1.0, 0.05, release)
        chunks.append((tone * env * 0.75).astype(np.float32))

    audio = np.concatenate(chunks)
    pcm16 = np.clip(audio * 32767.0, -32768, 32767).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


class AudioProcessorTests(unittest.TestCase):
    def setUp(self):
        # G4 -> A4 -> B4 -> D5 -> E5 -> D5 -> B4 -> A4 -> G4 (pentatonic Yao Dance style motif in G/Em).
        self.wav_bytes = synthesize_melody_wav([
            (392.00, 0.45),  # G4 (MIDI 67)
            (440.00, 0.45),  # A4 (MIDI 69)
            (493.88, 0.45),  # B4 (MIDI 71)
            (587.33, 0.45),  # D5 (MIDI 74)
            (659.25, 0.60),  # E5 (MIDI 76)
            (587.33, 0.45),  # D5 (MIDI 74)
            (493.88, 0.45),  # B4 (MIDI 71)
            (440.00, 0.45),  # A4 (MIDI 69)
            (392.00, 0.80),  # G4 (MIDI 67)
        ])

    def test_violin_transcription_extracts_playable_notes_abc_and_musicxml(self):
        result = transcribe_music_bytes(
            self.wav_bytes,
            "wav",
            instrument="violin",
            title="瑶族舞曲片段",
        )
        self.assertEqual(result["instrument"], "violin")
        self.assertGreaterEqual(result["noteCount"], 6)
        self.assertGreaterEqual(result["pitchRange"]["lowestMidi"], 55)  # >= Violin G3
        self.assertLessEqual(result["pitchRange"]["highestMidi"], 100)
        detected_midis = {note["midi"] for note in result["notes"]}
        # Core motif pitches (G4=67, A4=69, B4=71, D5=74, E5=76) must be recovered.
        self.assertTrue({67, 69, 71, 74, 76}.issubset(detected_midis), f"Detected MIDIs: {detected_midis}")
        self.assertIn("X:1", result["abcNotation"])
        self.assertIn("T:瑶族舞曲片段", result["abcNotation"])
        self.assertIn("clef=treble", result["abcNotation"])
        self.assertIn("<score-partwise", result["musicXml"])
        self.assertIn("<part-name>Violin</part-name>", result["musicXml"])

    def test_m4a_transcoding_and_http_endpoints(self):
        ffmpeg = resolve_ffmpeg()
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = os.path.join(tmp, "sample.wav")
            m4a_path = os.path.join(tmp, "sample.m4a")
            with open(wav_path, "wb") as f:
                f.write(self.wav_bytes)
            subprocess.run(
                [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", wav_path, "-c:a", "aac", "-b:a", "96k", m4a_path],
                check=True,
                timeout=20,
            )
            with open(m4a_path, "rb") as f:
                m4a_bytes = f.read()

        mp3_bytes, duration_ms = transcode_to_mp3(m4a_bytes, "m4a")
        self.assertGreater(len(mp3_bytes), 500)
        self.assertGreater(duration_ms, 1000)

        with patch.dict(os.environ, DOCUMENT_CONVERTER_TOKEN="test-token"):
            with TestClient(service.app) as client:
                self.assertEqual(client.post("/v1/audio/transcode", content=m4a_bytes).status_code, 401)
                auth = {"Authorization": "Bearer test-token"}
                self.assertEqual(
                    client.post("/v1/audio/transcode", headers={**auth, "X-Audio-Format": "exe"}, content=b"x").status_code,
                    400,
                )
                transcoded = client.post(
                    "/v1/audio/transcode",
                    headers={**auth, "X-Audio-Format": "m4a"},
                    content=m4a_bytes,
                )
                self.assertEqual(transcoded.status_code, 200)
                self.assertEqual(transcoded.headers["content-type"], "audio/mpeg")
                self.assertGreater(int(transcoded.headers["x-audio-duration-ms"]), 1000)

                transcribed = client.post(
                    "/v1/audio/transcribe-music",
                    headers={
                        **auth,
                        "X-Audio-Format": "m4a",
                        "X-Instrument": "violin",
                        "X-Audio-Title": "%E7%91%B6%E6%97%8F%E8%88%9E%E6%9B%B2",
                    },
                    content=m4a_bytes,
                )
                self.assertEqual(transcribed.status_code, 200, transcribed.text)
                payload = transcribed.json()
                self.assertEqual(payload["instrument"], "violin")
                self.assertIn("T:瑶族舞曲", payload["abcNotation"])
                self.assertGreaterEqual(payload["noteCount"], 5)


if __name__ == "__main__":
    unittest.main()
