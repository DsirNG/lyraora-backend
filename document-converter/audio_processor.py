"""Bounded offline audio transcoding and low-memory numpy/scipy melody transcription."""
import html
import io
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import wave

import numpy as np
from scipy import ndimage, signal

MAX_AUDIO_INPUT = 20 * 1024 * 1024
MAX_MP3_OUTPUT = 15 * 1024 * 1024
SAMPLE_RATE = 22050
N_FFT = 2048
HOP_LENGTH = 256
AUDIO_TIMEOUT_SECONDS = 55
ALLOWED_AUDIO_FORMATS = frozenset(("mp3", "m4a", "wav", "aac", "ogg", "opus", "flac", "webm"))

INSTRUMENT_RANGES = {
    "violin": (55, 100, "Violin"),   # G3 (open G string) to E7
    "flute": (60, 96, "Flute"),
    "vocal": (43, 84, "Voice"),
    "guitar": (40, 88, "Guitar"),
    "piano": (36, 96, "Piano"),
    "auto": (48, 96, "Melody"),
}

MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])

PITCH_NAMES_SHARP = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
MAJOR_KEYS = ("C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B")
MINOR_KEYS = ("Am", "Bbm", "Bm", "Cm", "C#m", "Dm", "Ebm", "Em", "Fm", "F#m", "Gm", "G#m")

KEY_FIFTHS = {
    "C": 0, "G": 1, "D": 2, "A": 3, "E": 4, "B": 5, "F#": 6,
    "F": -1, "Bb": -2, "Eb": -3, "Ab": -4, "Db": -5,
    "Am": 0, "Em": 1, "Bm": 2, "F#m": 3, "C#m": 4, "G#m": 5,
    "Dm": -1, "Gm": -2, "Cm": -3, "Fm": -4, "Bbm": -5, "Ebm": -6,
}

SHARP_SPELLING = (
    ("C", 0), ("C", 1), ("D", 0), ("D", 1), ("E", 0), ("F", 0),
    ("F", 1), ("G", 0), ("G", 1), ("A", 0), ("A", 1), ("B", 0),
)
FLAT_SPELLING = (
    ("C", 0), ("D", -1), ("D", 0), ("E", -1), ("E", 0), ("F", 0),
    ("G", -1), ("G", 0), ("A", -1), ("A", 0), ("B", -1), ("B", 0),
)
SHARP_ORDER = ("F", "C", "G", "D", "A", "E", "B")
FLAT_ORDER = ("B", "E", "A", "D", "G", "C", "F")


class AudioProcessingError(Exception):
    pass


class AudioUnavailableError(Exception):
    pass


def midi_to_hz(midi_note: float) -> float:
    return 440.0 * (2.0 ** ((float(midi_note) - 69.0) / 12.0))


def hz_to_midi(freq_hz: np.ndarray | float) -> np.ndarray | float:
    return 69.0 + 12.0 * np.log2(np.maximum(freq_hz, 1e-6) / 440.0)


def resolve_ffmpeg() -> str:
    configured = os.environ.get("FFMPEG_BIN", "").strip()
    if configured:
        return configured
    found = shutil.which("ffmpeg")
    if found:
        return found
    fallback = Path.home() / "ffmpeg-extracted"
    if fallback.is_dir():
        for candidate in fallback.rglob("ffmpeg.exe" if os.name == "nt" else "ffmpeg"):
            if candidate.is_file():
                return str(candidate)
    raise AudioUnavailableError("FFmpeg binary unavailable")


def validate_audio_input(data: bytes, extension: str) -> str:
    ext = (extension or "").strip().lower().lstrip(".")
    if ext not in ALLOWED_AUDIO_FORMATS:
        raise AudioProcessingError("Unsupported audio format")
    if not 0 < len(data) <= MAX_AUDIO_INPUT:
        raise AudioProcessingError("Invalid audio size")
    return ext


