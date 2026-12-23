#!/usr/bin/env python3
"""
Find exactly when each word is spoken in a downloaded audio Bible (NIVUK in English, AVD in Arabic), so
the app can highlight word by word.

How: forced alignment. A wav2vec2 speech model turns each verse's audio into letter probabilities every
20 ms; a Viterbi search then fits the verse's known text to them. bible.com's verse timings anchor each
verse, so a slip can never spread past one verse. The model follows the folder's language (version.json):
  English  facebook/wav2vec2-large-960h-lv60-self
  Arabic   facebook/mms-1b-all with its Arabic adapter. The text is matched without its vowel marks (the
           model was trained on unvowelled Arabic: with the marks it can't follow the text at all). MMS was
           trained on Bible clips cut at the first word, which shows in three ways, each handled below: given a
           clip that starts in a pause it puts the first word at the clip's start (so each clip starts inside the
           speech before the verse); it hears pauses as word breaks (so a verse may start and end with one); and
           depending on where a clip starts and ends it sometimes doesn't hear a verse's first or last word at
           all (so those verses are aligned again with more audio either side). It writes spoken numbers as
           digits, so number words (census lists) are matched less closely than the rest.

The words are the verse text split on whitespace: the same tokens the app highlights, so the n-th
time pair belongs to the n-th word on screen.

OUTPUT (next to the audio)
  43-JHN/JHN.001.words.json   {"recording": 72, "model": ..., "verses": {"JHN.1.1": [[start_ms, end_ms], ...]},
                               "scores": {"JHN.1.1": [0..1 per word]}}
  bible_audio.sqlite          table word_timings (built with --index-only, or at the end of a run)

Run with the project's alignment venv (CUDA PyTorch + transformers):
  tools/.venv-align/Scripts/python tools/align_words.py                  # every NIVUK chapter not done yet
  tools/.venv-align/Scripts/python tools/align_words.py --books JHN --chapters 1
  tools/.venv-align/Scripts/python tools/align_words.py --data AVD       # the Arabic Van Dyck
  tools/.venv-align/Scripts/python tools/align_words.py --data AVD --redo-low   # again where an edge word scored low
  tools/.venv-align/Scripts/python tools/align_words.py --index-only     # rebuild the database table
"""

import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import unicodedata

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ROOT, "bible-reader"))
from bible_text import slim_text  # noqa: E402

# Speech model (and adapter) per language, by the version's ISO 639-3 code.
MODELS = {
    "eng": ("facebook/wav2vec2-large-960h-lv60-self", None),
    "arb": ("facebook/mms-1b-all", "ara"),
}
MODEL = MODELS["eng"][0]
SR = 16000
FRAME = 0.02          # seconds per model output frame (320 samples)
PAD = 0.15            # seconds of audio added either side of a verse
CONTEXT = 1.0         # seconds the model hears beyond that, on each side (NIVUK was aligned before this: 0)

ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()


