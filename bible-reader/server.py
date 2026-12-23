#!/usr/bin/env python3
"""
Comfy Bible: a Bible reader and listener (server).

Serves the web app in ./static and wraps bible.com (YouVersion) for chapter text,
audio links and verse timings. Every bible.com response is cached on disk, so the
API is called once per chapter, not once per visitor. If bible.com can't be
reached, it falls back to the disk cache and then to the local NIVUK download
(chapter text, Opus audio and verse timings) in BIBLE_DATA_DIR. When each word is spoken
(tools/align_words.py) comes from BIBLE_DATA_DIR for NIVUK and BIBLE_AVD_DIR for the Arabic AVD.

Environment (all optional):
  PORT / HOST              where to listen (8090 / 0.0.0.0)
  BIBLE_DATA_DIR           the downloaded NIVUK folder (default ./data/NIVUK)
  BIBLE_AVD_DIR            the AVD word timings, with its version.json (default ./data/AVD)
  BIBLE_CACHE_DIR          where API responses are cached (default ./cache)
  BIBLE_REPAIRED_DIR       repaired recordings, <recording>/<CHAPTER>.mp3, played instead of bible.com's
                           (default ./data/repaired; made by ../tools/repair_audio.py)
  BIBLE_DEFAULT_VERSION    bible.com versionId (113 = NIVUK)
  BIBLE_DEFAULT_RECORDING  recording id for that version (72 = standard audio)
  BIBLE_LANG               language for the version list (eng)
  BIBLE_OFFLINE=1          never call bible.com (to test the fallbacks)
"""

import json
import mimetypes
import os
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from functools import lru_cache
from html import escape
from pathlib import Path
from urllib.parse import urlencode, urlsplit

import requests
from flask import Flask, abort, jsonify, make_response, request, send_from_directory
from requests.adapters import HTTPAdapter
from urllib3.util.retry import Retry

from bible_text import slim_text

ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
DATA_DIR = Path(os.environ.get("BIBLE_DATA_DIR", ROOT / "data" / "NIVUK"))
CACHE_DIR = Path(os.environ.get("BIBLE_CACHE_DIR", ROOT / "cache"))
REPAIRED_DIR = Path(os.environ.get("BIBLE_REPAIRED_DIR", ROOT / "data" / "repaired"))
DEFAULT_VERSION = int(os.environ.get("BIBLE_DEFAULT_VERSION", 113))
# Versions with word timings, by bible.com versionId: the folder holding <stem>.words.json and version.json.
WORD_DIRS = {DEFAULT_VERSION: DATA_DIR, 13: Path(os.environ.get("BIBLE_AVD_DIR", ROOT / "data" / "AVD"))}
DEFAULT_RECORDING = int(os.environ.get("BIBLE_DEFAULT_RECORDING", 72))
LANG = os.environ.get("BIBLE_LANG", "eng")
OFFLINE = os.environ.get("BIBLE_OFFLINE") == "1"

AUDIO_API = "https://www.bible.com/api/bible/audio?usfm={usfm}&versionId={vid}"
TEXT_API = "https://nodejs.bible.com/api/bible/chapter/3.1?id={vid}&reference={usfm}"
VERSION_API = "https://www.bible.com/api/bible/version/{vid}"
# (www.bible.com/api/bible/versions gave the same list until 23 December 2026; it answers 404 now)
VERSIONS_API = "https://nodejs.bible.com/api/bible/versions/3.1?language_tag={lang}&type=all"
CONFIG_API = "https://www.bible.com/api/bible/configuration"  # every language, with its default version
LANG_TAG = re.compile(r"^[A-Za-z0-9_-]{2,16}$")

DAY = 86400
USFM_CHAPTER = re.compile(r"^[1-4A-Z][A-Z0-9]{2}\.\d{1,3}$")

CONNECT_TIMEOUT, READ_TIMEOUT = 3.05, 6
# Pooled connections idle for longer than this are dropped, not reused. A home router can forget an
# idle connection without telling either end, and reusing one of those fails (it's what made the
# first visit of the morning fall back to the saved audio).
IDLE_RESET = 45
# After a network failure, don't call that host again for this long; visitors get the saved copy
# straight away instead of waiting for the same timeout again.
PAUSE_AFTER_FAILURE = 60
# The longest a visitor waits for bible.com before getting the saved copy. The request carries on in
# the background and fills the cache for next time.
LIVE_WAIT = 8