def _run_ffmpeg(input_bytes: bytes, ext: str, args: list[str], max_output: int) -> bytes:
    ffmpeg = resolve_ffmpeg()
    with tempfile.TemporaryDirectory(prefix="dinqor-audio-") as folder:
        source = Path(folder) / f"input.{ext}"
        source.write_bytes(input_bytes)
        cmd = [
            ffmpeg,
            "-hide_banner",
            "-loglevel", "error",
            "-nostdin",
            "-protocol_whitelist", "file,pipe,crypto,data",
            "-i", str(source),
            *args,
        ]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True,
                timeout=AUDIO_TIMEOUT_SECONDS,
                check=False,
            )
        except OSError as exc:
            raise AudioUnavailableError("Audio decoder unavailable") from exc
        except subprocess.TimeoutExpired as exc:
            raise AudioProcessingError("Audio decoding timed out") from exc
        if proc.returncode != 0 or not proc.stdout:
            raise AudioProcessingError("Audio could not be decoded")
        if len(proc.stdout) > max_output:
            raise AudioProcessingError("Decoded audio exceeds limit")
        return proc.stdout


def transcode_to_mp3(data: bytes, extension: str, max_duration_sec: float = 300.0) -> tuple[bytes, int]:
    """Transcodes arbitrary uploaded audio into compact mono MP3 for model input_audio blocks."""
    ext = validate_audio_input(data, extension)
    duration_cap = max(1.0, min(600.0, float(max_duration_sec)))
    mp3_bytes = _run_ffmpeg(
        data,
        ext,
        [
            "-t", f"{duration_cap:.2f}",
            "-vn",
            "-ac", "1",
            "-ar", "24000",
            "-b:a", "64k",
            "-f", "mp3",
            "pipe:1",
        ],
        MAX_MP3_OUTPUT,
    )
    if len(mp3_bytes) < 64:
        raise AudioProcessingError("Transcoded audio is empty")
    estimated_ms = int(round((len(mp3_bytes) * 8.0 / 64_000.0) * 1000.0))
    return mp3_bytes, max(estimated_ms, 100)


