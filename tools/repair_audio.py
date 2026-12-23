"""Repair the chapters whose bible.com recording is damaged, so the site plays a fixed copy instead: server.py serves
<bible-reader>/data/repaired/<recording>/<CHAPTER>.mp3 in place of bible.com's file whenever one exists.

Four NIVUK chapters (recording 72) have the same faults, found by a scan of the whole library (December 2026):
  * Noise bursts in the pauses between words: a loud low rumble (strongest near 60 Hz, up to 10 dB louder than the
    voice) with a steady hiss on top. On phone and laptop speakers the rumble makes the voice sound loud and
    distorted (Isaiah 1 at 1:59, before verse 11). Some of it carries on under the words that follow.
  * Digital corruption over the last words and after them: a square wave of about +-0.6 added to the speech (in
    places a 10 ms pulse every 0.1 s), going past full scale.
  * They are also 3-4 dB quieter than the chapters around them, most likely because of those peaks.
bible.com has nothing better (its only MP3 is 32 kbps; the narrator's other edition is a different reading), and
our saved Opus copies have the same faults, so these are repaired from bible.com's MP3:
  1. Corruption: the square wave is subtracted, with its level taken per pulse; 1 ms either side of each edge and
     any jump left over are bridged, and the longer gaps filled with the sound beside them, mirrored. The speech
     under it stays. After the last word (silence plus more corruption) the sound fades out over 30 ms. The spans
     and fade points below were measured by hand from the waveforms.
  2. Rumble: a zero-phase high-pass over the whole chapter, a 6th-order Butterworth at 75 Hz run both ways
     (-22 dB at 61 Hz, -0.9 dB at 90 Hz, -0.3 dB at 100 Hz; the narrator's voice sits around 100-115 Hz).
  3. Noise bursts: inside each pause whose low end is loud, the sound is turned down by 50 dB, so it is silent like
     the pauses of every other chapter: from 150 ms after the word before to 120 ms before the next (the word
     timings can be 0.1 s off), with 20 ms fades. A pause that holds a word the timings missed is left alone.
  4. Level: the voice stays as loud as bible.com's (turned down only if a peak would pass -1 dBTP). Raising it to
     match the chapters around them would mean limiting hundreds of peaks, so it is left.
  5. MP3, 64 kbps CBR mono at 48 kHz (bible.com's is 32 kbps with nothing above about 9 kHz; what this adds is
     about 18 dB below what bible.com's own encoding left). The length and timing stay exactly the same, so
     bible.com's verse timings and our word timings still fit.

usage (from this folder):  python -I repair_audio.py [--out ../bible-reader/data/repaired] [--work DIR] [CHAPTER ...]
needs: numpy, scipy, ffmpeg (with libmp3lame) on PATH, and the word timings in ../NIVUK (tools/align_words.py).
--work keeps the downloads and a before/after WAV of each chapter (default: a temporary folder).
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.request
from glob import glob

import numpy as np
from scipy.ndimage import median_filter
from scipy.signal import butter, correlate, sosfiltfilt

SR = 48000
VERSION, RECORDING = 113, 72
HERE = os.path.dirname(os.path.abspath(__file__))
WORDS_DIR = os.path.join(HERE, "..", "NIVUK")
AUDIO_API = "https://www.bible.com/api/bible/audio?usfm={usfm}&versionId={vid}"

CHAPTERS = {
    # chapter: ((start, end) of the corruption over the last words, s; where the fade-out after the last word starts, s)
    "ISA.1": ((329.60, 330.85), 330.80),   # "...with no one to quench the fire." (the last word ends 330.73)
    "RUT.1": ((226.20, 226.31), 227.98),   # one burst inside the last sentence; speech dies away at 227.95
    "JOB.10": ((158.42, 158.55), 159.77),  # one burst; the last word sounds until 159.75 (its timing says 159.65)
    "EZK.19": ((143.39, 144.28), 144.25),  # pulses every 0.1 s from 143.40 to the end; the last word ends 144.23
}

HP75 = butter(6, 75, "highpass", fs=SR, output="sos")
LP85 = butter(6, 85, "lowpass", fs=SR, output="sos")
HF39 = butter(4, [3000, 9000], "bandpass", fs=SR, output="sos")


# ------------------------------------------------------------------ input

def fetch(url, path):
    req = urllib.request.Request(url, headers={"User-Agent": "ComfyBible/1.0 (repair_audio.py)"})
    with urllib.request.urlopen(req, timeout=60) as r:
        data = r.read()
    with open(path, "wb") as f:
        f.write(data)


def recording(usfm, work):
    """bible.com's recording: its MP3 (downloaded once into work) and verse timings."""
    meta = os.path.join(work, f"{usfm}.audio.json")
    if not os.path.exists(meta):
        fetch(AUDIO_API.format(usfm=usfm, vid=VERSION), meta)
    recs = json.load(open(meta, encoding="utf-8")).get("recordings") or []
    rec = next((r for r in recs if r.get("id") == RECORDING), None)
    if not rec or not rec.get("mp3Url"):
        sys.exit(f"{usfm}: bible.com has no recording {RECORDING}")
    mp3 = os.path.join(work, f"{usfm}.orig.mp3")
    if not os.path.exists(mp3):
        fetch(rec["mp3Url"], mp3)
    return mp3, [t["usfm"] for t in rec.get("verseTimings") or []]


