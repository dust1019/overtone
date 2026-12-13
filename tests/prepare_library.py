import array
import math
import os
from pathlib import Path
import struct
import sys
import time
import wave
import zlib

from mutagen.id3 import TALB, TDRC, TIT2, TPE1, TPE2, TRCK
from mutagen.wave import WAVE


def png(color):
    def chunk(kind, content):
        return struct.pack(">I", len(content)) + kind + content + struct.pack(">I", zlib.crc32(kind + content))

    side = 120
    rows = []
    for row in range(side):
        rgb = bytearray([0])
        for column in range(side):
            shade = (row * 2 + column) // 4 - 35
            rgb.extend(max(0, min(255, value + shade)) for value in color)
        rows.append(rgb)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", side, side, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"".join(rows))) + chunk(b"IEND", b"")


def prepare(root):
    entries = [
        ("海岸线", "潮汐慢慢退去", (210, 130, 72), 220),
        ("夜航", "灯光划过夜色", (65, 98, 131), 280),
        ("晨雾", "远处的雾渐渐散去", (97, 117, 103), 330),
    ]
    for index, (title, lyric, color, frequency) in enumerate(entries):
        folder = root / title
        folder.mkdir(parents=True, exist_ok=True)
        stem = f"{title} - 池袋西口" if index == 0 else title
        audio = folder / f"{stem}.wav"
        sample_rate = 8000
        with wave.open(str(audio), "wb") as stream:
            stream.setparams((1, 2, sample_rate, 0, "NONE", "not compressed"))
            stream.writeframes(array.array("h", (int(400 * math.sin(2 * math.pi * frequency * i / sample_rate)) for i in range(60 * sample_rate))).tobytes())
        tagged = WAVE(audio)
        tagged.add_tags()
        tagged.tags.add(TALB(encoding=3, text=["海边电台"]))
        tagged.tags.add(TPE2(encoding=3, text=["池袋西口"]))
        tagged.tags.add(TDRC(encoding=3, text=["2024"]))
        tagged.tags.add(TRCK(encoding=3, text=[str(3 - index)]))
        if index:
            tagged.tags.add(TIT2(encoding=3, text=[title]))
            tagged.tags.add(TPE1(encoding=3, text=["池袋西口", "静海"] if index == 1 else ["静海"]))
        tagged.save()
        (folder / f"{stem}.lrc").write_text(f"[00:00.00]{lyric}\n[00:12.00]沿着海岸线向前\n", encoding="utf-8")
        (folder / "cover.png").write_bytes(png(color))
        modified = time.time() - 10 - index * 10
        os.utime(audio, (modified, modified))


if __name__ == "__main__":
    prepare(Path(sys.argv[1]))
