#!/usr/bin/env python3
"""
Turn downloaded audio into app tracks and list them: nature soundscapes become seamless loops (up to
5 minutes, the end crossfading into the start); music is kept whole up to 8 minutes, and longer pieces
become an 8-minute seamless loop. Everything is loudness-normalised
to -18 LUFS like the other tracks and saved as AAC in static/music/. Nature sounds are listed in
static/music/nature.json and music in static/music/more.json, with licence and credit.
Then run tools/make_music_levels.py for the iPhone copies.

  python tools/add_music.py <folder with audio and sources.json>

sources.json: [{"file", "group": "nature"|"music", "title", "artist", "mood", "source_url", "license",
                "license_url", "attribution", "trim_start" (optional, seconds to skip),
                "filter" (optional ffmpeg audio filter, e.g. "highpass=f=180"), ...}]
"""

import json
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MUSIC = os.path.join(ROOT, "bible-reader", "static", "music")
TARGET = "I=-18:TP=-1.5:LRA=11"
MAX_NATURE, MAX_MUSIC, XFADE, XFADE_MUSIC = 300.0, 480.0, 3.0, 6.0


def duration(path):
    return float(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
                                capture_output=True, text=True, check=True).stdout.strip())


def loudnorm_to_aac(src, dst, prefilter=""):
    pre = prefilter + "," if prefilter else ""
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostats", "-i", src, "-af", f"{pre}loudnorm={TARGET}:print_format=json",
                        "-f", "null", "-"], capture_output=True, text=True)
    m = json.loads(re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", r.stderr, re.S).group(0))
    af = (f"{pre}loudnorm={TARGET}:measured_I={m['input_i']}:measured_TP={m['input_tp']}:measured_LRA={m['input_lra']}"
          f":measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true")
    subprocess.run(["ffmpeg", "-hide_banner", "-v", "error", "-y", "-i", src, "-af", af, "-ar", "44100", "-ac", "2",
                    "-map_metadata", "-1", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", dst], check=True)
    return m["input_i"]


def seamless_loop(src, dst_wav, longest=MAX_NATURE, fade=XFADE, start=0.0, pre=""):
    """Up to `longest` seconds from `start`, with the last `fade` seconds crossfaded into the first.
    The source is opened twice: with FFmpeg 7.1, acrossfade outputs nothing when both inputs come from one asplit."""
    span = min(duration(src) - start, longest)
    pre = pre + "," if pre else ""
    fmt = "asetpts=PTS-STARTPTS,aformat=sample_rates=44100:channel_layouts=stereo"
    graph = (f"[0:a]{pre}atrim=start={start + fade}:end={start + span},{fmt}[body];"
             f"[1:a]{pre}atrim=start={start}:end={start + fade},{fmt}[head];"
             f"[body][head]acrossfade=d={fade}:c1=tri:c2=tri[out]")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-i", src, "-filter_complex", graph, "-map", "[out]",
                    "-c:a", "pcm_s16le", dst_wav], check=True)
    if not os.path.exists(dst_wav) or os.path.getsize(dst_wav) < 44100 * 4:
        raise RuntimeError(f"looping {src} produced no audio")


def main():
    folder = sys.argv[1]
    sources = json.load(open(os.path.join(folder, "sources.json"), encoding="utf-8"))
    lists = {"nature": os.path.join(MUSIC, "nature.json"), "music": os.path.join(MUSIC, "more.json")}
    current = {g: (json.load(open(p, encoding="utf-8")) if os.path.exists(p) else []) for g, p in lists.items()}
    have = set()
    for p in os.listdir(MUSIC):
        if p.endswith(".json") and p != "order.json":
            have.update(t.get("id") for t in json.load(open(os.path.join(MUSIC, p), encoding="utf-8")) if isinstance(t, dict))
    with tempfile.TemporaryDirectory() as tmp:
        for s in sources:
            src = os.path.join(folder, s["file"])
            group = "nature" if s.get("group") == "nature" else "music"
            tid = re.sub(r"[^a-z0-9]+", "-", (s.get("title") or s["file"]).lower()).strip("-")
            if tid in have or not os.path.exists(src):
                print("skip", tid, "(already listed)" if tid in have else "(file missing)")
                continue
            out = os.path.join(MUSIC, f"{tid}.m4a")
            if group == "nature":
                wav = os.path.join(tmp, tid + ".wav")
                seamless_loop(src, wav, start=float(s.get("trim_start", 0)), pre=s.get("filter", ""))
                was = loudnorm_to_aac(wav, out)
                change = "looped seamlessly, loudness-normalized and re-encoded to AAC"
                if s.get("filter") or s.get("trim_start"):
                    change = "cleaned up, " + change
            elif duration(src) > MAX_MUSIC:
                wav = os.path.join(tmp, tid + ".wav")
                seamless_loop(src, wav, MAX_MUSIC, XFADE_MUSIC)
                was = loudnorm_to_aac(wav, out)
                change = f"shortened to {MAX_MUSIC / 60:.0f} minutes as a seamless loop, loudness-normalized and re-encoded to AAC"
            else:
                was = loudnorm_to_aac(src, out)
                change = "loudness-normalized and re-encoded to AAC"
            entry = {
                "id": tid, "title": s.get("title") or tid, "artist": s.get("artist"), "file": f"music/{tid}.m4a",
                "duration_seconds": round(duration(out), 1), "mood": s.get("mood"), "group": group,
                "source_url": s.get("source_url"), "license": s.get("license"), "license_url": s.get("license_url"),
                "attribution": (s.get("attribution") or "").rstrip() + f" (Changes: {change}.)",
            }
            current[group].append(entry)
            have.add(tid)
            print(f"added {group:6} {tid:34} {entry['duration_seconds']:6.1f}s  {os.path.getsize(out) / 1e6:4.1f} MB  (was {was} LUFS)")
    for g, p in lists.items():
        if current[g]:
            with open(p + ".tmp", "w", encoding="utf-8", newline="\n") as f:
                json.dump(current[g], f, ensure_ascii=False, indent=2)
                f.write("\n")
            os.replace(p + ".tmp", p)
    print("nature tracks:", len(current["nature"]), "| new music tracks:", len(current["music"]))


if __name__ == "__main__":
    main()
