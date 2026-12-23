#!/usr/bin/env python3
"""
Turn downloaded clips into the app's background videos: a seamless 12 s loop (the end crossfades into
the start), a 720x1280 portrait and a 1280x720 landscape cut (H.264, no sound), and a WebP poster,
then add them to static/bg/manifest.json with their licence and credit.

  python tools/add_videos.py <folder with clips and sources.json>

sources.json: [{"file", "title", "mood", "author", "source_url", "license", "license_url", "attribution",
                "loop_start", "loop_end" (optional: the part of the clip to loop), ...}]
"""

import json
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BG = os.path.join(ROOT, "bible-reader", "static", "bg")
LOOP, FADE = 12.0, 1.5


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height,r_frame_rate:format=duration", "-of", "json", path],
                         capture_output=True, text=True, check=True).stdout
    j = json.loads(out)
    rate = j["streams"][0]["r_frame_rate"]
    num, den = (float(x) for x in rate.split("/"))
    return float(j["format"]["duration"]), (rate if den and num / den <= 30.5 else "30")  # exact, at most 30 fps


def make_loop(src, dst, w, h, start, span, fps):
    # xfade needs a constant frame rate on both inputs, and trim drops it, so fps comes after each trim
    graph = (f"[0:v]trim=start={start}:duration={span:.3f},setpts=PTS-STARTPTS,"
             f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},format=yuv420p,split[a][b];"
             f"[a]trim=start={FADE},setpts=PTS-STARTPTS,fps={fps}[main];[b]trim=duration={FADE},setpts=PTS-STARTPTS,fps={fps}[head];"
             f"[main][head]xfade=transition=fade:duration={FADE}:offset={span - 2 * FADE:.3f}[v]")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-filter_complex", graph, "-map", "[v]", "-an",
                    "-c:v", "libx264", "-preset", "slow", "-crf", "25", "-maxrate", "2200k", "-bufsize", "4400k", "-profile:v", "high", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", dst], check=True)


def main():
    folder = sys.argv[1]
    sources = json.load(open(os.path.join(folder, "sources.json"), encoding="utf-8"))
    manifest_path = os.path.join(BG, "manifest.json")
    manifest = json.load(open(manifest_path, encoding="utf-8"))
    have = {b["id"] for b in manifest}
    for s in sources:
        src = os.path.join(folder, s["file"])
        if not os.path.exists(src):
            print("missing", s["file"])
            continue
        vid = re.sub(r"[^a-z0-9]+", "-", os.path.splitext(s["file"])[0].lower()).strip("-") + "-loop"
        if vid in have:
            print("already added", vid)
            continue
        dur, fps = probe(src)
        start = float(s.get("loop_start", min(2.0, max(0.0, dur - (LOOP + FADE) - 0.1))))
        end = min(dur, float(s.get("loop_end", dur)))
        span = min(LOOP + FADE, end - start)
        if span < 6 + FADE:
            print(f"too short to loop ({end - start:.1f} s usable):", s["file"])
            continue
        files = {"portrait": f"bg/{vid}-p.mp4", "landscape": f"bg/{vid}-l.mp4", "poster": f"bg/{vid}-poster.webp"}
        make_loop(src, os.path.join(BG, f"{vid}-p.mp4"), 720, 1280, start, span, fps)
        make_loop(src, os.path.join(BG, f"{vid}-l.mp4"), 1280, 720, start, span, fps)
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", "1", "-i", os.path.join(BG, f"{vid}-p.mp4"), "-frames:v", "1",
                        "-vf", "scale=608:1080", "-c:v", "libwebp", "-quality", "80", os.path.join(BG, f"{vid}-poster.webp")], check=True)
        manifest.append({
            "id": vid, "type": "video", "title": s.get("title") or vid, "mood": s.get("mood") or "nature", "files": files,
            "author": s.get("author"), "source_url": s.get("source_url"), "license": s.get("license"),
            "license_url": s.get("license_url"), "attribution": s.get("attribution"),
        })
        have.add(vid)
        sizes = [os.path.getsize(os.path.join(BG, os.path.basename(f))) / 1e6 for f in files.values()]
        print(f"added {vid}: portrait {sizes[0]:.1f} MB, landscape {sizes[1]:.1f} MB, poster {sizes[2] * 1000:.0f} kB")
    tmp = manifest_path + ".tmp"
    with open(tmp, "w", encoding="utf-8", newline="\n") as f:
        json.dump(manifest, f, ensure_ascii=False, indent=1)
        f.write("\n")
    os.replace(tmp, manifest_path)
    print("videos in manifest:", sum(1 for b in manifest if b["type"] == "video"))


if __name__ == "__main__":
    main()