def _decode_pcm_float32(data: bytes, ext: str, start_sec: float, max_duration_sec: float) -> np.ndarray:
    start = max(0.0, min(1800.0, float(start_sec)))
    duration = max(2.0, min(180.0, float(max_duration_sec)))
    if ext == "wav":
        try:
            with wave.open(io.BytesIO(data), "rb") as wav_file:
                channels = wav_file.getnchannels()
                sampwidth = wav_file.getsampwidth()
                framerate = wav_file.getframerate()
                if sampwidth == 2 and channels in (1, 2) and 8000 <= framerate <= 96000:
                    start_frame = min(wav_file.getnframes(), int(start * framerate))
                    wav_file.setpos(start_frame)
                    raw = wav_file.readframes(int(duration * framerate))
                    samples = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
                    if channels == 2:
                        samples = samples.reshape(-1, 2).mean(axis=1)
                    if framerate != SAMPLE_RATE and samples.size > 0:
                        gcd = math.gcd(int(SAMPLE_RATE), int(framerate))
                        samples = signal.resample_poly(samples, SAMPLE_RATE // gcd, framerate // gcd).astype(np.float32)
                    return samples
        except Exception:
            pass

    max_pcm_bytes = int(SAMPLE_RATE * duration * 4) + 65536
    pcm = _run_ffmpeg(
        data,
        ext,
        [
            *(["-ss", f"{start:.2f}"] if start > 0 else []),
            "-t", f"{duration:.2f}",
            "-vn",
            "-ac", "1",
            "-ar", str(SAMPLE_RATE),
            "-f", "f32le",
            "pipe:1",
        ],
        max_pcm_bytes,
    )
    usable = len(pcm) - (len(pcm) % 4)
    if usable < SAMPLE_RATE * 2:
        raise AudioProcessingError("Audio clip too short to transcribe")
    return np.frombuffer(pcm[:usable], dtype=np.float32).copy()


def _hpss_and_features(y: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, float]:
    """Separates harmonic vs percussive components using FitzGerald median filtering on STFT."""
    _, _, zxx = signal.stft(y, fs=SAMPLE_RATE, nperseg=N_FFT, noverlap=N_FFT - HOP_LENGTH)
    mag = np.abs(zxx).astype(np.float32)
    harm_mag = ndimage.median_filter(mag, size=(1, 17))
    perc_mag = ndimage.median_filter(mag, size=(17, 1))
    denom = (harm_mag ** 2) + (perc_mag ** 2) + 1e-12
    mask_h = (harm_mag ** 2) / denom
    mask_p = (perc_mag ** 2) / denom
    _, y_harm = signal.istft(zxx * mask_h, fs=SAMPLE_RATE, nperseg=N_FFT, noverlap=N_FFT - HOP_LENGTH)
    y_harm = y_harm[:y.size].astype(np.float32)
    if y_harm.size < y.size:
        y_harm = np.pad(y_harm, (0, y.size - y_harm.size))
    harm_energy = float(np.sum((mag * mask_h) ** 2)) + 1e-12
    perc_energy = float(np.sum((mag * mask_p) ** 2))
    perc_ratio = round(perc_energy / (harm_energy + perc_energy), 3)
    return y_harm, mag * mask_h, mag, perc_ratio


def _compute_chroma(harm_spec: np.ndarray) -> np.ndarray:
    freqs = np.fft.rfftfreq(N_FFT, d=1.0 / SAMPLE_RATE)
    chroma = np.zeros((12, harm_spec.shape[1]), dtype=np.float32)
    valid = (freqs >= 65.0) & (freqs <= 4200.0)
    midi_bins = 69.0 + 12.0 * np.log2(np.maximum(freqs[valid], 1.0) / 440.0)
    nearest_midi = np.round(midi_bins).astype(np.int32)
    tuning_weight = np.exp(-0.5 * ((midi_bins - nearest_midi) / 0.35) ** 2).astype(np.float32)
    pcs = nearest_midi % 12
    weighted_spec = harm_spec[valid, :] * tuning_weight[:, None]
    for pc in range(12):
        bin_mask = pcs == pc
        if np.any(bin_mask):
            chroma[pc] = np.sum(weighted_spec[bin_mask, :], axis=0)
    col_max = np.max(chroma, axis=0, keepdims=True)
    return chroma / np.maximum(col_max, 1e-6)


def _estimate_tempo_and_onsets(harm_spec: np.ndarray, full_spec: np.ndarray) -> tuple[int, set[int]]:
    log_spec = np.log1p(12.0 * harm_spec)
    flux = np.maximum(0.0, np.diff(log_spec, axis=1, prepend=log_spec[:, :1])).mean(axis=0)
    if flux.size > 3:
        flux = flux - ndimage.uniform_filter1d(flux, size=15)
        flux = np.maximum(0.0, flux)
    peak_thresh = max(float(np.percentile(flux, 75)) * 0.75, 1e-4)
    peaks, _ = signal.find_peaks(flux, height=peak_thresh, distance=max(2, int(0.07 * SAMPLE_RATE / HOP_LENGTH)))
    onset_frames = set(int(p) for p in peaks)

    # Autocorrelation tempo estimation on combined onset envelope.
    full_log = np.log1p(10.0 * full_spec)
    env = np.maximum(0.0, np.diff(full_log, axis=1, prepend=full_log[:, :1])).mean(axis=0)
    env = env - np.mean(env)
    norm = float(np.sum(env ** 2))
    if env.size < 32 or norm < 1e-8:
        return 100, onset_frames

    ac = signal.fftconvolve(env, env[::-1], mode="full")[env.size - 1:]
    fps = SAMPLE_RATE / float(HOP_LENGTH)
    min_lag = max(2, int(round(fps * 60.0 / 168.0)))
    max_lag = min(ac.size - 1, int(round(fps * 60.0 / 58.0)))
    if max_lag <= min_lag:
        return 100, onset_frames
    lags = np.arange(min_lag, max_lag + 1, dtype=np.float64)
    bpms = 60.0 * fps / lags
    prior = np.exp(-0.5 * ((np.log2(bpms / 104.0)) / 0.55) ** 2)
    weighted = ac[min_lag:max_lag + 1] * prior
    best_bpm = float(bpms[int(np.argmax(weighted))])
    while best_bpm < 62.0:
        best_bpm *= 2.0
    while best_bpm > 164.0:
        best_bpm /= 2.0
    return int(round(best_bpm)), onset_frames


def _yin_pitch_track(y: np.ndarray, fmin: float, fmax: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """FFT-accelerated batch YIN pitch estimator running in <50MB RAM without numba."""
    frame_len = 2048
    tau_min = max(2, int(SAMPLE_RATE / fmax))
    tau_max = min(frame_len // 2 - 2, int(math.ceil(SAMPLE_RATE / fmin)))
    padded = np.pad(y, (frame_len // 2, frame_len // 2), mode="constant")
    n_frames = 1 + max(0, (padded.size - frame_len) // HOP_LENGTH)
    shape = (n_frames, frame_len)
    strides = (padded.strides[0] * HOP_LENGTH, padded.strides[0])
    frames = np.lib.stride_tricks.as_strided(padded, shape=shape, strides=strides)

    rms = np.sqrt(np.mean(frames ** 2, axis=1) + 1e-12).astype(np.float32)
    rms_floor = max(float(np.percentile(rms, 20)) * 0.8, 0.01)

    w = frame_len // 2
    f0 = np.full(n_frames, np.nan, dtype=np.float64)
    conf = np.zeros(n_frames, dtype=np.float32)

    # Process in chunks of 256 frames to keep peak memory under 20 MB.
    fft_size = 2048
    for start in range(0, n_frames, 256):
        end = min(n_frames, start + 256)
        batch = frames[start:end].astype(np.float64)
        # Difference function d(tau) = sum_{j=0}^{W-1} (x[j] - x[j+tau])^2 for tau in 0..W-1.
        x_head = batch[:, :w]
        e0 = np.sum(x_head ** 2, axis=1, keepdims=True)
        csum = np.concatenate([np.zeros((batch.shape[0], 1)), np.cumsum(batch ** 2, axis=1)], axis=1)
        idx = np.arange(w)
        e_tau = csum[:, idx + w] - csum[:, idx]
        spec_a = np.fft.rfft(x_head, n=fft_size, axis=1)
        spec_b = np.fft.rfft(batch, n=fft_size, axis=1)
        corr = np.fft.irfft(np.conj(spec_a) * spec_b, n=fft_size, axis=1)[:, :w]
        diff = np.maximum(0.0, e0 + e_tau - 2.0 * corr)

        # Cumulative mean normalized difference function (CMNDF).
        cmndf = np.ones_like(diff)
        running_sum = np.cumsum(diff[:, 1:], axis=1)
        taus = np.arange(1, w, dtype=np.float64)[None, :]
        cmndf[:, 1:] = diff[:, 1:] * taus / np.maximum(running_sum, 1e-12)

        for local_i in range(batch.shape[0]):
            global_i = start + local_i
            if rms[global_i] < rms_floor:
                continue
            curve = cmndf[local_i]
            # Pick first local minimum below threshold 0.22, else global minimum in [tau_min, tau_max].
            chosen_tau = None
            for tau in range(tau_min, tau_max):
                if curve[tau] < 0.22 and curve[tau] <= curve[tau - 1] and curve[tau] <= curve[tau + 1]:
                    chosen_tau = tau
                    break
            if chosen_tau is None:
                sub = curve[tau_min:tau_max + 1]
                rel = int(np.argmin(sub))
                if sub[rel] < 0.42:
                    chosen_tau = tau_min + rel
            if chosen_tau is None:
                continue
            c_val = float(max(0.0, min(1.0, 1.0 - curve[chosen_tau])))
            # Parabolic interpolation around chosen_tau.
            if 1 <= chosen_tau < w - 1:
                y0, y1, y2 = curve[chosen_tau - 1], curve[chosen_tau], curve[chosen_tau + 1]
                denom = 2.0 * (2.0 * y1 - y2 - y0)
                shift = (y2 - y0) / denom if abs(denom) > 1e-9 else 0.0
                refined_tau = chosen_tau + max(-0.5, min(0.5, shift))
            else:
                refined_tau = float(chosen_tau)
            hz = SAMPLE_RATE / refined_tau
            if fmin * 0.95 <= hz <= fmax * 1.05:
                f0[global_i] = hz
                conf[global_i] = c_val

    return f0, conf, rms


def _estimate_key(chroma: np.ndarray) -> tuple[str, str, float]:
    profile = np.mean(chroma, axis=1)
    norm = float(np.linalg.norm(profile))
    if norm < 1e-6:
        return "C", "major", 0.0
    profile = profile / norm
    best_key = "C"
    best_mode = "major"
    best_score = -2.0
    second_score = -2.0
    for pc in range(12):
        maj = np.roll(MAJOR_PROFILE, pc)
        maj = maj / np.linalg.norm(maj)
        maj_corr = float(np.dot(profile, maj))
        if maj_corr > best_score:
            second_score = best_score
            best_score = maj_corr
            best_key = MAJOR_KEYS[pc]
            best_mode = "major"
        elif maj_corr > second_score:
            second_score = maj_corr

        mn = np.roll(MINOR_PROFILE, pc)
        mn = mn / np.linalg.norm(mn)
        min_corr = float(np.dot(profile, mn))
        if min_corr > best_score:
            second_score = best_score
            best_score = min_corr
            best_key = MINOR_KEYS[pc]
            best_mode = "minor"
        elif min_corr > second_score:
            second_score = min_corr

    margin = max(0.0, min(1.0, (best_score - max(second_score, 0.0)) * 3.5 + 0.45))
    return best_key, best_mode, round(margin, 2)


def _key_default_alter(fifths: int) -> dict[str, int]:
    alter = {step: 0 for step in ("C", "D", "E", "F", "G", "A", "B")}
    if fifths > 0:
        for step in SHARP_ORDER[:fifths]:
            alter[step] = 1
    elif fifths < 0:
        for step in FLAT_ORDER[:-fifths]:
            alter[step] = -1
    return alter


def _spell_midi(midi_note: int, fifths: int) -> tuple[str, int, int]:
    pc = midi_note % 12
    octave = (midi_note // 12) - 1
    step, alter = (FLAT_SPELLING if fifths < 0 else SHARP_SPELLING)[pc]
    return step, alter, octave


def _midi_label(midi_note: int) -> str:
    return f"{PITCH_NAMES_SHARP[midi_note % 12]}{(midi_note // 12) - 1}"


def _abc_pitch(midi_note: int, fifths: int, bar_state: dict[tuple[str, int], int]) -> str:
    step, alter, octave = _spell_midi(midi_note, fifths)
    default_alter = _key_default_alter(fifths)[step]
    current_alter = bar_state.get((step, octave), default_alter)
    prefix = ""
    if alter != current_alter:
        prefix = "^" if alter == 1 else ("_" if alter == -1 else "=")
        bar_state[(step, octave)] = alter
    if octave <= 4:
        base = step + ("," * (4 - octave))
    else:
        base = step.lower() + ("'" * (octave - 5))
    return prefix + base


def _abc_duration_suffix(units: int) -> str:
    return "" if units == 1 else str(units)


def _split_standard_units(units: int) -> list[int]:
    allowed = (16, 12, 8, 6, 4, 3, 2, 1)
    remaining = max(1, int(units))
    parts: list[int] = []
    while remaining > 0:
        for candidate in allowed:
            if candidate <= remaining:
                parts.append(candidate)
                remaining -= candidate
                break
    return parts


def _estimate_bar_chords(chroma: np.ndarray, sr: int, tempo_bpm: float, beats_per_bar: int, total_bars: int) -> list[str]:
    frames_per_bar = max(1, int(round((60.0 / tempo_bpm) * beats_per_bar * sr / HOP_LENGTH)))
    chords: list[str] = []
    for bar_idx in range(total_bars):
        start_f = bar_idx * frames_per_bar
        end_f = min(chroma.shape[1], (bar_idx + 1) * frames_per_bar)
        if start_f >= chroma.shape[1] or end_f <= start_f:
            chords.append("")
            continue
        vec = np.mean(chroma[:, start_f:end_f], axis=1)
        if float(np.max(vec)) < 0.15:
            chords.append("")
            continue
        best_label = ""
        best_val = -1.0
        for root in range(12):
            maj_score = float(vec[root] + 0.85 * vec[(root + 4) % 12] + 0.8 * vec[(root + 7) % 12])
            min_score = float(vec[root] + 0.85 * vec[(root + 3) % 12] + 0.8 * vec[(root + 7) % 12])
            if maj_score >= min_score and maj_score > best_val:
                best_val = maj_score
                best_label = MAJOR_KEYS[root]
            elif min_score > maj_score and min_score > best_val:
                best_val = min_score
                best_label = MINOR_KEYS[root]
        chords.append(best_label)
    return chords


def _build_abc_and_musicxml(
    events: list[dict],
    title: str,
    instrument_label: str,
    key_name: str,
    tempo_bpm: int,
    beats_per_bar: int,
    bar_chords: list[str],
) -> tuple[str, str]:
    fifths = KEY_FIFTHS.get(key_name, 0)
    bar_units = beats_per_bar * 4
    safe_title = (title or "Transcribed Score").replace("\n", " ").replace("\r", " ").strip()[:80] or "Transcribed Score"

    measures: list[list[dict]] = [[]]
    used_in_bar = 0
    for ev in events:
        rem = max(1, int(ev["units"]))
        first_piece = True
        while rem > 0:
            space = bar_units - used_in_bar
            take = min(rem, space)
            std_parts = _split_standard_units(take)
            for idx, std_u in enumerate(std_parts):
                has_more = (idx < len(std_parts) - 1) or (rem > take)
                measures[-1].append({
                    "midi": ev["midi"],
                    "units": std_u,
                    "tie_start": ev["midi"] is not None and has_more,
                    "tie_stop": ev["midi"] is not None and not first_piece,
                })
                first_piece = False
            rem -= take
            used_in_bar += take
            if used_in_bar >= bar_units:
                measures.append([])
                used_in_bar = 0

    if not measures[-1]:
        measures.pop()
    elif 0 < used_in_bar < bar_units:
        for std_u in _split_standard_units(bar_units - used_in_bar):
            measures[-1].append({"midi": None, "units": std_u, "tie_start": False, "tie_stop": False})

    abc_lines = [
        "X:1",
        f"T:{safe_title}",
        f"M:{beats_per_bar}/4",
        "L:1/16",
        f"Q:1/4={tempo_bpm}",
        f'V:1 clef=treble name="{instrument_label}"',
        f"K:{key_name}",
    ]
    rendered_bars: list[str] = []
    last_chord = ""
    for bar_idx, bar in enumerate(measures):
        bar_state: dict[tuple[str, int], int] = {}
        tokens: list[str] = []
        chord = bar_chords[bar_idx] if bar_idx < len(bar_chords) else ""
        for item_idx, item in enumerate(bar):
            chord_prefix = ""
            if item_idx == 0 and chord and chord != last_chord and item["midi"] is not None:
                chord_prefix = f'"{chord}"'
                last_chord = chord
            if item["midi"] is None:
                tokens.append(f"z{_abc_duration_suffix(item['units'])}")
            else:
                pitch_str = _abc_pitch(item["midi"], fifths, bar_state)
                tie_str = "-" if item["tie_start"] else ""
                tokens.append(f"{chord_prefix}{pitch_str}{_abc_duration_suffix(item['units'])}{tie_str}")
        rendered_bars.append(" ".join(tokens))

    for row_start in range(0, len(rendered_bars), 4):
        chunk = rendered_bars[row_start:row_start + 4]
        suffix = " |]" if row_start + 4 >= len(rendered_bars) else " |"
        abc_lines.append(" | ".join(chunk) + suffix)
    abc_text = "\n".join(abc_lines)

    xml_types = {
        16: ("whole", False),
        12: ("half", True),
        8: ("half", False),
        6: ("quarter", True),
        4: ("quarter", False),
        3: ("eighth", True),
        2: ("eighth", False),
        1: ("16th", False),
    }
    mode_tag = "minor" if key_name.endswith("m") else "major"
    xml_parts = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">',
        '<score-partwise version="4.0">',
        f"  <work><work-title>{html.escape(safe_title)}</work-title></work>",
        '  <part-list><score-part id="P1">',
        f"    <part-name>{html.escape(instrument_label)}</part-name>",
        "  </score-part></part-list>",
        '  <part id="P1">',
    ]
    for bar_idx, bar in enumerate(measures, start=1):
        xml_parts.append(f'    <measure number="{bar_idx}">')
        if bar_idx == 1:
            xml_parts.extend([
                "      <attributes>",
                "        <divisions>4</divisions>",
                f"        <key><fifths>{fifths}</fifths><mode>{mode_tag}</mode></key>",
                f"        <time><beats>{beats_per_bar}</beats><beat-type>4</beat-type></time>",
                "        <clef><sign>G</sign><line>2</line></clef>",
                "      </attributes>",
                f'      <direction placement="above"><sound tempo="{tempo_bpm}"/></direction>',
            ])
        for item in bar:
            note_type, dotted = xml_types.get(item["units"], ("16th", False))
            xml_parts.append("      <note>")
            if item["midi"] is None:
                xml_parts.append("        <rest/>")
            else:
                step, alter, octave = _spell_midi(item["midi"], fifths)
                alter_xml = f"<alter>{alter}</alter>" if alter != 0 else ""
                xml_parts.append(f"        <pitch><step>{step}</step>{alter_xml}<octave>{octave}</octave></pitch>")
            xml_parts.append(f"        <duration>{item['units']}</duration>")
            if item["tie_stop"]:
                xml_parts.append('        <tie type="stop"/>')
            if item["tie_start"]:
                xml_parts.append('        <tie type="start"/>')
            xml_parts.append(f"        <type>{note_type}</type>")
            if dotted:
                xml_parts.append("        <dot/>")
            if item["tie_stop"] or item["tie_start"]:
                notations = []
                if item["tie_stop"]:
                    notations.append('<tied type="stop"/>')
                if item["tie_start"]:
                    notations.append('<tied type="start"/>')
                xml_parts.append(f"        <notations>{''.join(notations)}</notations>")
            xml_parts.append("      </note>")
        xml_parts.append("    </measure>")
    xml_parts.extend(["  </part>", "</score-partwise>"])
    return abc_text, "\n".join(xml_parts)


def transcribe_music_bytes(
    data: bytes,
    extension: str,
    instrument: str = "violin",
    start_sec: float = 0.0,
    max_duration_sec: float = 90.0,
    title: str = "",
) -> dict:
    """Extracts predominant melody notes, key, tempo, ABC score and MusicXML from audio bytes."""
    ext = validate_audio_input(data, extension)
    inst_key = instrument.strip().lower() if isinstance(instrument, str) else "violin"
    if inst_key not in INSTRUMENT_RANGES:
        inst_key = "violin"
    midi_min, midi_max, inst_label = INSTRUMENT_RANGES[inst_key]

    y = _decode_pcm_float32(data, ext, start_sec, max_duration_sec)
    analyzed_duration = round(float(y.size) / SAMPLE_RATE, 2)
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    if analyzed_duration < 0.8 or peak < 1e-4:
        raise AudioProcessingError("Audio contains only silence or is too short")
    y = y / peak * 0.95

    y_harmonic, harm_spec, full_spec, percussive_ratio = _hpss_and_features(y)
    chroma = _compute_chroma(harm_spec)
    active_bins = np.sum(chroma > 0.45, axis=0)
    mean_polyphony = float(np.mean(active_bins)) if active_bins.size else 1.0
    key_name, key_mode, key_confidence = _estimate_key(chroma)
    tempo_bpm, onset_frames = _estimate_tempo_and_onsets(harm_spec, full_spec)

    fmin = midi_to_hz(midi_min)
    fmax = midi_to_hz(midi_max)
    f0, voiced_probs, _ = _yin_pitch_track(y_harmonic, fmin, fmax)

    frame_sec = HOP_LENGTH / float(SAMPLE_RATE)
    min_note_frames = max(3, int(round(0.075 / frame_sec)))
    midi_track = np.full(f0.shape[0], np.nan, dtype=np.float64)
    valid_mask = (~np.isnan(f0)) & (voiced_probs >= 0.30)
    midi_track[valid_mask] = hz_to_midi(f0[valid_mask])

    raw_notes: list[dict] = []
    seg_start = None
    seg_pitches: list[float] = []
    seg_probs: list[float] = []

    def flush_segment(end_frame: int):
        nonlocal seg_start, seg_pitches, seg_probs
        if seg_start is not None and (end_frame - seg_start) >= min_note_frames and seg_pitches:
            med_midi = int(round(float(np.median(seg_pitches))))
            while med_midi < midi_min:
                med_midi += 12
            while med_midi > midi_max:
                med_midi -= 12
            raw_notes.append({
                "startSec": round(seg_start * frame_sec, 3),
                "endSec": round(end_frame * frame_sec, 3),
                "durationSec": round((end_frame - seg_start) * frame_sec, 3),
                "midi": med_midi,
                "pitch": _midi_label(med_midi),
                "confidence": round(float(np.mean(seg_probs)), 2),
            })
        seg_start = None
        seg_pitches = []
        seg_probs = []

    for idx in range(midi_track.shape[0]):
        val = midi_track[idx]
        if math.isnan(val):
            flush_segment(idx)
            continue
        if seg_start is None:
            seg_start = idx
            seg_pitches = [float(val)]
            seg_probs = [float(voiced_probs[idx])]
            continue
        running_median = float(np.median(seg_pitches[-6:]))
        is_rearticulated = idx in onset_frames and (idx - seg_start) >= min_note_frames
        pitch_jumped = abs(float(val) - running_median) >= 0.75 and (idx - seg_start) >= 2
        if is_rearticulated or pitch_jumped:
            flush_segment(idx)
            seg_start = idx
            seg_pitches = [float(val)]
            seg_probs = [float(voiced_probs[idx])]
        else:
            seg_pitches.append(float(val))
            seg_probs.append(float(voiced_probs[idx]))
    flush_segment(midi_track.shape[0])

    if not raw_notes:
        raise AudioProcessingError("No discernible pitched melody detected in audio")

    raw_notes = raw_notes[:220]
    sixteenth_sec = 60.0 / float(tempo_bpm) / 4.0
    beats_per_bar = 4

    quantized_events: list[dict] = []
    cursor_sec = raw_notes[0]["startSec"]
    for note in raw_notes:
        gap_sec = note["startSec"] - cursor_sec
        gap_units = int(round(gap_sec / sixteenth_sec))
        if gap_units >= 1 and quantized_events:
            quantized_events.append({"midi": None, "units": min(gap_units, 32)})
        dur_units = max(1, min(32, int(round(note["durationSec"] / sixteenth_sec))))
        quantized_events.append({"midi": note["midi"], "units": dur_units})
        cursor_sec = note["endSec"]

    total_units = sum(ev["units"] for ev in quantized_events)
    total_bars = max(1, math.ceil(total_units / float(beats_per_bar * 4)))
    bar_chords = _estimate_bar_chords(chroma, SAMPLE_RATE, float(tempo_bpm), beats_per_bar, total_bars)
    abc_score, musicxml_score = _build_abc_and_musicxml(
        quantized_events,
        title or f"{inst_label} Transcription",
        inst_label,
        key_name,
        tempo_bpm,
        beats_per_bar,
        bar_chords,
    )

    avg_conf = round(float(np.mean([n["confidence"] for n in raw_notes])), 2)
    if mean_polyphony >= 3.4 or percussive_ratio >= 0.35:
        texture = "dense_ensemble"
    elif mean_polyphony >= 2.1 or percussive_ratio >= 0.18:
        texture = "accompanied_melody"
    else:
        texture = "solo_or_clear_melody"

    midi_values = [n["midi"] for n in raw_notes]
    return {
        "instrument": inst_key,
        "analyzedStartSec": round(float(start_sec), 2),
        "analyzedDurationSec": analyzed_duration,
        "tempoBpm": tempo_bpm,
        "timeSignature": f"{beats_per_bar}/4",
        "estimatedKey": key_name,
        "keyMode": key_mode,
        "keyConfidence": key_confidence,
        "noteCount": len(raw_notes),
        "measureCount": total_bars,
        "pitchRange": {
            "lowestMidi": min(midi_values),
            "lowestPitch": _midi_label(min(midi_values)),
            "highestMidi": max(midi_values),
            "highestPitch": _midi_label(max(midi_values)),
        },
        "texture": texture,
        "averageNoteConfidence": avg_conf,
        "percussiveRatio": percussive_ratio,
        "chordsByBar": bar_chords[:64],
        "notes": raw_notes[:120],
        "abcNotation": abc_score,
        "musicXml": musicxml_score,
    }