mimetypes.add_type("audio/ogg", ".opus")
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("font/woff2", ".woff2")

app = Flask(__name__, static_folder=None)
pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix="bible.com")


def log(message):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), message, flush=True)


# ------------------------------------------------------------------- caching

def _cache_file(kind, key):
    return CACHE_DIR / kind / (re.sub(r"[^A-Za-z0-9._-]", "_", key) + ".json")


def disk_get(kind, key, max_age=None):
    path = _cache_file(kind, key)
    try:
        if max_age is not None and time.time() - path.stat().st_mtime > max_age:
            return None
        return json.loads(path.read_text("utf-8"))
    except (OSError, ValueError):
        return None


def disk_put(kind, key, value):
    path = _cache_file(kind, key)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{threading.get_ident()}.tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, separators=(",", ":")), "utf-8")
    os.replace(tmp, path)


def make_session():
    s = requests.Session()
    s.headers.update({"User-Agent": "ComfyBible/1.0", "Accept": "application/json"})
    # One quick retry for a dropped connection or a 5xx; never sleep for a server's Retry-After.
    retry = Retry(total=2, connect=2, read=1, status=1, other=0, backoff_factor=0.4,
                  status_forcelist=(500, 502, 503, 504), allowed_methods=frozenset({"GET"}),
                  raise_on_status=False, respect_retry_after_header=False)
    s.mount("https://", HTTPAdapter(max_retries=retry, pool_maxsize=8))
    return s


_net_lock = threading.Lock()
_net = {"session": None, "used": 0.0, "paused": {}, "last_error": None, "last_ok": None}


def http():
    """The shared session, replaced by a fresh one (new connections) after IDLE_RESET seconds idle."""
    with _net_lock:
        now = time.monotonic()
        if _net["session"] is None or now - _net["used"] > IDLE_RESET:
            old, _net["session"] = _net["session"], make_session()
            if old is not None:
                old.close()
        _net["used"] = now
        return _net["session"]


def fetch_json(url):
    if OFFLINE:
        raise ConnectionError("offline mode")
    host = urlsplit(url).hostname
    if _net["paused"].get(host, 0) > time.monotonic():
        raise ConnectionError(f"{host} failed less than {PAUSE_AFTER_FAILURE}s ago")
    started = time.monotonic()
    try:
        resp = http().get(url, timeout=(CONNECT_TIMEOUT, READ_TIMEOUT))
        resp.raise_for_status()
        data = resp.json()
    except requests.RequestException as e:
        if isinstance(e, (requests.ConnectionError, requests.Timeout)):
            _net["paused"][host] = time.monotonic() + PAUSE_AFTER_FAILURE
        error = f"{type(e).__name__}: {e}"[:400]
        _net["last_error"] = {"at": time.strftime("%Y-%m-%d %H:%M:%S"), "url": url, "error": error}
        log(f"bible.com failed after {time.monotonic() - started:.1f}s: {url} -> {error}")
        raise
    _net["paused"].pop(host, None)
    _net["last_ok"] = time.strftime("%Y-%m-%d %H:%M:%S")
    return data


def cached(kind, key, url, fresh_for, transform):
    """Fresh disk copy -> bible.com -> stale disk copy. Returns (value, source)."""
    value = disk_get(kind, key, max_age=fresh_for)
    if value is not None:
        return value, "cache"
    try:
        value = transform(fetch_json(url))
        disk_put(kind, key, value)
        return value, "live"
    except Exception:
        stale = disk_get(kind, key)
        if stale is not None:
            return stale, "stale"
        raise


# ------------------------------------------------------------ bible.com data

