#!/usr/bin/env python3
"""Generate deterministic Vietnamese sales WAV fixtures (16-bit PCM, 16 kHz, mono).

Uses edge_tts (vi-VN-NamMinhNeural / vi-VN-HoaiMyNeural) and imageio_ffmpeg.
All output WAV files are padded with >= 1.2s trailing silence so VAD emits speech_end
cleanly under Chrome --use-file-for-fake-audio-capture=<wav>%noloop.
"""

import asyncio
import json
import os
import subprocess
import sys
import tempfile
import wave
from pathlib import Path

import edge_tts
import imageio_ffmpeg

SCRIPT_DIR = Path(__file__).resolve().parent
FIXTURES_DIR = SCRIPT_DIR / "fixtures"

FIXTURE_SPECS = [
    {
        "filename": "s1_pitch.wav",
        "voice": "vi-VN-NamMinhNeural",
        "segments": [
            "Chào anh Minh, bên em là NovaCRM, hôm nay em xin phép trình bày nhanh gói Enterprise quản lý đội sale ạ."
        ],
        "trailing_silence_sec": 1.5,
    },
    {
        "filename": "s2_pricing_vnd.wav",
        "voice": "vi-VN-NamMinhNeural",
        "segments": [
            "Hiện tại gói đó đang ưu đãi 20%, chỉ còn 12 triệu đồng một năm cho 10 tài khoản ạ."
        ],
        "trailing_silence_sec": 1.5,
    },
    {
        "filename": "s3_filler_correction.wav",
        "voice": "vi-VN-HoaiMyNeural",
        "segments": [
            "À ừm, bên em giảm, à không, bên em tặng thêm 2 tháng sử dụng miễn phí cho đội mình nhé."
        ],
        "trailing_silence_sec": 1.5,
    },
    {
        "filename": "s4_jargon_vat.wav",
        "voice": "vi-VN-HoaiMyNeural",
        "segments": [
            "Bên em xuất hóa đơn đỏ VAT điện tử, hỗ trợ chữ ký số và theo dõi công nợ tự động ạ."
        ],
        "trailing_silence_sec": 1.5,
    },
    {
        "filename": "s5_unfinished_pause.wav",
        "voice": "vi-VN-NamMinhNeural",
        "segments": [
            "Và nếu trong 14 ngày dùng thử mà bên anh thấy",
            "chưa phù hợp thì bên em hoàn tiền 100% không mất phí gì hết ạ.",
        ],
        "pause_between_sec": 1.5,
        "trailing_silence_sec": 1.5,
    },
]


async def synthesize_mp3(text: str, voice: str, out_mp3: Path, attempts: int = 4) -> None:
    last_err = None
    for attempt in range(1, attempts + 1):
        try:
            communicate = edge_tts.Communicate(text, voice)
            await communicate.save(str(out_mp3))
            if out_mp3.exists() and out_mp3.stat().st_size > 0:
                return
        except Exception as exc:
            last_err = exc
            if attempt < attempts:
                await asyncio.sleep(1.0 * attempt)
    raise RuntimeError(f"edge_tts failed after {attempts} attempts for {voice}: {last_err}")


def convert_to_pcm16_wav(ffmpeg_exe: str, mp3_path: Path, wav_path: Path) -> None:
    cmd = [
        ffmpeg_exe,
        "-y",
        "-i",
        str(mp3_path),
        "-ar",
        "16000",
        "-ac",
        "1",
        "-sample_fmt",
        "s16",
        "-c:a",
        "pcm_s16le",
        str(wav_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if proc.returncode != 0:
        raise RuntimeError(f"ffmpeg failed for {mp3_path}: {proc.stderr}")


def make_silence_frames(duration_sec: float, sample_rate: int = 16000) -> bytes:
    num_samples = int(round(duration_sec * sample_rate))
    return b"\x00\x00" * num_samples


def build_wav_from_segments(
    ffmpeg_exe: str,
    spec: dict,
    tmp_dir: Path,
    out_wav: Path,
) -> dict:
    voice = spec["voice"]
    pause_sec = float(spec.get("pause_between_sec", 0.0))
    trailing_sec = float(spec.get("trailing_silence_sec", 1.4))
    if trailing_sec < 1.2:
        raise ValueError(f"trailing_silence_sec must be >= 1.2s, got {trailing_sec}")

    combined_frames = bytearray()
    for idx, text in enumerate(spec["segments"]):
        mp3_path = tmp_dir / f"{out_wav.stem}_{idx}.mp3"
        seg_wav_path = tmp_dir / f"{out_wav.stem}_{idx}.wav"
        asyncio.run(synthesize_mp3(text, voice, mp3_path))
        convert_to_pcm16_wav(ffmpeg_exe, mp3_path, seg_wav_path)
        with wave.open(str(seg_wav_path), "rb") as wf:
            assert wf.getnchannels() == 1
            assert wf.getsampwidth() == 2
            assert wf.getframerate() == 16000
            combined_frames.extend(wf.readframes(wf.getnframes()))
        if idx < len(spec["segments"]) - 1 and pause_sec > 0:
            combined_frames.extend(make_silence_frames(pause_sec, 16000))

    combined_frames.extend(make_silence_frames(trailing_sec, 16000))

    with wave.open(str(out_wav), "wb") as out_wf:
        out_wf.setnchannels(1)
        out_wf.setsampwidth(2)
        out_wf.setframerate(16000)
        out_wf.writeframes(bytes(combined_frames))

    return verify_wav(out_wav)


def verify_wav(wav_path: Path) -> dict:
    if not wav_path.exists():
        raise FileNotFoundError(f"Missing WAV file: {wav_path}")
    with wave.open(str(wav_path), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        nframes = wf.getnframes()
        duration_sec = round(nframes / float(framerate), 3) if framerate else 0.0

    if channels != 1 or sampwidth != 2 or framerate != 16000:
        raise AssertionError(
            f"Invalid WAV format for {wav_path.name}: "
            f"channels={channels}, sampwidth={sampwidth}, framerate={framerate}"
        )
    if duration_sec < 1.5:
        raise AssertionError(f"WAV unexpectedly short ({duration_sec}s): {wav_path.name}")

    return {
        "file": wav_path.name,
        "channels": channels,
        "sampwidth": sampwidth,
        "framerate": framerate,
        "nframes": nframes,
        "durationSec": duration_sec,
        "bytes": wav_path.stat().st_size,
    }


def main() -> int:
    verify_only = "--verify-only" in sys.argv[1:]
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)

    results = []
    if verify_only:
        for spec in FIXTURE_SPECS:
            results.append(verify_wav(FIXTURES_DIR / spec["filename"]))
    else:
        ffmpeg_exe = imageio_ffmpeg.get_ffmpeg_exe()
        with tempfile.TemporaryDirectory(prefix="glt_wav_") as tmp_str:
            tmp_dir = Path(tmp_str)
            for spec in FIXTURE_SPECS:
                out_wav = FIXTURES_DIR / spec["filename"]
                info = build_wav_from_segments(ffmpeg_exe, spec, tmp_dir, out_wav)
                results.append(info)

    print(json.dumps({"ok": True, "fixturesDir": str(FIXTURES_DIR), "fixtures": results}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
