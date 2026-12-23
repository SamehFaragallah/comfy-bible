# Comfy Bible: Bible reader and listener

(First called Selah; the saved-settings key in the browser still says `selah.v1`.)

Live at **https://bible.samehf.com**.

- Read any chapter, or listen with the current verse shown on screen. Scenes, in the order the Scene panel
  shows them (Video is the default):
  - **Video** or **Photo** scene: the verse revealed word by word over a cinematic background. Videos or
    photos can cycle on a timer, every 0.5 seconds to 1 minute (Scene › Cycle through videos/photos).
    Scene › Hide the highlighter (off by default) leaves out the yellow highlighter: the word being read
    just turns white and rises.
  - **Follow** scene (called Page at first): a close-up of a Bible page with a highlighter
    following the narration: the camera slides across each line and down the page, and the lines above
    and below the one being read are out of focus. The zoom is built into the layout and the camera only
    translates, so the words being read are never soft, even mid-move, and phrases end at line ends so
    the whole phrase is always in view. Drag the page to look around: only the page moves, the blur stays
    fixed. Letting go while the narration plays goes back to following the words; while paused, the page
    stays put until play, a verse change or a seek.
  - **Word** scene: one word at a time in the middle of the screen, as it's spoken. With Scene › Read without
    audio it becomes a speed reader at 100–1,000 words per minute; long words, commas, sentence ends and verse
    ends get a little longer, evened out over the chapter so the average is the pace chosen, and the progress
    bar shows words read and reading time at that pace. Pausing leaves the recording on the word showing, so
    the narration carries on from there. The focus point colours the letter the eye should rest on (the 2nd
    letter of a 2–5 letter word, the 3rd of 6–9, the 4th of 10–13, the 5th after that; counted from the right
    in Arabic) and keeps it on fixed notches, so the eyes never move. Backgrounds: black, white (with light
    controls) or any of the videos and photos.