def slim_version(j):
    lang = j.get("language") or {}
    return {
        "id": j.get("id"),
        "abbreviation": j.get("local_abbreviation") or j.get("abbreviation"),
        "title": j.get("local_title") or j.get("title"),
        "language": lang.get("iso_639_3"),
        "lang": lang.get("language_tag") or lang.get("iso_639_3"),   # bible.com's tag, e.g. 'eng', 'arb'
        "code": lang.get("iso_639_1"),                               # for the HTML lang attribute, e.g. 'ar'
        "dir": "rtl" if lang.get("text_direction") == "rtl" else "ltr",
        "copyright": (j.get("copyright_short") or {}).get("text"),
        "audio": bool(j.get("audio")),
        "books": [{
            "usfm": b["usfm"],
            "name": b.get("human"),
            "long": b.get("human_long"),
            "testament": b.get("canon"),
            "audio": bool(b.get("audio")),
            "chapters": [c["usfm"].split(".", 1)[1] for c in b.get("chapters") or [] if c.get("canonical", True)],
        } for b in j.get("books") or []],
    }


def slim_versions(j):
    """Every version in a language: the ones with audio first, then text-only ones."""
    data = (j.get("response") or {}).get("data") or j
    items = [{
        "id": v["id"],
        "abbreviation": v.get("local_abbreviation") or v.get("abbreviation"),
        "title": v.get("local_title") or v.get("title"),
        "audioCount": v.get("audio_count") or 0,
    } for v in data.get("versions") or []]
    return sorted(items, key=lambda v: v["audioCount"] == 0)


def slim_languages(j):
    data = (j.get("response") or {}).get("data") or {}
    out = [{
        "tag": l.get("language_tag"),
        "name": l.get("name"),
        "local": l.get("local_name"),
        "dir": "rtl" if l.get("text_direction") == "rtl" else "ltr",
        "version": l.get("id"),                    # the language's default version
        "count": l.get("total_versions") or 0,
        "audio": bool(l.get("has_audio")),
    } for l in data.get("default_versions") or [] if l.get("has_text") and l.get("language_tag")]
    return sorted(out, key=lambda l: (l["name"] or "").lower())


def slim_audio(j):
    return {"recordings": [{
        "id": r.get("id"),
        "title": (r.get("title") or "").replace("  ", " ").strip(),
        "isDefault": bool(r.get("isDefault")),
        "publisher": r.get("publisherName"),
        "mp3Url": r.get("mp3Url"),
        "timings": [[t["usfm"], t["startSeconds"], t["endSeconds"]] for t in r.get("verseTimings") or []],
    } for r in j.get("recordings") or []]}


# ---------------------------------------------------------------- local data

_local_lock = threading.Lock()
_local_version = None


def local_version():
    global _local_version
    with _local_lock:
        if _local_version is None:
            try:
                _local_version = slim_version(json.loads((DATA_DIR / "version.json").read_text("utf-8")))
            except (OSError, ValueError):
                _local_version = {}
    return _local_version or None


def local_stem(usfm):
    """'JHN.3' -> '43-JHN/JHN.003', the downloaded files' path without extension."""
    version = local_version()
    if not version:
        return None
    book, chapter = usfm.split(".")
    for index, b in enumerate(version["books"], 1):
        if b["usfm"] == book:
            return f"{index:02d}-{book}/{book}.{int(chapter):03d}"
    return None


@lru_cache(maxsize=64)
def local_text(usfm):
    """The chapter's text from the downloaded NIVUK backup (43-JHN/JHN.003.text.json), if present."""
    stem = local_stem(usfm)
    if not stem:
        return None
    try:
        text = slim_text(json.loads((DATA_DIR / f"{stem}.text.json").read_text("utf-8")))
    except (OSError, ValueError, AttributeError):
        return None
    return text if text["verses"] else None


@lru_cache(maxsize=8)
def folder_books(folder):
    """A downloaded version's books in its order ({'GEN': 1, ...}), from its version.json: the file names' numbers."""
    try:
        version = json.loads((Path(folder) / "version.json").read_text("utf-8"))
    except (OSError, ValueError):
        return {}
    return {b["usfm"]: i for i, b in enumerate(version.get("books") or [], 1)}


@lru_cache(maxsize=128)
def local_words(vid, usfm):
    """When each word is spoken in a version's recording ({"recording", "verses": {usfm: [[start_ms, end_ms], ...]}}),
    made by tools/align_words.py and saved as e.g. 43-JHN/JHN.003.words.json. NIVUK and AVD have them."""
    folder = WORD_DIRS.get(vid)
    book, chapter = usfm.split(".")
    index = folder_books(str(folder)).get(book) if folder else None
    if not index:
        return None
    try:
        data = json.loads((folder / f"{index:02d}-{book}" / f"{book}.{int(chapter):03d}.words.json").read_text("utf-8"))
    except (OSError, ValueError):
        return None
    return {"recording": data.get("recording"), "verses": data.get("verses") or {}}