def number_words(n):
    """British English: 2,172 -> two thousand one hundred and seventy-two."""
    if n < 20:
        return ONES[n]
    if n < 100:
        return TENS[n // 10] + ("" if n % 10 == 0 else " " + ONES[n % 10])
    if n < 1000:
        rest = n % 100
        return ONES[n // 100] + " hundred" + ("" if rest == 0 else " and " + number_words(rest))
    for size, name in ((10 ** 9, "billion"), (10 ** 6, "million"), (1000, "thousand")):
        if n >= size:
            rest = n % size
            tail = "" if rest == 0 else (" and " if rest < 100 else " ") + number_words(rest)
            return number_words(n // size) + " " + name + tail
    return str(n)


def speakable(token):
    """A display token -> the letters the speech model can hear ('' when there are none)."""
    t = unicodedata.normalize("NFKD", token)
    t = "".join(c for c in t if not unicodedata.combining(c))
    t = t.replace("’", "'").replace("‘", "'")
    t = re.sub(r"\d[\d,]*", lambda m: " " + number_words(int(m.group().replace(",", ""))) + " ", t)
    t = re.sub(r"[-‐-―/]", " ", t)           # fig-tree -> fig tree
    t = re.sub(r"[^A-Za-z' ]", "", t).upper()
    t = re.sub(r"(?<![A-Z])'|'(?![A-Z])", "", t)      # quote marks, not apostrophes
    return " ".join(t.split())


def speakable_ar(token):
    """Arabic: the letters only. Vowel marks, shadda and sukun go (the model hears unvowelled spelling),
    alef wasla is written as a plain alef, and punctuation (، . : « » ؟) goes. NFC, not NFKD: NFKD
    would split أ into ا and a hamza mark."""
    t = unicodedata.normalize("NFC", token).replace("ٱ", "ا")
    return "".join(c for c in t if "ء" <= c <= "ي" and c != "ـ")   # (no tatweel)


SPEAKABLE = {"eng": speakable, "arb": speakable_ar}


def ctc_align(logp, targets, blank, loose_ends=False):
    """Viterbi CTC alignment. logp: (T, C) log-probs; targets: token ids. Returns the frame at
    which each target is first and last emitted, as arrays (J,), or None if it can't fit.
    loose_ends: the first and last targets are word breaks the path may use or skip (-1 when skipped)."""
    T, J = logp.shape[0], len(targets)
    S = 2 * J + 1
    if J == 0 or T < J:
        return None
    ext = np.full(S, blank, dtype=np.int64)
    ext[1::2] = targets
    # skipping a blank is allowed between two different labels
    skip = np.zeros(S, dtype=bool)
    skip[3::2] = ext[3::2] != ext[1:-2:2]
    em = logp[:, ext]                                   # (T, S)
    neg = -1e30
    dp = np.full(S, neg)
    dp[0], dp[1] = em[0, 0], em[0, 1]
    if loose_ends and S > 3:                            # start after the leading word break
        dp[2], dp[3] = em[0, 2], em[0, 3]
    back = np.zeros((T, S), dtype=np.int8)              # 0 stay, 1 from s-1, 2 from s-2
    for t in range(1, T):
        stay = dp
        prev1 = np.concatenate(([neg], dp[:-1]))
        prev2 = np.concatenate(([neg, neg], dp[:-2]))
        prev2 = np.where(skip, prev2, neg)
        best = np.maximum(stay, np.maximum(prev1, prev2))
        back[t] = np.where(best == stay, 0, np.where(best == prev1, 1, 2))
        dp = best + em[t]
    ends = [S - 1, S - 2] + ([S - 3, S - 4] if loose_ends and S > 3 else [])   # (or end before the last one)
    s = max(ends, key=lambda k: dp[k])
    if dp[s] <= neg / 2:
        return None
    first = np.full(J, -1)
    last = np.full(J, -1)
    for t in range(T - 1, -1, -1):
        if s % 2 == 1:
            j = s // 2
            if last[j] < 0:
                last[j] = t
            first[j] = t
        s -= int(back[t, s])
    return first, last


def decode_audio(path):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32)


class Aligner:
    def __init__(self, lang="eng", device="cuda"):
        import torch
        from transformers import AutoProcessor, Wav2Vec2ForCTC
        self.torch = torch
        self.device = device if torch.cuda.is_available() else "cpu"
        name, adapter = MODELS[lang]
        self.name = f"{name} ({adapter} adapter)" if adapter else name
        self.speakable = SPEAKABLE[lang]
        if adapter:     # MMS: one model, a small adapter and its own letters per language
            self.processor = AutoProcessor.from_pretrained(name, target_lang=adapter)
            self.model = Wav2Vec2ForCTC.from_pretrained(name, target_lang=adapter, ignore_mismatched_sizes=True)
        else:
            self.processor = AutoProcessor.from_pretrained(name)
            self.model = Wav2Vec2ForCTC.from_pretrained(name)
        self.model = self.model.to(self.device).eval()
        if self.device == "cuda":
            self.model = self.model.half()
        vocab = self.processor.tokenizer.get_vocab()
        self.blank = vocab["<pad>"]
        self.sep = vocab["|"]
        self.char_ids = {c: i for c, i in vocab.items() if len(c) == 1 and (c.isalpha() or c == "'")}

    def logprobs(self, audio):
        x = self.processor(audio, sampling_rate=SR, return_tensors="pt").input_values.to(self.device)
        if self.device == "cuda":
            x = x.half()
        with self.torch.inference_mode():
            logits = self.model(x).logits[0].float()
        return self.torch.log_softmax(logits, dim=-1).cpu().numpy()

    def align_verse(self, audio, start, end, words, heard_from=None, after=CONTEXT):
        """-> list of (start_s, end_s, score) per word, or None. The model hears the audio from heard_from
        (default: CONTEXT seconds before the verse) to `after` seconds after it, but the words are placed only
        within the verse (PAD either side)."""
        a = max(0, int((start - PAD) * SR))
        b = min(len(audio), int((end + PAD) * SR))
        if b - a < SR * 0.2:
            return None
        ca = max(0, min(a, int(heard_from * SR))) if heard_from is not None else max(0, a - int(CONTEXT * SR))
        cb = min(len(audio), b + int(after * SR))
        logp = self.logprobs(audio[ca:cb])
        f0 = int(round((a - ca) / SR / FRAME))
        f1 = min(len(logp), f0 + int(round((b - a) / SR / FRAME)))
        logp = logp[f0:f1]
        offset = ca / SR + f0 * FRAME
        # target ids, remembering which word each letter belongs to. A word break at each end, which the path
        # may skip: MMS hears a pause as word breaks, and without one to absorb the pause before a verse, the
        # first word gets squeezed into the verse's first frames so the pause can count as the break after it.
        targets, owner = [self.sep], [-1]
        spoken = [self.speakable(w) for w in words]
        for wi, sp in enumerate(spoken):
            if not sp:
                continue
            if len(targets) > 1:
                targets.append(self.sep)
                owner.append(-1)
            for ch in sp.replace(" ", "|"):
                targets.append(self.sep if ch == "|" else self.char_ids.get(ch, self.sep))
                owner.append(wi)
        targets.append(self.sep)
        owner.append(-1)
        res = ctc_align(logp, np.array(targets, dtype=np.int64), self.blank, loose_ends=True)
        if res is None:
            return None
        first, last = res
        out = [None] * len(words)
        for wi in range(len(words)):
            idx = [k for k, o in enumerate(owner) if o == wi]
            if not idx:
                continue
            f, l = int(first[idx[0]]), int(last[idx[-1]])
            frames = [int(first[k]) for k in idx]
            score = float(np.exp(np.mean([logp[fr, targets[k]] for fr, k in zip(frames, idx)])))
            out[wi] = [offset + f * FRAME, offset + (l + 1) * FRAME, score]
        # words with nothing speakable (a lone dash) sit at the next word's start, zero length
        nxt = None
        for wi in range(len(words) - 1, -1, -1):
            if out[wi] is None:
                t0 = nxt if nxt is not None else (offset + len(logp) * FRAME)
                out[wi] = [t0, t0, 0.0]
            nxt = out[wi][0]
        # a word ends where the next begins at the latest
        for wi in range(len(words) - 1):
            out[wi][1] = min(out[wi][1], max(out[wi][0], out[wi + 1][0]))
        return out


def chapter_files(nivuk):
    version = json.load(open(os.path.join(nivuk, "version.json"), encoding="utf-8"))
    for i, book in enumerate(version["books"], 1):
        for ch in book.get("chapters") or []:
            if not ch.get("canonical", True):
                continue
            num = ch["usfm"].split(".", 1)[1]
            stem = os.path.join(nivuk, f"{i:02d}-{book['usfm']}", f"{book['usfm']}.{int(num):03d}")
            yield book["usfm"], int(num), ch["usfm"], stem


def verse_words(stem):
    """timing usfm -> (start, end, words) using the same text the app shows."""
    rec = json.load(open(stem + ".json", encoding="utf-8"))["recordings"][0]
    text = slim_text(json.load(open(stem + ".text.json", encoding="utf-8")))
    texts = {v["v"]: v["text"] for v in text["verses"]}
    out = []
    for t in rec.get("verseTimings") or []:
        joined = " ".join(texts.get(u, "") for u in t["usfm"].split("+")).strip()
        out.append((t["usfm"], t["startSeconds"], t["endSeconds"], joined.split()))
    return rec.get("id"), out


def speech_before(audio):
    """-> f(t): where the model should start listening for a verse that starts at t: just inside the last
    stretch of speech before it (the end of the previous verse, or the chapter's spoken title).

    Given a clip that starts in a pause, MMS (trained on Bible clips cut at the first word) puts the first
    word at the very start of the clip, before it's said, and never where it really is. A clip that starts
    in speech doesn't do that. (The English model was used without this.)"""
    n = len(audio) // 320                                       # 20 ms frames
    rms = np.sqrt(np.mean(audio[:n * 320].reshape(n, 320) ** 2, axis=1))
    loud = np.convolve(rms, np.ones(5) / 5, mode="same")        # over 100 ms, so a click isn't speech
    speech = loud > max(0.01, 0.15 * float(np.percentile(rms, 90)))

    def heard_from(t):
        f = int((t - PAD) / FRAME)
        idx = np.nonzero(speech[:max(0, f)])[0]
        if len(idx) and (f - idx[-1]) * FRAME < 8:
            return max(0.0, idx[-1] * FRAME - 0.4)
        return None                                             # no speech in the 8 s before: the default
    return heard_from


RETRY_BELOW = 0.5     # a verse's first or last word scoring under this is aligned again with more around it
MORE = (2.0, 4.0)     # seconds more audio either side, for those tries


def align_chapter(aligner, stem):
    rec_id, verses = verse_words(stem)
    audio_path = next((stem + ext for ext in (".opus", ".mp3") if os.path.exists(stem + ext)), None)
    audio = decode_audio(audio_path)
    mms = aligner.speakable is speakable_ar
    heard_from = speech_before(audio) if mms else (lambda t: None)
    result = {"recording": rec_id, "model": aligner.name, "verses": {}, "scores": {}}
    failed = []
    fit = lambda al: sum(x[2] for x in al) / len(al)
    for usfm, s, e, words in verses:
        if not words:
            continue
        hf = heard_from(s)
        al = aligner.align_verse(audio, s, e, words, hf)
        # MMS sometimes doesn't hear a verse's first word at all (or its last), depending on where the audio it's
        # given starts and ends; with a few seconds more either side it does. Keep whichever fits the text best.
        if mms and al and min(al[0][2], al[-1][2]) < RETRY_BELOW:
            for more in MORE:
                start = (hf if hf is not None else s - PAD - CONTEXT) - more
                alt = aligner.align_verse(audio, s, e, words, max(0.0, start), CONTEXT + more)
                if alt and fit(alt) > fit(al):
                    al = alt
                if min(al[0][2], al[-1][2]) >= RETRY_BELOW:
                    break
        if al is None:
            failed.append(usfm)
            continue
        result["verses"][usfm] = [[round(a * 1000), round(b * 1000)] for a, b, _ in al]
        result["scores"][usfm] = [round(sc, 3) for _, _, sc in al]
    return result, failed


SCHEMA = """
DROP TABLE IF EXISTS word_timings;
CREATE TABLE word_timings (
    verse_usfm    TEXT NOT NULL,      -- 'JHN.3.16' (as in verses.usfm)
    chapter_usfm  TEXT NOT NULL,
    seq           INTEGER NOT NULL,   -- 1, 2, 3... the verse text split on whitespace
    word          TEXT NOT NULL,
    start_seconds REAL NOT NULL,      -- when the word starts in the chapter audio (ms precision)
    end_seconds   REAL NOT NULL,
    score         REAL,               -- the model's confidence, 0-1 (0 = nothing to hear, e.g. a dash)
    PRIMARY KEY (verse_usfm, seq)
);
CREATE INDEX word_timings_by_chapter ON word_timings (chapter_usfm, start_seconds);
"""


def build_index(nivuk):
    con = sqlite3.connect(os.path.join(nivuk, "bible_audio.sqlite"))
    rows = 0
    try:
        con.executescript(SCHEMA)
        for _, _, chapter, stem in chapter_files(nivuk):
            if not os.path.exists(stem + ".words.json"):
                continue
            data = json.load(open(stem + ".words.json", encoding="utf-8"))
            _, verses = verse_words(stem)
            for usfm, _, _, words in verses:
                times, scores = data["verses"].get(usfm), data["scores"].get(usfm)
                if not times or len(times) != len(words):
                    continue
                con.executemany("INSERT INTO word_timings VALUES (?, ?, ?, ?, ?, ?, ?)", [
                    (usfm, chapter, i + 1, w, t[0] / 1000, t[1] / 1000, sc)
                    for i, (w, t, sc) in enumerate(zip(words, times, scores))])
                rows += len(words)
        con.commit()
    finally:
        con.close()
    return rows


def main():
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data", default=os.path.join(ROOT, "NIVUK"), help="the downloaded version's folder (default: NIVUK)")
    p.add_argument("--books", help="comma-separated USFM book codes (default: all)")
    p.add_argument("--chapters", help="chapter numbers, e.g. 1 or 1-3,5 (default: all)")
    p.add_argument("--force", action="store_true", help="align chapters again even if done")
    p.add_argument("--redo-low", action="store_true",
                   help="align again the chapters where a verse's first or last word scored under RETRY_BELOW")
    p.add_argument("--index-only", action="store_true", help="only rebuild the word_timings table")
    args = p.parse_args()

    if not args.index_only:
        books = {b.strip().upper() for b in args.books.split(",")} if args.books else None
        nums = None
        if args.chapters:
            nums = set()
            for part in args.chapters.split(","):
                a, _, b = part.partition("-")
                nums.update(range(int(a), int(b or a) + 1))
        version = json.load(open(os.path.join(args.data, "version.json"), encoding="utf-8"))
        lang = (version.get("language") or {}).get("iso_639_3")
        if lang not in MODELS:
            sys.exit(f"No speech model set up for language {lang!r} (see MODELS)")
        have_audio = lambda st: os.path.exists(st + ".json") and any(os.path.exists(st + e) for e in (".opus", ".mp3"))

        def wanted(st):
            if args.force or not os.path.exists(st + ".words.json"):
                return True
            if args.redo_low:
                scores = json.load(open(st + ".words.json", encoding="utf-8")).get("scores") or {}
                return any(sc and min(sc[0], sc[-1]) < RETRY_BELOW for sc in scores.values())
            return False
        jobs = [(c, st) for bk, n, c, st in chapter_files(args.data)
                if (not books or bk in books) and (not nums or n in nums) and have_audio(st) and wanted(st)]
        aligner = Aligner(lang)
        print(f"Aligning {len(jobs)} chapters with {aligner.name}", flush=True)
        print(f"Model ready on {aligner.device}", flush=True)
        started, problems = time.time(), []
        for n, (chapter, stem) in enumerate(jobs, 1):
            t0 = time.time()
            result, failed = align_chapter(aligner, stem)
            tmp = stem + ".words.json.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(result, f, separators=(",", ":"))
            os.replace(tmp, stem + ".words.json")
            words = sum(len(v) for v in result["verses"].values())
            low = sum(1 for v in result["scores"].values() for s in v if 0 < s < 0.2)
            problems += [(chapter, u) for u in failed]
            print(f"[{n:4d}/{len(jobs)}] {chapter:<8} {words:5d} words  {len(failed)} verses failed  "
                  f"{low} low-confidence  {time.time() - t0:5.1f}s", flush=True)
        print(f"\nAligned {len(jobs)} chapters in {(time.time() - started) / 60:.1f} min. Failed verses: {len(problems)}", flush=True)
        for chapter, usfm in problems[:50]:
            print("  failed:", usfm)

    rows = build_index(args.data)
    print(f"word_timings: {rows} words in {os.path.join(args.data, 'bible_audio.sqlite')}", flush=True)


if __name__ == "__main__":
    main()
