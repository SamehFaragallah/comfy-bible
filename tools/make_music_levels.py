#!/usr/bin/env python3
"""
Make the quieter copies of each music track that iPhones play while the screen is locked:
static/music/levels/<id>-<percent>.m4a. On screen, the app sets any volume through Web Audio, but iOS
suspends Web Audio when the phone locks; the app then switches to the copy nearest the chosen volume
on a plain audio element, which keeps playing. 100% is the original file.

The levels match the app's LEVELS (bible-reader/static/app.js), about 3 dB apart. Every track is
already loudness-normalised to -18 LUFS, so the copies sit at the same place for all.

  python tools/make_music_levels.py           # make whatever is missing
  python tools/make_music_levels.py --force   # remake them all
"""

import argparse
import glob
import json
import math
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MUSIC = os.path.join(ROOT, "bible-reader", "static", "music")
LEVELS = {p: p / 100 for p in (5, 10, 18, 25, 35, 50, 70)}  # percent of full volume


def tracks():
    for path in sorted(glob.glob(os.path.join(MUSIC, "*.json"))):
        if os.path.basename(path) == "order.json":
            continue
        for t in json.load(open(path, encoding="utf-8")):
            if isinstance(t, dict) and t.get("id") and t.get("file"):
                yield t


def make(src, dst, gain):
    tmp = dst + ".part.m4a"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-af", f"volume={20 * math.log10(gain):.2f}dB",
                    "-ar", "44100", "-ac", "2", "-c:a", "aac", "-b:a", "64k", "-movflags", "+faststart", tmp], check=True)
    os.replace(tmp, dst)
    return dst


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--force", action="store_true")
    args = p.parse_args()
    os.makedirs(os.path.join(MUSIC, "levels"), exist_ok=True)
    wanted = {f"{t['id']}-{name}.m4a" for t in tracks() for name in LEVELS}
    for old in glob.glob(os.path.join(MUSIC, "levels", "*.m4a")):   # copies from an older set of levels
        if os.path.basename(old) not in wanted:
            os.remove(old)
            print("removed", os.path.basename(old))
    jobs = []
    for t in tracks():
        src = os.path.join(os.path.dirname(MUSIC), t["file"])
        if not os.path.exists(src):
            print("missing:", t["file"])
            continue
        for name, gain in LEVELS.items():
            dst = os.path.join(MUSIC, "levels", f"{t['id']}-{name}.m4a")
            if args.force or not os.path.exists(dst):
                jobs.append((src, dst, gain))
    with ThreadPoolExecutor(max_workers=8) as pool:
        for dst in pool.map(lambda j: make(*j), jobs):
            print("made", os.path.relpath(dst, MUSIC))
    size = sum(os.path.getsize(f) for f in glob.glob(os.path.join(MUSIC, "levels", "*.m4a")))
    print(f"{len(jobs)} files made; levels folder now {size / 1e6:.0f} MB")


if __name__ == "__main__":
    sys.exit(main())