def repaired_url(recording_id, usfm):
    """Where our repaired copy of a chapter's recording is served, if there is one (?v= changes with the file)."""
    path = REPAIRED_DIR / str(recording_id) / f"{usfm}.mp3"
    try:
        return f"/media/repaired/{recording_id}/{usfm}.mp3?v={int(path.stat().st_mtime)}"
    except OSError:
        return None


def local_chapter(usfm):
    """Audio + timings for a chapter from the downloaded NIVUK library, if present."""
    stem = local_stem(usfm)
    if not stem:
        return None
    try:
        rec = json.loads((DATA_DIR / f"{stem}.json").read_text("utf-8"))["recordings"][0]
    except (OSError, ValueError, KeyError, IndexError):
        return None
    audio = next((f"{stem}.{ext}" for ext in ("opus", "mp3") if (DATA_DIR / f"{stem}.{ext}").exists()), None)
    if not audio:
        return None
    return {
        "recordingId": rec.get("id"),
        "title": (rec.get("title") or "").replace("  ", " ").strip(),
        "url": f"/media/NIVUK/{audio}",
        "timings": [[t["usfm"], t["startSeconds"], t["endSeconds"]] for t in rec.get("verseTimings") or []],
        "source": "local",
    }


# ------------------------------------------------------------------- helpers

_version_mem = {}


def get_version(vid):
    hit = _version_mem.get(vid)
    if hit and time.time() - hit[0] < 3600:
        return hit[1]
    try:
        version, _ = cached("version", str(vid), VERSION_API.format(vid=vid), 7 * DAY, slim_version)
    except Exception:
        version = local_version() if vid == DEFAULT_VERSION else None
        if not version:
            raise
    _version_mem[vid] = (time.time(), version)
    return version


def neighbours(version, usfm):
    flat = [f"{b['usfm']}.{c}" for b in version["books"] for c in b["chapters"]]
    try:
        i = flat.index(usfm)
    except ValueError:
        return None
    return (flat[i - 1] if i > 0 else None), (flat[i + 1] if i + 1 < len(flat) else None)


def pick_recording(recordings, wanted):
    if not recordings:
        return None
    if wanted is not None:
        match = next((r for r in recordings if r["id"] == wanted), None)
        if match:
            return match
    return next((r for r in recordings if r["isDefault"]), recordings[0])


def json_response(payload, max_age=300, status=200):
    resp = make_response(jsonify(payload), status)
    resp.headers["Cache-Control"] = f"public, max-age={max_age}" if max_age else "no-store"
    return resp


def settle(job, deadline, what):
    """A background fetch's (value, source), or (None, "none") if it failed or is still going at the deadline."""
    try:
        return job.result(timeout=max(0.0, deadline - time.monotonic()))
    except FutureTimeout:
        log(f"{what}: bible.com is slow; answered with the saved copy and left the request running")
    except Exception:  # already logged by fetch_json
        pass
    return None, "none"


# --------------------------------------------------------------------- API

@app.get("/api/health")
def health():
    now = time.monotonic()
    paused = sorted(host for host, until in _net["paused"].items() if until > now)
    return json_response({
        "ok": True,
        "offline": OFFLINE,
        "localAudio": bool(local_chapter("JHN.1")),
        "localText": bool(local_text("JHN.1")),
        "wordTimings": [vid for vid in WORD_DIRS if local_words(vid, "JHN.1")],
        "bibleCom": {"paused": paused, "lastOk": _net["last_ok"], "lastError": _net["last_error"]},
    }, max_age=0)


@app.get("/api/config")
def config():
    return json_response({"defaultVersion": DEFAULT_VERSION, "defaultRecording": DEFAULT_RECORDING}, max_age=600)


