# Comfy Bible

<img src="bible-reader/static/icons/comfy-512.png" width="180" alt="The app's icon: a thick green felt Bible with the name in gold and a lamb asleep on moss">

A calm place to read the Bible or listen to it, with each word lit up as it's spoken. It has cinematic scenes, background
music and nature sounds, verse pictures to share, and any language bible.com has. Live at **https://bible.samehf.com**.

| Folder | What |
|---|---|
| `bible-reader/` | The app: a small Python server and a web page with no build step. Its README covers every feature and how it works |
| `tools/` | What made its icons (full size in `tools/icon/`), music, videos and word timings |
| `NIVUK/`, `AVD/` | When each word is spoken in the English (NIVUK) and Arabic (Van Dyck) recordings. Only times, no Bible text or sound |

## Run it on a Mac

```bash
git clone https://github.com/SamehFaragallah/comfy-bible.git
cd comfy-bible
python3 -m venv .venv
.venv/bin/pip install flask requests waitress
cd bible-reader
BIBLE_DATA_DIR=../NIVUK BIBLE_AVD_DIR=../AVD ../.venv/bin/python server.py
```

Then open http://localhost:8090. To try it on a phone on the same Wi-Fi, use the Mac's address instead of `localhost`.

## What isn't here

- **Bible text and recordings.** The NIV is © Biblica, and other versions belong to their publishers. The server asks bible.com
  for a chapter when someone opens it.
- **A few songs that aren't free to share.** The app plays whatever the lists in `bible-reader/static/music/` name, so it runs
  without them. A list called `local.json` is left out of Git, for songs that stay on one computer.
- **The quieter copies of the music** that iPhones play while locked (`bible-reader/static/music/levels/`).
  `tools/make_music_levels.py` makes them again with ffmpeg.
- **The scripts that put it on its server.**

## Credits

Music by Kevin MacLeod (CC BY 4.0) and from public-domain records; nature sounds in the public domain, CC0 or CC BY 4.0;
photos and videos from Pexels and Mixkit; EB Garamond, Inter and Noto Naskh Arabic under the SIL Open Font License. Each one's
license and credit is in the list beside it (`bible-reader/static/bg/manifest.json`, `bible-reader/static/music/*.json`), and
in the app under Settings › About and credits.