def words_in_order(usfm, verse_order):
    """Each word's (start, end) in seconds in reading order; None for a word the timings missed, or for a verse
    with no word timings at all (a pause across one of those is never silenced)."""
    book, ch = usfm.split(".")
    path = glob(os.path.join(WORDS_DIR, f"*-{book}", f"{book}.{int(ch):03d}.words.json"))[0]
    data = json.load(open(path, encoding="utf-8"))
    if data.get("recording") != RECORDING:
        sys.exit(f"{usfm}: the word timings are for recording {data.get('recording')}")
    verses = data["verses"]
    out = []
    for v in verse_order or list(verses):
        ws = verses.get(v) or []
        if not ws:
            out.append(None)
        for s, e in ws:
            out.append((s / 1000, e / 1000) if e > s else None)
    return out


def decode(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", str(SR),
                          "-c:a", "pcm_f32le", "-f", "f32le", "-"], capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype="<f4").astype(np.float64)


# ------------------------------------------------------------------ repairs

def db(p):
    return 10 * np.log10(np.maximum(p, 1e-20))


def ramp(n):
    return 0.5 - 0.5 * np.cos(np.linspace(0, np.pi, n))


def jumps(x, d, pad):
    """Spans (sample indexes) around sample-to-sample jumps bigger than d, merged when closer than 8 ms."""
    idx = np.flatnonzero(np.abs(np.diff(x)) > d)
    if not len(idx):
        return []
    g = np.flatnonzero(np.diff(idx) > int(0.008 * SR))
    st, en = np.concatenate([[idx[0]], idx[g + 1]]), np.concatenate([idx[g], [idx[-1]]])
    return [(s - pad, e + pad) for s, e in zip(st, en)]


def bridge(r, s0, e0):
    s0, e0 = max(s0, 1), min(e0, len(r) - 2)
    if e0 > s0:
        r[s0:e0] = np.interp(np.arange(s0, e0), [s0 - 1, e0], [r[s0 - 1], r[e0]])


def mirror_fill(r, s0, e0):
    """Fill a gap with the sound on either side of it, mirrored and cross-faded (equal power), so a gap inside a
    word keeps its texture instead of going silent."""
    n = e0 - s0
    if s0 - n < 0 or e0 + n > len(r):
        return
    t = np.linspace(0, np.pi / 2, n)
    r[s0:e0] = r[s0 - n:s0][::-1] * np.cos(t) + r[e0:e0 + n][::-1] * np.sin(t)