@app.get("/api/languages")
def languages():
    try:
        items, _ = cached("languages", "all", CONFIG_API, 7 * DAY, slim_languages)
    except Exception:
        items = [{"tag": LANG, "name": "English", "local": "English", "dir": "ltr", "version": DEFAULT_VERSION, "count": 1, "audio": True}]
    return json_response({"languages": items}, max_age=DAY)


@app.get("/api/versions")
def versions():
    lang = request.args.get("lang") or LANG
    if not LANG_TAG.match(lang):
        abort(400, "Unknown language.")
    try:
        items, source = cached("versions2", lang, VERSIONS_API.format(lang=lang), DAY, slim_versions)
    except Exception:
        local = local_version() if lang == LANG else None
        items = [{"id": DEFAULT_VERSION, "abbreviation": local["abbreviation"], "title": local["title"], "audioCount": 1}] if local else []
        source = "saved"
    # an empty or saved-copy answer shouldn't stick in the browser: bible.com may be back a minute later
    return json_response({"versions": items}, max_age=3600 if items and source in ("live", "cache") else 0)


@app.get("/api/version/<int:vid>")
def version(vid):
    try:
        return json_response(get_version(vid), max_age=3600)
    except Exception:
        abort(503, "Version metadata is unavailable right now.")


@app.get("/api/chapter/<int:vid>/<usfm>")
def chapter(vid, usfm):
    usfm = usfm.upper()
    if not USFM_CHAPTER.match(usfm):
        abort(400, "Use a chapter reference like JHN.3")
    try:
        ver = get_version(vid)
    except Exception:
        abort(503, "Version metadata is unavailable right now.")
    nav = neighbours(ver, usfm)
    if nav is None:
        abort(404, "That chapter isn't in this version.")
    book = next(b for b in ver["books"] if b["usfm"] == usfm.split(".")[0])

    # Text and audio come from two bible.com hosts; ask both at once, and wait at most LIVE_WAIT.
    key = f"{vid}-{usfm}"
    # "text2": chapters parsed before tables and verses in titles were handled are fetched again.
    text_job = pool.submit(cached, "text2", key, TEXT_API.format(vid=vid, usfm=usfm), 30 * DAY, slim_text)
    audio_job = pool.submit(cached, "audio", key, AUDIO_API.format(vid=vid, usfm=usfm), 7 * DAY, slim_audio)
    deadline = time.monotonic() + LIVE_WAIT
    text, text_source = settle(text_job, deadline, f"{key} text")
    data, audio_source = settle(audio_job, deadline, f"{key} audio")

    if text is None and vid == DEFAULT_VERSION:
        text = local_text(usfm)
        if text:
            text_source = "local"

    audio, recordings = None, []
    wanted = request.args.get("recording", type=int)
    if wanted is None and vid == DEFAULT_VERSION:
        wanted = DEFAULT_RECORDING
    if data:
        recordings = [{"id": r["id"], "title": r["title"], "isDefault": r["isDefault"]} for r in data["recordings"]]
        rec = pick_recording(data["recordings"], wanted)
        if rec and rec.get("mp3Url"):
            audio = {"recordingId": rec["id"], "title": rec["title"], "url": rec["mp3Url"],
                     "timings": rec["timings"], "source": audio_source}

    if vid == DEFAULT_VERSION:
        local = local_chapter(usfm)
        if local and (audio is None or audio["recordingId"] == local["recordingId"]):
            if audio is None:
                audio, audio_source = local, "local"
                recordings = recordings or [{"id": local["recordingId"], "title": local["title"], "isDefault": True}]
            else:
                audio["fallbackUrl"] = local["url"]
    # When each word is spoken (tools/align_words.py), for NIVUK and AVD. Only for the recording it was made from
    # (it fits the live MP3 too); the app checks each verse's word count against the text it shows.
    words = local_words(vid, usfm)
    if audio and words and words.get("recording") == audio["recordingId"]:
        audio["words"] = words["verses"]
    # A few chapters of bible.com's recording are damaged (a loud rumble, digital crackle at the end); our repaired
    # copy plays instead, with the same timing. bible.com's file, or the saved one, stays as the fallback.
    fixed = audio and repaired_url(audio["recordingId"], usfm)
    if fixed:
        audio.setdefault("fallbackUrl", audio["url"])
        audio["url"] = fixed

    if text is None and audio is None:
        abort(503, "This chapter can't be loaded right now.")
    degraded = not {text_source, audio_source} <= {"live", "cache"}
    if degraded:
        log(f"{key}: text from {text_source}, audio from {audio_source}")

    # "Psalms" is the book, but one chapter of it is "Psalm 23".
    name = "Psalm" if book["usfm"] == "PSA" and (book["name"] or "").lower() == "psalms" else book["name"]
    return json_response({
        "version": {"id": ver["id"], "abbreviation": ver["abbreviation"], "title": ver["title"],
                    "lang": ver.get("lang"), "code": ver.get("code"), "dir": ver.get("dir") or "ltr"},
        "usfm": usfm,
        "book": {"usfm": book["usfm"], "name": book["name"], "testament": book["testament"]},
        "chapter": usfm.split(".")[1],
        "reference": f"{name} {usfm.split('.')[1]}",
        "prev": nav[0],
        "next": nav[1],
        "blocks": (text or {}).get("blocks") or [],
        "verses": (text or {}).get("verses") or [],
        "copyright": (text or {}).get("copyright") or ver.get("copyright"),
        "audio": audio,
        "recordings": recordings,
        "sources": {"text": text_source, "audio": audio_source},
    }, max_age=0 if degraded else 300)  # a saved-copy answer shouldn't stick in the browser