- **Word-perfect highlighting** for NIVUK (English) and AVD (Arabic): every word's start and end time in the
  recording, found by forced alignment (`../tools/align_words.py`, a wav2vec2 speech model on the PC's GPU:
  wav2vec2-large-960h for English, Meta's MMS with its Arabic adapter for Arabic) and served with each chapter
  as `audio.words` (`data/NIVUK`, `data/AVD`: `*.words.json`). `../tools/check_words_with_cohere.py` checks
  them with a second speech model. Other versions fall back to estimating word times within each verse.
  Words light up a little before they're spoken: 0.2 s by default, adjustable from 0 to 1 s in
  Settings › Highlight words early.
- **Share** (top bar, beside Text panel on desktops; on phones it takes the reading button's place, and the
  chapter text opens from Settings › Read the whole chapter, with the button back while it's open):
  - **Image**: the verse on screen drawn fresh on a canvas, without the word highlight, over what the scene
    shows (the photo, the video's frame at that moment, paper, black or white) or any other background; Story
    (9:16), Square or Wide; more verses, with their numbers; the app's name small at the bottom (can be
    hidden). Share (the phone's share sheet), Save, or Copy. JPEG, about 200–400 KB.
  - **Link**: opens the same verse, version and narrator, `/?lang=arb&version=13&recording=36&chapter=JHN.3&verse=16`
    (the share sheet, or copied). Also Copy link, and Copy the verse (its words, reference and link).
  - The address follows along as you read (the verse once past the first), and so does the page's canonical
    link, because Chrome on Android and Safari share that instead of the address. Link previews (WhatsApp,
    iMessage...) show the passage's reference and words when the server has that chapter saved. A first visit
    to the bare address keeps it bare (what search engines see). Old links (`#/13/JHN.3.16`) still work.
- **Repaired recordings**: four NIVUK chapters of bible.com's recording (72) are damaged: Isaiah 1, Ruth 1, Job 10
  and Ezekiel 19. They have bursts of loud low rumble with hiss in the pauses, which made the voice sound loud and
  distorted on phone speakers, and digital crackle over the last words. bible.com has no better copy, and our saved
  one has the same faults. `../tools/repair_audio.py` makes fixed copies from bible.com's MP3: the crackle is
  subtracted, a 75 Hz high-pass removes the rumble, and the noisy pauses are silenced. The voice is unchanged,
  and the length and timing are exact. The server plays `data/repaired/72/<CHAPTER>.mp3` in their place, with
  bible.com's or the saved copy as the fallback (December 2026; a scan of the whole library found no others).
- **Any language** bible.com has (Settings › Language; 2,481 languages, the most used first). Arabic opens
  on AVD (Van Dyck). Right-to-left versions get right-to-left text, and Arabic uses Noto Naskh Arabic.
  The language and version pickers have a search box that matches English names, native names and codes
  ("arabic", "العربية", "arb"; "niv", "king james"), ignoring case, accents and Arabic vowel marks.
- In the Read view, the mini player opens into the full controls (music, scene, speed) without leaving
  the text. Panels close by dragging their handle or title down.
- Previous/next verse and chapter (verse boundaries come from bible.com's timings), a scrubber that snaps
  to verses, swipe left/right for verses (except on the Follow scene, where a drag moves the page), and
  keyboard shortcuts on desktop. Buttons ignore double-tap zoom, so two quick taps go back or forward twice.
- Background music and nature sounds (rain, thunder, birds, waves...), on two tabs of the Sound panel, with
  their own volume (0–100%) and an
  option to lower them under the voice. On iPhones the music runs through Web Audio while the app is on
  screen; iOS suspends Web Audio when the phone locks, so the app then switches to a pre-mixed copy at the
  nearest volume (5, 10, 18, 25, 35, 50, 70 or 100%, in `static/music/levels/`) on a plain audio element,
  which keeps playing, and switches back when the phone is unlocked.
- Book and chapter picker, a Read view (tap a verse to play from it), Night or Paper theme, text size,
  playback speed, continue to the next chapter, resume where you left off, and lock-screen controls.

## How it works

```
browser ──► server.py (Flask + waitress, port 8090)
              ├─ /api/version/<id>          books & chapters      ┐
              ├─ /api/chapter/<id>/<USFM>   text + audio + timings ├─ bible.com, cached on disk
              ├─ /api/versions?lang=<tag>   versions in a language ┤
              ├─ /api/languages             every language         ┘
              ├─ /api/media                 backgrounds + music manifests
              ├─ /media/NIVUK/...           saved Opus audio (fallback)
              ├─ /media/repaired/72/...     repaired chapters (data/repaired)
              └─ /static/...                the app
```

Each chapter is fetched from bible.com once, then served from `cache/` for 30 days (text) or 7 days
(audio links and timings). Text and audio are fetched at the same time, and a visitor waits at most 8
seconds. If bible.com can't be reached or is slow, the app gets the cached copy, or else the saved NIVUK
text, audio and timings from `data/NIVUK`, and says so with a short notice. A slow request carries on in the
background and fills the cache for next time. The audio itself streams from bible.com's CDN, and the browser
switches to the saved copy if that fails.

Connections to bible.com are not reused after 45 seconds idle: the home router silently drops idle ones
after 5–10 minutes, and reusing one of those is what made the first visit of a day fall back to the saved
audio. A failed request is retried once, failures are logged, and a host that fails is skipped for a
minute, so later visitors get the saved copy straight away. `GET /api/health` shows the last error.

## Files

| Path | What |
|---|---|
| `server.py` | API proxy, caching, fallback, static files |
| `bible_text.py` | turns bible.com chapter HTML into headings, paragraphs and verses |
| `static/index.html`, `styles.css`, `app.js` | the app (no build step) |
| `static/bg/` | photos and 12-second video loops, portrait and landscape crops; `manifest.json` lists each one's licence and credit (`../tools/add_videos.py` adds more) |
| `static/music/` | every `*.json` list is merged and sorted by `order.json` (Gymnopédie No. 1 and Canon in D first). `manifest.json`: 14 tracks (Kevin MacLeod CC BY 4.0 and public-domain records). `extra.json`: 2 slowed + reverb versions. `more.json`: 8 more Kevin MacLeod pieces, and `nature.json`: 10 nature sounds (rain, thunder, birds, waves, a stream, wind, crickets, a waterfall; public domain, CC0 or CC BY), both made by `../tools/add_music.py`. `local.json`, if there is one, is for songs that stay on one computer; it isn't in Git. `levels/` holds the copies iPhones play while locked, made by `../tools/make_music_levels.py`; they aren't in Git either |
| `static/fonts/` | EB Garamond, Inter and Noto Naskh Arabic (SIL Open Font License) |
| `data/repaired/72/` | the repaired chapters (MP3, 64 kbps), made by `../tools/repair_audio.py` (not in Git) |
| `deploy/` | how it gets onto its server (not in Git) |

## Run locally

```
pip install flask requests waitress
BIBLE_DATA_DIR=../NIVUK BIBLE_AVD_DIR=../AVD python server.py      # then open http://localhost:8090
```
`BIBLE_OFFLINE=1` tests the fallbacks without calling bible.com.

Bump the `?v=` numbers in `static/index.html` whenever `styles.css` or `app.js` changes: browsers keep those files for a year.

## Notes

- The NIV text and audio are © Biblica, and other versions belong to their publishers. None of it is in Git: the server asks
  bible.com for a chapter when someone opens it.
- When adding music or photos, include the licence and credit in the manifest; the app shows them under
  Settings › About and credits.
