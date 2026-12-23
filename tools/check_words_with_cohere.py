#!/usr/bin/env python3
"""
Spot-check the word timings with an independent speech model: cut clips out of the audio at the times
tools/align_words.py found, transcribe each with Cohere Transcribe (the CohereLabs/cohere-transcribe-arabic-07-2026
checkpoint in the Hugging Face cache, which does Arabic and English), and compare. Clips cut at wrong times lose
or gain words.
  three-word clips   from a random place in a random verse
  one-word clips     a single word, from its start to its end. These catch a start or an end that's off, which a
                     three-word clip can hide (a start that's too early only adds silence to it). A third of them
                     are the first word of a verse, where the Arabic alignment first went wrong.

  tools/.venv-align/Scripts/python tools/check_words_with_cohere.py [--data AVD] [--clips 40] [--seed 7]
"""

import argparse
import difflib
import json
import os
import random
import re
import sys
import unicodedata

os.environ.setdefault("HF_HUB_OFFLINE", "1")
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from align_words import ROOT, SPEAKABLE, chapter_files, decode_audio, verse_words, SR  # noqa: E402

MODEL = "CohereLabs/cohere-transcribe-arabic-07-2026"


def norm_en(text):
    return re.sub(r"[^a-z' ]", " ", text.lower().replace("’", "'")).split()


def norm_ar(text):
    """Letters only, with the spellings a transcript may write differently made the same: hamza seats, alef
    wasla and madda, taa marbuta, alef maqsura."""
    t = re.sub(r"[ً-ْٰـ]", "", unicodedata.normalize("NFC", text))
    t = re.sub("[ٱأإآ]", "ا", t).replace("ة", "ه").replace("ى", "ي").replace("ؤ", "و").replace("ئ", "ي")
    return re.sub(r"[^ء-ي ]", " ", t).split()


LANGS = {"eng": ("en", norm_en), "arb": ("ar", norm_ar)}


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    p = argparse.ArgumentParser()
    p.add_argument("--data", default=os.path.join(ROOT, "NIVUK"), help="the aligned version's folder (default: NIVUK)")
    p.add_argument("--clips", type=int, default=40, help="clips of each kind")
    p.add_argument("--seed", type=int, default=7)
    p.add_argument("--quiet", action="store_true", help="only the totals")
    args = p.parse_args()
    import torch
    from transformers import AutoProcessor, CohereAsrForConditionalGeneration

    version = json.load(open(os.path.join(args.data, "version.json"), encoding="utf-8"))
    lang = (version.get("language") or {}).get("iso_639_3")
    code, norm = LANGS[lang]
    letters = SPEAKABLE[lang]
    chapters = [(c, st) for _, _, c, st in chapter_files(args.data) if os.path.exists(st + ".words.json")]
    rnd = random.Random(args.seed)
    processor = AutoProcessor.from_pretrained(MODEL)
    model = CohereAsrForConditionalGeneration.from_pretrained(MODEL, dtype=torch.bfloat16).to("cuda").eval()
    audio_cache = {}

    def hear(stem, start, end):
        if stem not in audio_cache:
            audio_cache.clear()
            audio_cache[stem] = decode_audio(next(stem + e for e in (".opus", ".mp3") if os.path.exists(stem + e)))
        clip = audio_cache[stem][int(max(0, start) * SR):int(end * SR)]
        inputs = processor(clip, sampling_rate=SR, return_tensors="pt", language=code).to("cuda", dtype=torch.bfloat16)
        with torch.inference_mode():
            out = model.generate(**inputs, max_new_tokens=32)
        heard = processor.decode(out, skip_special_tokens=True)
        return (heard[0] if isinstance(heard, list) else heard).strip()

    def pick_verse():
        chapter, stem = rnd.choice(chapters)
        wj = json.load(open(stem + ".words.json", encoding="utf-8"))
        _, verses = verse_words(stem)
        usfm, _, _, words = rnd.choice([v for v in verses if len(v[3]) >= 5 and v[0] in wj["verses"]])
        return stem, usfm, words, wj["verses"][usfm]

    exact3 = close3 = 0
    for n in range(args.clips):
        stem, usfm, words, times = pick_verse()
        i = rnd.randrange(0, len(words) - 3)
        if times[i][1] <= times[i][0]:          # skip a zero-length token (a dash)
            i += 1
        heard = hear(stem, times[i][0] / 1000 - 0.03, times[i + 2][1] / 1000 + 0.03)
        want, got = norm(" ".join(words[i:i + 3])), norm(heard)
        exact3 += got == want
        close3 += sum(1 for w in want if w in got) >= len(want) - 1 and abs(len(got) - len(want)) <= 1
        if not args.quiet:
            print(f"3w {n + 1:3d} {usfm:<10} want: {' '.join(want):<34} heard: {heard}")

    exact1 = close1 = firsts = first_ok = checked = 0
    for n in range(args.clips):
        stem, usfm, words, times = pick_verse()
        first = n % 3 == 0
        choices = [0] if first else [k for k in range(1, len(words) - 1)]
        choices = [k for k in choices if len(letters(words[k])) >= 3 and times[k][1] > times[k][0]]
        if not choices:
            continue
        k = rnd.choice(choices)
        end = times[k][1] / 1000 + 0.08
        if k + 1 < len(words):
            end = min(end, times[k + 1][0] / 1000 + 0.03)
        heard = hear(stem, times[k][0] / 1000 - 0.03, end)
        want, got = " ".join(norm(words[k])), " ".join(norm(heard))
        ok = got == want
        close = ok or difflib.SequenceMatcher(None, want, got).ratio() >= 0.75
        checked += 1
        exact1 += ok
        close1 += close
        firsts += first
        first_ok += first and close
        if not args.quiet:
            print(f"1w {n + 1:3d} {usfm:<10} {'first' if first else '     '} want: {want:<16} heard: {heard}"
                  f"{'' if close else '   <-- off'}")
    one = checked
    print(f"\n{args.data}: three-word clips heard exactly {exact3}/{args.clips}, at most one word off {close3}/{args.clips}. "
          f"One-word clips heard exactly {exact1}/{one}, nearly (a letter or two) {close1}/{one}; "
          f"verse-first words nearly right {first_ok}/{firsts}.")


if __name__ == "__main__":
    main()