_media_cache = {"key": None, "value": None}


@app.get("/api/media")
def media_manifest():
    """Backgrounds and music. Music comes from every static/music/*.json list, sorted by order.json
    (ids listed there first, in that order), and says whether quieter copies exist for iPhones."""
    music_dir = STATIC / "music"
    lists = sorted(p for p in music_dir.glob("*.json") if p.name != "order.json")
    files = [STATIC / "bg" / "manifest.json", music_dir / "order.json", *lists]
    key = tuple((str(f), f.stat().st_mtime) if f.exists() else (str(f), 0) for f in files)
    if _media_cache["key"] != key:
        def load(path, kind=list):
            try:
                data = json.loads(path.read_text("utf-8"))
                return data if isinstance(data, kind) else kind()
            except (OSError, ValueError):
                return kind()
        backgrounds = load(files[0])
        order = {tid: i for i, tid in enumerate(load(files[1]))}
        music, seen = [], set()
        for path in lists:
            for t in load(path):
                if isinstance(t, dict) and t.get("id") and t["id"] not in seen:
                    seen.add(t["id"])
                    music.append(dict(t, group=t.get("group") or "music",
                                      levels=(music_dir / "levels" / f"{t['id']}-25.m4a").exists()))
        music.sort(key=lambda t: order.get(t["id"], len(order)))  # stable: the rest keep their order
        _media_cache.update(key=key, value={"backgrounds": backgrounds, "music": music})
    return json_response(_media_cache["value"], max_age=600)


@app.errorhandler(400)
@app.errorhandler(404)
@app.errorhandler(503)
def api_error(err):
    if request.path.startswith("/api/"):
        return json_response({"error": err.description}, max_age=0, status=err.code)
    return err


# ------------------------------------------------------------------ files

SITE = "https://bible.samehf.com/"
SHARE_PARAM = re.compile(r"^[A-Za-z0-9._-]{1,16}$")
SHARE_CHAPTER = re.compile(r"^([1-4A-Z][A-Z0-9]{2})\.(\d{1,3})(?:\.(\d{1,3}))?$")
LANG_VERSIONS = {"eng": DEFAULT_VERSION, "arb": 13}  # the version the app opens a language on (app.js PREFERRED_VERSION)
OG_TITLE = '<meta property="og:title" content="Comfy Bible: Easy Bible with Music &amp; Nature Sounds">'
OG_TEXT = '<meta property="og:description" content="Read and listen to the Bible verse by verse, with music, nature sounds and speed reading.">'