def fix_corruption(x, t0, t1):
    """Subtract the square wave (offset plateaus of about +-0.6) added to the speech between t0 and t1.
    Returns the repaired sound, the number of pulse edges, and how much was filled from the sound beside it (s)."""
    y = x.copy()
    a, b = int(t0 * SR), int(t1 * SR)
    lo, hi = max(a - int(0.05 * SR), 0), min(b + int(0.05 * SR), len(x))   # room for the filters at the ends
    s = x[lo:hi]
    med = median_filter(s, size=49)                      # 1 ms: follows the plateaus, not the speech riding on them
    big = med[np.abs(med) > 0.4]
    if not (big > 0).any() or not (big < 0).any():
        return y, 0, 0.0
    c = (big[big > 0].mean() - big[big < 0].mean()) / 2  # the plateau level
    k = np.clip(np.round(med / c), -1, 1)
    k[:a - lo] = 0
    k[b - lo:] = 0
    # A pulse jumps by about c within 0.25 ms at both ends. A loud vowel can also hold the 1 ms median past c/2,
    # but it rises far more slowly, so only runs with steep edges are taken as corruption.
    steep = np.zeros(len(s))
    steep[6:-6] = np.abs(s[12:] - s[:-12])

    def sharp(j):
        return steep[max(j - 24, 0):j + 24].max() >= 0.35

    chg = np.flatnonzero(np.diff(k)) + 1
    bounds = np.concatenate([[0], chg, [len(s)]])
    off = np.zeros(len(s))
    edges = []
    for i0, i1 in zip(bounds[:-1], bounds[1:]):
        if k[i0] and sharp(i0) and sharp(i1):            # each pulse's own level, within 0.12 of c
            off[i0:i1] = k[i0] * c + np.clip(np.median(s[i0:i1]) - k[i0] * c, -0.12, 0.12)
            edges += [i0, i1]
    r = s - off
    h = int(0.001 * SR)
    gaps = [(j - h, j + h) for j in sorted(set(edges))]  # each edge, 1 ms either side (the MP3 smeared them)
    near = np.zeros(len(s), bool)
    for j in edges:
        near[max(j - 3 * h, 0):j + 3 * h] = True
    for s0, e0 in jumps(r, 0.25, h):                     # jumps left over beside the edges (speech has its own)
        if near[max(s0, 0):e0].any():
            gaps.append((s0, e0))
    merged = []
    for s0, e0 in sorted(gaps):
        if merged and s0 <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e0)
        else:
            merged.append([s0, e0])
    for s0, e0 in merged:
        bridge(r, s0, e0)
    y[lo:hi] = r
    filled = 0
    for s0, e0 in merged:                                # gaps longer than 4 ms get the sound beside them
        if e0 - s0 > int(0.004 * SR):
            mirror_fill(y, lo + s0, lo + e0)
            filled += e0 - s0
    # Last, any 5 ms in the span with more 3-9 kHz than any 5 ms of the 10 s of speech before it is a click left
    # over (in Isaiah 1, where loud speech and dense pulses overlap): filled the same way, 1 ms either side.
    n5, ref0 = int(0.005 * SR), max(a - 10 * SR, 0)
    band = sosfiltfilt(HF39, y[ref0:hi])
    energy = np.array([np.mean(band[i:i + n5] ** 2) for i in range(0, b - ref0 - n5, n5)])
    ref_max = energy[: (a - ref0) // n5].max()
    clicks = [(ref0 + k * n5 - h, ref0 + (k + 1) * n5 + h) for k in range((a - ref0) // n5, len(energy))
              if energy[k] > ref_max]
    for s0, e0 in clicks:
        mirror_fill(y, s0, e0)
        filled += e0 - s0
    return y, len(set(edges)), filled / SR


def tail_envelope(n, at, fade=0.03):
    g = np.ones(n)
    a, nf = int(at * SR), int(fade * SR)
    g[a:a + nf] = 1 - ramp(nf)
    g[a + nf:] = 0.0
    return g


def noisy_pauses(x, words):
    """Pauses between two timed words (nothing missed in between) whose low end is loud: the loudest 100 ms below
    85 Hz within 12 dB of the speech level, and at least 40% of the pause's sound below 85 Hz."""
    lo = sosfiltfilt(LP85, x)
    inw = np.zeros(len(x), bool)
    for w in words:
        if w:
            inw[int(w[0] * SR):int(w[1] * SR)] = True
    n = int(0.1 * SR)
    frames = x[inw][: (inw.sum() // n) * n].reshape(-1, n)
    speech = float(np.median(db((frames ** 2).mean(axis=1))))
    out = []
    for w0, w1 in zip(words[:-1], words[1:]):
        if not (w0 and w1) or w1[0] - w0[1] < 0.25:
            continue
        a, b = int((w0[1] + 0.06) * SR), int((w1[0] - 0.06) * SR)
        if b - a < n:
            continue
        seg, sl = x[a:b], lo[a:b]
        m = (b - a) // n
        lf_max = db((sl[:m * n].reshape(m, n) ** 2).mean(axis=1)).max()
        share = (sl ** 2).sum() / max((seg ** 2).sum(), 1e-20)
        if lf_max > speech - 12 and share >= 0.4:
            out.append((w0[1], w1[0], lf_max - speech))
    return out, speech


def silence_pauses(y, pauses, lead=0.15, tail=0.12, fade=0.02, att_db=-50.0):
    """Turn the inside of each noisy pause down by att_db: from lead after the word before to tail before the next.
    The word timings can be 0.1 s off (a word's last sound ringing on, the next one starting early), and the noise is
    as loud as the voice in every band but the lowest, where a word's own tail can't be told from it; so the margins
    are wide. What they leave is a little hiss beside some words: its rumble is already gone (the high-pass)."""
    g = np.ones(len(y))
    lo_g = 10 ** (att_db / 20)
    nf = int(fade * SR)
    report = []
    for e0, s1, rel in pauses:
        start, stop = e0 + lead, s1 - tail
        a, b = int(start * SR), int(stop * SR)
        if b - a < 2 * nf + int(0.02 * SR):
            continue
        env_ = np.full(b - a, lo_g)
        env_[:nf] = 1 - (1 - lo_g) * ramp(nf)
        env_[-nf:] = lo_g + (1 - lo_g) * ramp(nf)
        g[a:b] = np.minimum(g[a:b], env_)
        report.append((e0, s1, start, stop, rel))
    return y * g, report


def loudness(y, work, name):
    """EBU R128 integrated loudness (LUFS) and true peak (dBTP), from ffmpeg's ebur128 filter."""
    path = os.path.join(work, name + ".f32")
    y.astype("<f4").tofile(path)
    err = subprocess.run(["ffmpeg", "-nostats", "-hide_banner", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", path,
                          "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True).stderr
    os.remove(path)
    summary = err[err.rfind("Summary:"):]
    i = float(re.search(r"I:\s+(-?[\d.]+) LUFS", summary).group(1))
    tp = float(re.search(r"True peak:\s+Peak:\s+(-?[\d.]+|-inf) dBFS", summary).group(1))
    return i, tp


def save_wav(path, y):
    import wave
    pcm = (np.clip(y, -1, 1) * 32767).round().astype("<i2")
    with wave.open(path, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes(pcm.tobytes())


def encode(y, path, work):
    raw = os.path.join(work, "encode.f32")
    y.astype("<f4").tofile(raw)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", raw,
                    "-c:a", "libmp3lame", "-b:a", "64k", "-ar", str(SR), "-ac", "1", path], check=True)
    os.remove(raw)


# ------------------------------------------------------------------ main

def repair(usfm, out_dir, work):
    span, fade_at = CHAPTERS[usfm]
    mp3, verse_order = recording(usfm, work)
    x = decode(mp3)
    words = words_in_order(usfm, verse_order)
    timed = [w for w in words if w]
    print(f"\n== {usfm}: {len(x) / SR:.2f} s, {len(timed)} timed words ({len(words) - len(timed)} missed), "
          f"last word ends {timed[-1][1]:.2f} s, peak {20 * np.log10(np.abs(x).max()):+.1f} dBFS")

    y, edges, filled = fix_corruption(x, *span)
    a, b = int(span[0] * SR), int(span[1] * SR)
    print(f"   corruption {span[0]:.2f}-{span[1]:.2f} s: {edges} pulse edges, {filled * 1000:.0f} ms filled from nearby; "
          f"peak there {np.abs(x[a:b]).max():.2f} -> {np.abs(y[a:b]).max():.2f}, biggest jump "
          f"{np.abs(np.diff(x[a:b])).max():.2f} -> {np.abs(np.diff(y[a:b])).max():.2f}")
    tail = tail_envelope(len(y), fade_at)
    y = sosfiltfilt(HP75, y * tail)                    # silent tail first, so its pulses can't ring into the words
    pauses, speech = noisy_pauses(x, words)
    y, report = silence_pauses(y, pauses)
    y *= tail
    print(f"   speech level {speech:.1f} dBFS; {len(report)} of {len(pauses)} noisy pauses silenced (the others are too short):")
    for e0, s1, st, sp, rel in report:
        print(f"     {e0:7.2f}-{s1:7.2f}  low end {rel:+5.1f} dB vs speech  silenced {st:7.2f}-{sp:7.2f}")
    # the voice must not change: every word's sound between 300 Hz and 8 kHz, before and after (but the last
    # words under the corruption, which do change)
    band = butter(4, [300, 8000], "bandpass", fs=SR, output="sos")
    bx, by = sosfiltfilt(band, x), sosfiltfilt(band, y)
    changes = []
    for w in timed:
        i, j = int(w[0] * SR), int(w[1] * SR)
        if j - i > int(0.04 * SR) and w[1] < span[0]:
            changes.append((db(np.mean(by[i:j] ** 2)) - db(np.mean(bx[i:j] ** 2)), w[0]))
    worst = sorted(changes)[:3]
    print(f"   the voice: {sum(abs(c) > 1 for c, _ in changes)} of {len(changes)} words changed by more than 1 dB "
          f"(300 Hz-8 kHz); most changed: " + ", ".join(f"{c:+.1f} dB at {t:.2f} s" for c, t in worst))

    # level: the voice stays as loud as bible.com's; only turned down if a peak would pass -1 dBTP
    i_orig, _ = loudness(x, work, "orig")
    i_fix, tp_fix = loudness(y, work, "fixed")
    gain = min(0.0, -1.0 - tp_fix)
    y *= 10 ** (gain / 20)
    print(f"   loudness {i_orig:.1f} LUFS -> {i_fix + gain:.1f} (the noise is gone; the voice is not quieter), "
          f"gain {gain:+.1f} dB, true peak {tp_fix + gain:.1f} dBTP")

    os.makedirs(os.path.join(out_dir, str(RECORDING)), exist_ok=True)
    dest = os.path.join(out_dir, str(RECORDING), f"{usfm}.mp3")
    encode(y, dest, work)
    z = decode(dest)
    scale = float(np.dot(z[:len(y)], y[:len(z)]) / np.dot(y[:len(z)], y[:len(z)]))
    if abs(scale - 1) > 0.005:                          # LAME turns 64 kbps down by about 5%: put it back
        encode(y / scale, dest, work)
        z = decode(dest)
    n = min(len(z), len(y))
    seg = slice(SR * 20, SR * 30)
    lag = int(np.argmax(correlate(z[seg], y[seg][2000:-2000], "valid", method="fft"))) - 2000
    err = db(np.mean((z[:n] - y[:n]) ** 2)) - db(np.mean(y[:n] ** 2))
    print(f"   {dest}: {os.path.getsize(dest) / 1e6:.2f} MB, {len(z) / SR:.3f} s (original {len(x) / SR:.3f}), "
          f"offset {lag} samples, encoder level {scale:.3f} (put back), MP3 error {err:.1f} dB, "
          f"peak {20 * np.log10(np.abs(z).max()):+.1f} dBFS")
    save_wav(os.path.join(work, f"{usfm}.before.wav"), x)
    save_wav(os.path.join(work, f"{usfm}.after.wav"), z)


def main():
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("chapters", nargs="*", default=list(CHAPTERS))
    p.add_argument("--out", default=os.path.join(HERE, "..", "bible-reader", "data", "repaired"))
    p.add_argument("--work", default=None)
    args = p.parse_args()
    work = args.work or tempfile.mkdtemp(prefix="repair-audio-")
    os.makedirs(work, exist_ok=True)
    for usfm in args.chapters:
        if usfm not in CHAPTERS:
            sys.exit(f"{usfm}: no repair measured for it (see CHAPTERS)")
        repair(usfm, args.out, work)
    print(f"\nbefore/after WAVs and downloads in {work}")


if __name__ == "__main__":
    main()