def share_preview(params):
    """A shared passage's reference and words for the link preview ("John 3:16 (NIVUK)", the verse), from the
    disk cache or the NIVUK download only: a link preview never waits for bible.com. None when they aren't saved."""
    m = SHARE_CHAPTER.match((params.get("chapter") or "").upper())
    try:
        vid = int(params.get("version") or LANG_VERSIONS.get(params.get("lang") or "eng") or 0)
    except ValueError:
        return None
    if not m or not vid:
        return None
    usfm = f"{m[1]}.{int(m[2])}"
    ver = disk_get("version", str(vid)) or (local_version() if vid == DEFAULT_VERSION else None)
    text = disk_get("text2", f"{vid}-{usfm}") or (local_text(usfm) if vid == DEFAULT_VERSION else None)
    book = next((b for b in (ver or {}).get("books") or [] if b["usfm"] == m[1]), None)
    if not book or not text or not text.get("verses"):
        return None
    name = "Psalm" if m[1] == "PSA" and (book["name"] or "").lower() == "psalms" else book["name"]
    ref, verse = f"{name} {int(m[2])}", params.get("verse") or m[3]
    words = " ".join(v["text"] for v in text["verses"][:2])
    if verse and verse.isdigit():
        ref += f":{int(verse)}"
        words = next((v["text"] for v in text["verses"] if v["v"] == f"{usfm}.{int(verse)}"), words)
    if len(words) > 300:
        words = words[:297].rsplit(" ", 1)[0] + "…"
    return f"{ref} ({ver.get('abbreviation') or ''})".replace(" ()", ""), words


@app.get("/")
def index():
    """The app. A shared link (/?lang=arb&version=13&recording=36&chapter=JHN.3&verse=16) is named as the page's
    own address in the canonical link and og:url, which browsers' Share and link previews use instead of the
    address bar, and the preview shows the passage's reference and words when they're saved."""
    page = (STATIC / "index.html").read_text("utf-8")
    params = {k: request.args[k] for k in ("lang", "version", "recording", "chapter", "verse")
              if SHARE_PARAM.match(request.args.get(k, ""))}
    if params:
        url = escape(f"{SITE}?{urlencode(params)}")
        page = (page.replace(f'<link rel="canonical" href="{SITE}">', f'<link rel="canonical" href="{url}">')
                    .replace(f'<meta property="og:url" content="{SITE}">', f'<meta property="og:url" content="{url}">'))
        preview = share_preview(params)
        if preview:
            page = (page.replace(OG_TITLE, f'<meta property="og:title" content="{escape(preview[0])}">')
                        .replace(OG_TEXT, f'<meta property="og:description" content="{escape(preview[1])}">'))
    resp = make_response(page)
    resp.headers["Content-Type"] = "text/html; charset=utf-8"
    resp.headers["Cache-Control"] = "no-cache"
    return resp


@app.get("/static/<path:name>")
def static_files(name):
    resp = send_from_directory(STATIC, name, conditional=True)
    if request.args.get("v"):
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif name.startswith(("bg/", "music/", "fonts/", "icons/")):
        resp.headers["Cache-Control"] = "public, max-age=2592000"
    else:
        resp.headers["Cache-Control"] = "public, max-age=3600"
    return resp


@app.get("/manifest.webmanifest")
def webmanifest():
    return send_from_directory(STATIC, "manifest.webmanifest", mimetype="application/manifest+json")


@app.get("/favicon.ico")
def favicon():
    # The browser-tab icon, for browsers and tools that only look here (made by tools/make_icons.mjs).
    return send_from_directory(STATIC / "icons", "favicon.ico", mimetype="image/x-icon", max_age=7 * DAY)


@app.get("/media/NIVUK/<path:name>")
def local_media(name):
    if not name.endswith((".opus", ".mp3")):
        abort(404)
    resp = send_from_directory(DATA_DIR, name, conditional=True)
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp


@app.get("/media/repaired/<int:rid>/<name>")
def repaired_media(rid, name):
    if not USFM_CHAPTER.match(name.removesuffix(".mp3")) or not name.endswith(".mp3"):
        abort(404)
    resp = send_from_directory(REPAIRED_DIR / str(rid), name, conditional=True)
    resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    return resp


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8090))
    host = os.environ.get("HOST", "0.0.0.0")
    try:
        from waitress import serve
        print(f"Comfy Bible on http://{host}:{port} (waitress)", flush=True)
        serve(app, host=host, port=port, threads=8, ident="comfy-bible")
    except ImportError:
        print(f"Comfy Bible on http://{host}:{port} (flask dev server)", flush=True)
        app.run(host=host, port=port, threaded=True)
