/* Comfy Bible: Bible reader and listener (client). Plain JS, no build step. */
(() => {
  'use strict';

  // ------------------------------------------------------------- helpers
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const app = $('#app');
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = t => { t = Math.max(0, Math.floor(t || 0)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const httpUrl = u => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : '');

  async function getJSON(url) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    let body = null;
    try { body = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok) throw new Error((body && body.error) || `Request failed (${res.status})`);
    return body;
  }

  let toastTimer = 0;
  function toast(msg, ms = 3400) {
    const el = $('#toast');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), ms);
  }

  // --------------------------------------------------------- preferences
  const LS = 'selah.v1';  // from the app's first name, kept so saved settings and progress carry over
  const saved = (() => { try { return JSON.parse(localStorage.getItem(LS)) || {}; } catch (e) { return {}; } })();
  const savedPrefs = saved.prefs || {};
  const prefs = Object.assign({
    mode: 'listen', narration: 1, speed: 1, textSize: 1, theme: 'night', autoNext: true, panel: true, hintSeen: false,
    lead: 0.2,  // seconds: words are highlighted this long before they're spoken (Settings)
    reduceMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
  }, savedPrefs);
  // (hideHighlight: on the Video and Photo scenes, the word being read just brightens and rises, with no highlighter)
  prefs.scene = Object.assign({ kind: 'video', page: 'warm', photo: null, video: null, camera: true, rotate: false, saveData: true, hideHighlight: false }, savedPrefs.scene || {});
  prefs.scene.cycle = Object.assign({ photo: false, video: false }, prefs.scene.cycle || {});  // change scene on a timer
  prefs.scene.every = Object.assign({ photo: 5, video: 8 }, prefs.scene.every || {});       // seconds between changes
  prefs.music = Object.assign({ id: undefined, last: null, volume: 0.3, duck: true }, savedPrefs.music || {});
  // Word scene: background ('black', 'white', or the chosen 'video' / 'photo'), speed reader and focus point.
  prefs.word = Object.assign({ bg: 'black', silent: false, wpm: 300, focus: true }, savedPrefs.word || {});
  // Share › Image: its shape ('story', 'square', 'wide'; '' follows the screen) and whether the app's name is on it.
  prefs.share = Object.assign({ format: '', brand: true }, savedPrefs.share || {});
  // v2 (Nov 2026): video became the default scene; move existing listeners onto it once.
  if (!(savedPrefs.v >= 2)) { if (savedPrefs.scene) prefs.scene.kind = 'video'; prefs.v = 2; }
  let resume = saved.resume || null;
  const done = new Set(saved.done || []);
  let persistTimer = 0;
  function persist(now) {
    clearTimeout(persistTimer);
    const write = () => { try { localStorage.setItem(LS, JSON.stringify({ prefs, resume, done: Array.from(done).slice(-3000) })); } catch (e) { /* private mode */ } };
    if (now) write(); else persistTimer = setTimeout(write, 400);
  }

  // ---------------------------------------------------------------- state
  const S = {
    cfg: { defaultVersion: 113, defaultRecording: 72 },
    versionId: null, recordingId: null, version: null, versions: null, chapter: null,
    timeline: [], idx: -2, wordIdx: -1, manualIdx: 0, wordSpans: [],
    media: { backgrounds: [], music: [] },
    token: 0, pendingSeek: null, pausedFull: false, played: false, lastSave: 0, lastSec: -1,
    pageWords: {}, hl: [], phrase: null, camReady: false,
    readItems: {}, userScrollAt: 0, bookTab: 'nt', openBook: null, sceneTab: 'page',
  };

  // ---------------------------------------------------------------- audio
  const narr = new Audio();
  narr.preload = 'auto';
  // Music. Everywhere but iPhones it's a plain <audio> element whose volume is stepped smoothly.
  // iPhones ignore audio.volume, so there, while the app is on screen, the music runs through Web Audio
  // for any volume and the dip under the voice. iOS suspends Web Audio when the phone locks, so then the
  // music moves to a pre-mixed copy at the nearest volume (music/levels/<id>-<percent>.m4a) on a second,
  // plain player, which keeps playing; back on screen it moves back, from the same moment.
  const music = new Audio();
  music.loop = true;
  music.preload = 'none';
  const lockedMusic = new Audio();
  lockedMusic.loop = true;
  lockedMusic.preload = 'auto';
  let musicOn = false, usingFallback = false, lockedOn = false;
  const IOS_MIX = isIOS;
  const LEVELS = [5, 10, 18, 25, 35, 50, 70, 100];  // percent, from tools/make_music_levels.py (100 = the original)
  const nearestLevel = v => LEVELS.reduce((b, l) => (Math.abs(l - v * 100) < Math.abs(b - v * 100) ? l : b), LEVELS[0]);
  const lockedSrc = tr => {
    const l = nearestLevel(prefs.music.volume);
    return l === 100 || !tr.levels ? '/static/' + tr.file : `/static/music/levels/${tr.id}-${l}.m4a`;
  };
  const SILENCE = 'data:audio/wav;base64,UklGRrQBAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YZABAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA';

  let actx = null, mGain = null;
  function ensureGraph() {
    if (!IOS_MIX) return;
    if (actx) { if (actx.state !== 'running') actx.resume().catch(() => {}); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try {
      actx = new AC();
      const src = actx.createMediaElementSource(music);
      mGain = actx.createGain();
      mGain.gain.value = 0;
      src.connect(mGain);
      mGain.connect(actx.destination);
    } catch (e) { actx = null; mGain = null; }
  }
  // iOS lets a player start without a tap only once it has played from one: play a blip of silence on the
  // locked-screen player during the first tap on Play.
  let lockedReady = false;
  function readyLockedPlayer() {
    if (!IOS_MIX || lockedReady) return;
    lockedReady = true;
    lockedMusic.src = SILENCE;
    delete lockedMusic.dataset.src;
    const p = lockedMusic.play();
    if (p && p.then) p.then(() => { if (!lockedOn) lockedMusic.pause(); }, () => { lockedReady = false; });
  }

  // Smooth volume changes (fades, the dip under the voice).
  let volNow = 0, volTarget = 0, volTau = 0.3, volTimer = 0;
  function setGain(v, tc = 0.3) {
    volTarget = clamp(v, 0, 1);
    volTau = Math.max(0.01, tc);
    if (IOS_MIX) { if (mGain && actx) mGain.gain.setTargetAtTime(volTarget, actx.currentTime, volTau); return; }
    if (!volTimer) volTimer = setInterval(stepVolume, 40);
  }
  function stepVolume() {
    volNow += (volTarget - volNow) * (1 - Math.exp(-0.04 / volTau));
    if (Math.abs(volTarget - volNow) < 0.003) { volNow = volTarget; clearInterval(volTimer); volTimer = 0; }
    try { music.volume = clamp(volNow, 0, 1); } catch (e) { /* read-only */ }
  }
  function jumpGain(v) {
    volNow = volTarget = clamp(v, 0, 1);
    if (IOS_MIX) {
      if (mGain && actx) { mGain.gain.cancelScheduledValues(actx.currentTime); mGain.gain.setValueAtTime(volNow, actx.currentTime); }
      return;
    }
    try { music.volume = volNow; } catch (e) { /* read-only */ }
  }

  const SR = { on: false, timer: 0, i: 0, k: 0, ch: null };  // the speed reader's cursor (Word scene)
  const hasAudio = () => !!(S.chapter && S.chapter.audio && S.timeline.length && S.timeline[0].s != null);
  const isPlaying = () => SR.on || (hasAudio() ? !narr.paused : musicOn);
  const currentTrack = () => S.media.music.find(t => t.id === prefs.music.id) || null;

  function play() {
    if (!S.chapter) return;
    followAgain();
    ensureGraph();
    readyLockedPlayer();
    S.pausedFull = false;
    if (speedMode()) srStart();
    else if (hasAudio()) {
      narr.playbackRate = prefs.speed;
      const p = narr.play();
      if (p && p.catch) p.catch(err => {
        if (err && err.name === 'NotAllowedError') toast('Tap play to start');
        reflectPlaying();
      });
    } else {
      toast('No audio for this chapter. Use the arrows to move verse by verse.');
    }
    if (currentTrack()) startMusic();
    reflectPlaying();
  }

  function pause() {
    srPause();
    narr.pause();
    stopMusic();
    reflectPlaying();
  }

  const toggle = () => (isPlaying() ? pause() : play());

  function startMusic() {
    const tr = currentTrack();
    if (!tr) { stopMusic(); return; }
    ensureGraph();
    const src = '/static/' + tr.file;
    if (music.dataset.src !== src) {
      if (lockedOn) { lockedMusic.pause(); lockedOn = false; }
      music.src = src;
      music.dataset.id = tr.id;
      music.dataset.src = src;
      jumpGain(0);
    }
    musicOn = true;
    if (IOS_MIX && document.hidden) { toLocked(); renderTrackArt(); return; }  // started from the lock screen
    const p = music.play();
    if (p && p.catch) p.catch(() => {});
    setGain(musicTarget(), 0.6);
    renderTrackArt();
  }

  function stopMusic() {
    if (!musicOn) return;
    musicOn = false;
    if (lockedOn) { lockedMusic.pause(); lockedOn = false; }
    setGain(0, 0.25);
    setTimeout(() => { if (!musicOn) music.pause(); }, 900);
    renderTrackArt();
  }

  // iPhone screen locked: carry on with the plain player at the nearest volume, from the same moment.
  function toLocked() {
    if (!IOS_MIX || !musicOn || lockedOn) return;
    const tr = currentTrack();
    if (!tr) return;
    const at = music.currentTime || 0;
    const src = lockedSrc(tr);
    lockedOn = true;
    if (lockedMusic.dataset.src !== src) { lockedMusic.src = src; lockedMusic.dataset.src = src; }
    const seek = () => { try { lockedMusic.currentTime = at % (lockedMusic.duration || Infinity); } catch (e) { /* not ready */ } };
    if (lockedMusic.readyState >= 1) seek(); else lockedMusic.addEventListener('loadedmetadata', seek, { once: true });
    const p = lockedMusic.play();
    if (p && p.catch) p.catch(() => { lockedOn = false; });
    music.pause();
  }

  // Back on screen: return to the Web Audio player from where the locked one got to. If iOS won't restart
  // Web Audio yet, the locked player keeps going until the next tap.
  function toScreen() {
    if (!lockedOn) return;
    if (!musicOn) { lockedMusic.pause(); lockedOn = false; return; }
    ensureGraph();
    const swap = () => {
      if (!lockedOn || !actx || actx.state !== 'running') return;
      const at = lockedMusic.currentTime || 0;
      try { music.currentTime = at % (music.duration || Infinity); } catch (e) { /* not ready */ }
      jumpGain(0);
      const p = music.play();
      if (p && p.catch) p.catch(() => {});
      setGain(musicTarget(), 0.35);
      lockedMusic.pause();
      lockedOn = false;
    };
    if (actx && actx.state !== 'running') actx.resume().then(swap, () => {}); else swap();
  }

  function chooseTrack(id) {
    prefs.music.id = id || null;
    if (id) prefs.music.last = id;
    persist();
    updateMusicLabel();
    if (!id) { stopMusic(); renderTrackList(); reflectPlaying(); return; }
    if (musicOn && music.dataset.id !== id) {
      setGain(0, 0.12);
      setTimeout(() => { startMusic(); renderTrackList(); }, 380);
    } else {
      startMusic();
    }
    renderTrackList();
    reflectPlaying();
  }

  function musicTarget(t = narr.currentTime) {
    const base = prefs.music.volume;
    if (!prefs.music.duck || narr.paused || !hasAudio()) return base;
    const tl = S.timeline, v = tl[S.idx];
    if (!v || t < tl[0].s || t > tl[tl.length - 1].e) return base;
    // With word timings, the music dips exactly while words are being spoken.
    if (v.ws) return base * (t >= v.ws[0] - 0.15 && t <= v.we[v.we.length - 1] + 0.2 ? 0.6 : 0.95);
    return base * (t > v.e - 0.4 || t < v.s + 0.12 ? 0.95 : 0.6);
  }

  function reflectPlaying() {
    const on = isPlaying();
    const icon = on ? '#i-pause' : '#i-play';
    $('#playIcon').setAttribute('href', icon);
    $('#miniIcon').setAttribute('href', icon);
    $('#playBtn').setAttribute('aria-label', on ? 'Pause' : 'Play');
    $('#miniPlay').setAttribute('aria-label', on ? 'Pause' : 'Play');
    app.classList.toggle('playing', on);
    if ('mediaSession' in navigator) navigator.mediaSession.playbackState = on ? 'playing' : 'paused';
    updateMini();
  }

  narr.addEventListener('play', () => { S.played = true; reflectPlaying(); startLoop(); });
  narr.addEventListener('pause', () => { reflectPlaying(); maybeSave(true); });
  narr.addEventListener('loadedmetadata', () => {
    if (S.pendingSeek != null) { narr.currentTime = S.pendingSeek; S.pendingSeek = null; }
    renderTicks();
    tickOnce();
  });
  narr.addEventListener('durationchange', renderTicks);
  narr.addEventListener('seeked', tickOnce);
  narr.addEventListener('timeupdate', () => { if (narr.paused) tickOnce(); maybeSave(); });
  narr.addEventListener('ended', () => {
    markDone();
    if (prefs.autoNext && S.chapter && S.chapter.next) loadChapter(S.chapter.next, { autoplay: true });
    else { stopMusic(); reflectPlaying(); }
  });
  narr.addEventListener('error', () => {
    const a = S.chapter && S.chapter.audio;
    if (!a || !narr.getAttribute('src')) return;
    if (a.fallbackUrl && !usingFallback) {
      usingFallback = true;
      const t = narr.currentTime, wasPlaying = app.classList.contains('playing');
      S.pendingSeek = t || S.pendingSeek;
      narr.src = a.fallbackUrl;
      narr.load();
      if (wasPlaying) narr.play().catch(() => {});
      toast('Playing the saved copy of this chapter');
    } else {
      reflectPlaying();
      toast("This chapter's audio can't be played right now");
    }
  });

  // -------------------------------------------------------------- chapter
  function mkVerse(v, s, e, text, times) {
    const nums = v.split('+').map(p => p.split('.').pop());
    const words = text ? text.split(/\s+/).filter(Boolean) : [];
    // Exact word timings (ms), when they were made for this text: one [start, end] per word.
    const exact = Array.isArray(times) && times.length === words.length && words.length > 0;
    const weights = words.map(w => {
      let x = w.replace(/[^\p{L}\p{N}]/gu, '').length + 1.2;
      if (/[,;:–—\-،؛]['’”"»]?$/.test(w)) x += 2.5;
      if (/[.!?؟]['’”")»]?$/.test(w)) x += 4;
      return x;
    });
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    let acc = 0;
    const cum = weights.map(x => (acc += x) / total);
    return {
      v, n: nums.length > 1 ? `${nums[0]}–${nums[nums.length - 1]}` : nums[0], s, e, text, words, cum, chunks: null,
      ws: exact ? times.map(x => x[0] / 1000) : null, we: exact ? times.map(x => x[1] / 1000) : null,
    };
  }

  function buildTimeline(ch) {
    const texts = new Map(ch.verses.map(x => [x.v, x.text]));
    const textFor = v => v.split('+').map(u => texts.get(u) || '').join(' ').trim();
    const words = (ch.audio && ch.audio.words) || {};
    if (ch.audio && ch.audio.timings && ch.audio.timings.length) {
      return ch.audio.timings.map(([v, s, e]) => mkVerse(v, s, e, textFor(v), words[v]));
    }
    return ch.verses.map(x => mkVerse(x.v, null, null, x.text));
  }

  // Right-to-left versions (Arabic...) set dir/lang on the Bible text only; the app's own controls stay as they are.
  function applyTextDirection(ver) {
    const dir = ver && ver.dir === 'rtl' ? 'rtl' : 'ltr', lang = (ver && ver.code) || 'en';
    for (const el of [$('#page'), $('.reader-inner'), $('#stage .verse'), $('#wsWord')]) { el.dir = dir; el.lang = lang; }
    app.classList.toggle('rtl', dir === 'rtl');
  }

  async function loadChapter(usfm, opts = {}) {
    const token = ++S.token;
    app.classList.add('loading');
    const rec = S.recordingId ? `?recording=${S.recordingId}` : '';
    let ch;
    try {
      ch = await getJSON(`/api/chapter/${S.versionId}/${encodeURIComponent(usfm)}${rec}`);
    } catch (e) {
      if (token === S.token) { app.classList.remove('loading'); toast(e.message || "That chapter couldn't be loaded"); }
      return false;
    }
    if (token !== S.token) return false;
    const resumePlay = opts.autoplay || false;
    narr.pause();
    srHalt();
    S.chapter = ch;
    applyTextDirection(ch.version);
    if (ch.audio) S.recordingId = ch.audio.recordingId;
    S.timeline = buildTimeline(ch);
    S.idx = -2; S.wordIdx = -1; S.manualIdx = 0; S.played = false; S.pausedFull = false; S.pendingSeek = null;
    usingFallback = false;
    renderReader(ch);
    renderPage(ch);
    if (ch.audio) {
      narr.src = ch.audio.url;
      narr.defaultPlaybackRate = prefs.speed;
      narr.playbackRate = prefs.speed;
      narr.load();
    } else {
      narr.removeAttribute('src');
      narr.load();
    }
    let t0 = 0;
    if (opts.startVerse != null) {
      const i = S.timeline.findIndex(v => v.n === String(opts.startVerse) || v.n.split('–')[0] === String(opts.startVerse));
      if (i >= 0) {
        S.manualIdx = i;
        const v = S.timeline[i], next = S.timeline[i + 1] || v, at = opts.startTime;
        // Reloading the page (the address names the verse you were on): carry on from the moment you left.
        if (v.s != null) t0 = at != null && at >= v.s - 0.5 && at < next.e ? at : v.s + 0.02;
      }
    } else if (opts.startTime) {
      t0 = opts.startTime;
    }
    if (t0 && hasAudio()) { S.pendingSeek = t0; if (narr.readyState >= 1) { narr.currentTime = t0; S.pendingSeek = null; } }
    S.pausedFull = !resumePlay;
    setVerse(hasAudio() ? findVerse(t0) : S.manualIdx);
    S.scrubSpeed = speedMode();
    renderTicks();
    updateScrubber(t0);
    showInAddress(ch);
    if (prefs.scene.rotate && prefs.scene.kind !== 'page' && opts.rotate !== false && S.loadedOnce) rotateScene();
    S.loadedOnce = true;
    updateMediaSession();
    app.classList.remove('loading');
    reflectPlaying();
    if (resumePlay && (ch.audio || speedMode())) play();
    const src = ch.sources || {};
    if (src.text === 'local' || src.audio === 'local') toast("bible.com didn't answer, so this is the saved copy");
    else if (src.text === 'none' && ch.audio) toast("The text couldn't be loaded, but the audio still plays");
    else if (!ch.audio) toast('No audio for this chapter. You can still read it.');
    return true;
  }

  // -------------------------------------------------------- verse timing
  function findVerse(t) {
    const tl = S.timeline;
    if (!tl.length) return -1;
    if (tl[0].s == null) return S.manualIdx;
    if (t < tl[0].s) return -1;
    let lo = 0, hi = tl.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (tl[mid].s <= t) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  function wordAt(v, t) {
    if (!v || v.s == null || !v.words.length) return -1;
    if (v.ws) {
      // Exact: the last word that has started. Nothing before the first word; all said after the last.
      if (t < v.ws[0]) return -1;
      if (t > v.we[v.we.length - 1] + 0.35) return v.words.length;
      let lo = 0, hi = v.ws.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (v.ws[mid] <= t) lo = mid; else hi = mid - 1; }
      return lo;
    }
    const len = v.e - v.s;
    const a = v.s + Math.min(0.15, len * 0.05), b = v.e - Math.min(0.45, len * 0.12);
    const f = (t - a) / Math.max(0.2, b - a);
    if (f <= 0) return 0;
    if (f >= 1) return v.words.length;
    let i = 0;
    while (i < v.cum.length && v.cum[i] < f) i++;
    return i;
  }


  let raf = 0;
  function startLoop() { if (!raf) raf = requestAnimationFrame(loopFn); }
  function loopFn() { raf = 0; tickOnce(); if (!narr.paused) raf = requestAnimationFrame(loopFn); }

  function tickOnce() {
    if (!S.chapter || SR.on) return;
    if (!hasAudio()) { updateScrubber(0); return; }
    const t = S.pendingSeek != null ? S.pendingSeek : (narr.currentTime || 0);
    const playing = !narr.paused;
    // Both head starts below are real seconds, so they're scaled by the playback speed: t is in recording
    // time, which runs a quarter as fast at 0.25× (and twice as fast at 2×).
    const rate = narr.playbackRate || 1;
    // While playing, words light up prefs.lead seconds before they're spoken (Settings › Highlight words early).
    const tv = playing ? t + clamp(Number(prefs.lead) || 0, 0, 1) * rate : t;
    // The Photo and Video views fade the old verse out for 0.2 s before showing the next, so they
    // move on to the next verse that much sooner.
    const swap = playing && prefs.mode !== 'read' && (app.classList.contains('scene-photo') || app.classList.contains('scene-video')) ? 0.2 * rate : 0;
    const i = findVerse(tv + swap);
    if (i !== S.idx) setVerse(i);
    const v = S.timeline[i];
    const k = v ? wordAt(v, tv) : -1;
    updateWords(narr.paused && S.pausedFull ? Infinity : k);
    pageProgress(i, k === Infinity ? 0 : k);
    if (wordScene()) wordOfVerse(i, k, playing);
    updateScrubber(t);
    if (musicOn) setGain(musicTarget(t));
    if (!narr.paused) updatePosition(t);
  }

  function setVerse(i) {
    const first = S.idx === -2;
    S.idx = i;
    S.phrase = null;
    renderVerse(i, first);
    highlightReader(i);
    updateLabels();
    queueAddress();
  }

  // -------------------------------------------------------- scenic verse
  const sizeClass = len => (len <= 90 ? 's1' : len <= 160 ? 's2' : len <= 250 ? 's3' : len <= 360 ? 's4' : 's5');
  let swapTimer = 0;

  function renderVerse(i, instant) {
    const box = $('#vtext'), ref = $('#vref'), ch = S.chapter;
    const apply = () => {
      if (i < 0) {
        ref.textContent = ch.version.abbreviation;
        box.className = 'vtext s1';
        box.innerHTML = `<span class="intro-ch">${esc(ch.book.name)}</span><span class="intro-sub">Chapter ${esc(ch.chapter)}</span>`;
        S.wordSpans = [];
      } else {
        const v = S.timeline[i];
        ref.textContent = `${ch.reference} : ${v.n}`;
        box.className = 'vtext enter ' + sizeClass(v.text.length);
        box.innerHTML = v.words.length
          ? v.words.map(w => `<span class="w">${esc(w)}</span>`).join(' ')
          : `<span class="w said">Verse ${esc(v.n)}</span>`;
        S.wordSpans = $$('.w', box);
        requestAnimationFrame(() => requestAnimationFrame(() => box.classList.remove('enter')));
      }
      S.wordIdx = -1;
      if (!isPlaying() || S.pausedFull) updateWords(Infinity);
    };
    clearTimeout(swapTimer);
    if (instant || prefs.reduceMotion || app.classList.contains('scene-page')) {
      box.classList.remove('leave');
      apply();
    } else {
      box.classList.add('leave');
      swapTimer = setTimeout(() => { box.classList.remove('leave'); apply(); tickOnce(); }, 200);
    }
  }

  function updateWords(k) {
    if (k === S.wordIdx) return;
    S.wordIdx = k;
    const spans = S.wordSpans;
    for (let j = 0; j < spans.length; j++) {
      const c = j < k ? 'w said' : j === k ? 'w now' : 'w';
      if (spans[j].className !== c) spans[j].className = c;
    }
  }

  // ----------------------------------------------------------- page scene
  function tokenize(runs) {
    const tokens = [];
    let cur = null;
    for (const [text, flags] of runs) {
      for (const part of text.split(/(\s+)/)) {
        if (!part) continue;
        if (/^\s+$/.test(part)) { cur = null; continue; }
        if (!cur) { cur = []; tokens.push(cur); }
        cur.push([part, flags]);
      }
    }
    return tokens;
  }

  const runsHTML = runs => runs.map(([t, f]) => (f & 1 ? `<span class="sc">${esc(t)}</span>` : f & 2 ? `<span class="wj">${esc(t)}</span>` : esc(t))).join('');

  function renderPage(ch) {
    const counters = {};
    let html = `<div class="pg-num">${esc(ch.chapter)}</div>`;
    if (!ch.blocks.length) html += `<p class="pg-empty">The text for ${esc(ch.reference)} can't be shown right now.</p>`;
    for (const b of ch.blocks) {
      if (b.t === 'h') { if (b.s !== 'cl') html += `<h3 class="pg-h pg-${esc(b.s)}">${esc(b.text)}</h3>`; continue; }
      if (b.t === 'b') { html += '<div class="pg-b"></div>'; continue; }
      html += `<p class="pg-p pg-${esc(b.s)}">`;
      for (const it of b.items) {
        if (it.first) html += `<sup class="pg-vn">${esc(it.n)}</sup>`;
        let k = counters[it.v] || 0;
        html += tokenize(it.runs).map(seg => `<span class="pw" data-v="${esc(it.v)}" data-k="${k++}">${runsHTML(seg)}</span>`).join(' ') + ' ';
        counters[it.v] = k;
      }
      html += '</p>';
    }
    const page = $('#page');
    page.innerHTML = html;
    S.pageWords = {};
    for (const el of page.querySelectorAll('.pw')) (S.pageWords[el.dataset.v] || (S.pageWords[el.dataset.v] = [])).push(el);
    S.hl = []; S.phrase = null; S.camReady = false;
    $('#paper').scrollTop = 0;
  }

  // Highlighted phrases: up to four words, ending at punctuation and at the end of each printed line,
  // so the close-up camera can always show the whole phrase.
  function phraseChunks(words, els) {
    const out = [];
    const top = i => els[Math.min(i, els.length - 1)].offsetTop;
    let start = 0;
    for (let i = 0; i < words.length; i++) {
      const stop = /[,;:.!?)’”'"–—،؛؟»]$/.test(words[i]);
      const lineEnd = i + 1 < words.length && Math.abs(top(i + 1) - top(i)) > 8;
      if (stop || lineEnd || i - start >= 3 || i === words.length - 1) { out.push([start, i]); start = i + 1; }
    }
    return out;
  }

  // Phrases depend on where lines break, so work them out again after the layout changes.
  function resetPhrases() {
    for (const v of S.timeline) v.chunks = null;
    S.phrase = null;
  }

  const camOn = () => prefs.scene.camera && !prefs.reduceMotion;

  function pageProgress(i, k) {
    if (!app.classList.contains('scene-page') || prefs.mode === 'read') return;
    if (i < 0) { clearHighlight(); focusChapterStart(); return; }
    const v = S.timeline[i];
    if (!v) return;
    const ws = v.v.split('+').flatMap(u => S.pageWords[u] || []);
    if (!ws.length) return;
    if (!v.chunks) v.chunks = phraseChunks(v.words.length ? v.words : ws.map(() => 'x'), ws);
    const max = Math.max(0, Math.min(ws.length, v.words.length || ws.length) - 1);
    const kk = clamp(k < 0 ? 0 : k, 0, max);
    const chunk = v.chunks.find(([a, b]) => kk >= a && kk <= b) || v.chunks[v.chunks.length - 1] || [0, 0];
    const a = chunk[0], b = Math.min(chunk[1], ws.length - 1);
    const lit = new Set();
    const upto = k >= (v.words.length || 1) ? b : Math.min(kk, b);
    if (k >= 0) for (let j = a; j <= upto; j++) lit.add(ws[j]);  // before the first word: camera ready, nothing lit
    for (const el of S.hl) if (!lit.has(el)) el.classList.remove('hl');
    for (const el of lit) el.classList.add('hl');
    S.hl = Array.from(lit);
    const key = `${i}:${a}`;
    if (S.phrase !== key) {
      const verseChanged = !S.phrase || S.phrase.split(':')[0] !== String(i);
      S.phrase = key;
      focusCamera(ws.slice(a, b + 1), verseChanged);
    }
  }

  function clearHighlight() {
    for (const el of S.hl) el.classList.remove('hl');
    S.hl = [];
  }

  function focusChapterStart() {
    const num = $('#page .pg-num');
    if (num && S.phrase !== 'intro') { S.phrase = 'intro'; focusCamera([num], false); }
  }

  function viewBand() {
    const paper = $('#paper');
    const top = $('.topbar').getBoundingClientRect().bottom - paper.getBoundingClientRect().top;
    const panel = prefs.mode === 'read' ? null : $('#player');
    const bottom = panel && !app.classList.contains('chrome-off') ? panel.getBoundingClientRect().top - paper.getBoundingClientRect().top : paper.clientHeight;
    return { top: Math.max(0, top), bottom: Math.max(top + 100, bottom) };
  }

  // A close-up camera: it slides the (already zoomed-in) page across and down so the phrase being read
  // sits in the sharp band. It only ever translates, in whole device pixels: no scale and no blur
  // filter, so the text never goes soft while moving or after it stops.
  function focusCamera(els, quick) {
    const paper = $('#paper'), cam = $('#cam'), page = $('#page');
    if (!els.length) return;
    if (!camOn()) {
      paper.classList.add('static');
      const r = els[0].getBoundingClientRect(), pr = paper.getBoundingClientRect(), band = viewBand();
      const y = r.top - pr.top;
      if (y < band.top + 30 || y > band.top + (band.bottom - band.top) * 0.7) {
        paper.scrollTo({ top: paper.scrollTop + y - band.top - (band.bottom - band.top) * 0.3, behavior: prefs.reduceMotion ? 'auto' : 'smooth' });
      }
      return;
    }
    paper.classList.remove('static');
    // The page was dragged away to look around: leave it there. A new chapter, scene or layout (camReady
    // false) follows the reading again.
    if (S.camFree) { if (S.camReady) return; S.camFree = false; }
    // Across: follow the line that holds most of the phrase (a phrase can wrap onto the next line).
    const rows = new Map();
    for (const el of els) {
      const k = Math.round(el.offsetTop / 6);
      if (!rows.has(k)) rows.set(k, []);
      rows.get(k).push(el);
    }
    let row = null;
    for (const r of rows.values()) if (!row || r.length > row.length) row = r;
    let x1 = Infinity, x2 = -Infinity, y1 = Infinity, y2 = -Infinity;
    for (const el of row) { x1 = Math.min(x1, el.offsetLeft); x2 = Math.max(x2, el.offsetLeft + el.offsetWidth); }
    for (const el of els) { y1 = Math.min(y1, el.offsetTop); y2 = Math.max(y2, el.offsetTop + el.offsetHeight); }
    const vw = paper.clientWidth, W = page.offsetWidth, ps = getComputedStyle(page);
    const colL = parseFloat(ps.paddingLeft) || 0, colR = W - (parseFloat(ps.paddingRight) || 0);
    // The text column may come in from the screen's edge by this much: just past the side blur
    // (.dof-l/.dof-r, min(14%, 72px) wide), so the first and last words of a line stay sharp.
    const edge = Math.min(vw * 0.14, 72) + 6;
    const tx = colR - colL <= vw - 2 * edge ? (vw - W) / 2 : clamp(vw / 2 - (x1 + x2) / 2, vw - edge - colR, edge - colL);
    // Down: the phrase sits a little above the middle of the space between the top bar and the player.
    const band = viewBand();
    const focusY = band.top + (band.bottom - band.top) * 0.42;
    const dpr = window.devicePixelRatio || 1, px = v => Math.round(v * dpr) / dpr;  // whole device pixels stay sharp
    const transform = `translate3d(${px(tx)}px, ${px(focusY - (y1 + y2) / 2)}px, 0)`;
    if (!S.camReady) {
      cam.style.transition = 'none';
      cam.style.transform = transform;
      void cam.offsetWidth;
      cam.style.transition = '';
      S.camReady = true;
      return;
    }
    cam.classList.toggle('quick', !!quick);
    cam.style.transform = transform;
  }

  // ----------------------------------------------------------------- reader
  let curRead = [];

  function renderReader(ch) {
    const cl = ch.blocks.find(b => b.t === 'h' && b.s === 'cl');
    $('#rKicker').textContent = ch.book.name;
    $('#rTitle').textContent = cl ? cl.text : ch.reference;
    let html = '';
    if (!ch.blocks.length) html = `<p class="r-empty">The text for ${esc(ch.reference)} can't be loaded right now${ch.audio ? ', but the audio still plays.' : '.'}</p>`;
    for (const b of ch.blocks) {
      if (b.t === 'h') { if (b.s !== 'cl') html += `<h3 class="r-h r-${esc(b.s)}">${esc(b.text)}</h3>`; continue; }
      if (b.t === 'b') { html += '<div class="r-b"></div>'; continue; }
      html += `<p class="r-p r-${esc(b.s)}">` + b.items.map(it =>
        `<span class="vi" data-v="${esc(it.v)}">${it.first ? `<sup class="vn">${esc(it.n)}</sup>` : ''}${runsHTML(it.runs)}</span>`).join('') + '</p>';
    }
    $('#rBody').innerHTML = html;
    S.readItems = {};
    curRead = [];
    for (const el of $$('#rBody .vi')) (S.readItems[el.dataset.v] || (S.readItems[el.dataset.v] = [])).push(el);
    $('#rCopy').textContent = [ch.copyright, ch.audio ? `Audio: ${ch.audio.title}` : ''].filter(Boolean).join('\n');
    $('#rNext').hidden = !ch.next;
    $('#reader').scrollTop = 0;
  }

  function readerVisible() {
    return prefs.mode === 'read' || (app.classList.contains('with-panel') && matchMedia('(min-width: 1100px)').matches);
  }

  function highlightReader(i) {
    for (const el of curRead) el.classList.remove('cur');
    curRead = [];
    const v = S.timeline[i];
    if (!v) return;
    for (const u of v.v.split('+')) for (const el of S.readItems[u] || []) { el.classList.add('cur'); curRead.push(el); }
    if (curRead.length && readerVisible() && Date.now() - S.userScrollAt > 4000) scrollReaderTo(curRead[0]);
  }

  function scrollReaderTo(el, instant) {
    const r = $('#reader');
    const er = el.getBoundingClientRect(), rr = r.getBoundingClientRect();
    if (!instant && er.top > rr.top + rr.height * 0.16 && er.bottom < rr.top + rr.height * 0.72) return;
    r.scrollTo({ top: r.scrollTop + er.top - rr.top - rr.height * 0.3, behavior: instant || prefs.reduceMotion ? 'auto' : 'smooth' });
  }

  // ---------------------------------------------------------- navigation
  function duration() {
    const d = narr.duration;
    if (isFinite(d) && d > 0) return d;
    const last = S.timeline[S.timeline.length - 1];
    return last && last.e ? last.e : 0;
  }

  function seek(t) {
    if (!hasAudio()) return;
    const d = duration();
    t = clamp(t, 0, d ? d - 0.05 : Math.max(0, t));
    if (narr.readyState >= 1) narr.currentTime = t; else S.pendingSeek = t;
    if (narr.paused) S.pausedFull = true;
    if (SR.on) { const c = srAt(t); srGo(c.i, c.k); maybeSave(true); return; }
    tickOnce();
    followAgain();
    maybeSave(true);
  }

  function seekVerse(i) {
    const v = S.timeline[i];
    if (!v) return;
    if (v.s == null) { setManual(i); return; }
    seek(v.s + 0.02);
  }

  function setManual(i) {
    if (!S.timeline.length) return;
    S.manualIdx = clamp(i, 0, S.timeline.length - 1);
    if (speedMode()) { srGo(S.manualIdx, 0); return; }
    S.pausedFull = true;
    setVerse(S.manualIdx);
    updateWords(Infinity);
    pageProgress(S.manualIdx, 0);
    followAgain();
  }

  function prevVerse() {
    if (!S.chapter) return;
    if (speedMode()) { srJump(-1); return; }
    if (!hasAudio()) { if (S.manualIdx > 0) setManual(S.manualIdx - 1); else goChapter(-1); return; }
    const t = narr.currentTime, i = S.idx, tl = S.timeline;
    if (i >= 0 && t - tl[i].s > 1.6) return seekVerse(i);
    if (i > 0) return seekVerse(i - 1);
    if (t > 1.5) return seek(0);
    goChapter(-1);
  }

  function nextVerse() {
    if (!S.chapter) return;
    if (speedMode()) { srJump(1); return; }
    if (!hasAudio()) { if (S.manualIdx < S.timeline.length - 1) setManual(S.manualIdx + 1); else goChapter(1); return; }
    if (S.idx + 1 < S.timeline.length) return seekVerse(S.idx + 1);
    goChapter(1);
  }

  function goChapter(dir) {
    const to = S.chapter && (dir < 0 ? S.chapter.prev : S.chapter.next);
    if (to) loadChapter(to, { autoplay: isPlaying() });
  }

  // ------------------------------------------------------------ scrubber
  let dragging = false;

  function renderTicks() {
    if (speedMode()) { renderSpeedTicks(); return; }
    const box = $('#ticks');
    box.innerHTML = '';
    const d = duration();
    if (!d || !hasAudio()) return;
    const frag = document.createDocumentFragment();
    S.timeline.forEach((v, i) => {
      if (!i) return;
      const el = document.createElement('i');
      el.style.left = (v.s / d * 100).toFixed(3) + '%';
      frag.appendChild(el);
    });
    box.appendChild(frag);
  }

  function paintScrub(t) {
    const d = duration(), f = d ? clamp(t / d, 0, 1) : 0;
    $('#scrubFill').style.transform = `scaleX(${f})`;
    $('#scrubThumb').style.left = (f * 100) + '%';
    $('#miniBar').style.transform = `scaleX(${f})`;
    const sec = Math.floor(t);
    if (sec !== S.lastSec) {
      S.lastSec = sec;
      $('#tNow').textContent = fmt(t);
      $('#tLeft').textContent = '−' + fmt(d - t);
      const sc = $('#scrub');
      sc.setAttribute('aria-valuenow', String(Math.round(f * 100)));
      sc.setAttribute('aria-valuetext', `${fmt(t)} of ${fmt(d)}`);
      updateMini();
    }
  }

  function updateScrubber(t) { if (dragging) return; if (speedMode()) srPaintCurrent(); else paintScrub(t); }

  function bindScrubber() {
    const sc = $('#scrub');
    let pending = 0, speedDrag = false;
    const fracAt = x => { const r = sc.getBoundingClientRect(); return clamp((x - r.left) / r.width, 0, 1); };
    const timeAt = x => fracAt(x) * duration();
    const snap = t => {
      let best = t, bd = duration() * 0.012;
      for (const v of S.timeline) { const dd = Math.abs(v.s - t); if (dd < bd) { bd = dd; best = v.s + 0.02; } }
      return best;
    };
    // In the speed reader the bar is words read: dragging picks a word (snapping to verse starts).
    const show = x => {
      if (speedDrag) { pending = fracAt(x); paintSpeed(Math.round(pending * srChapter().total)); }
      else { pending = timeAt(x); S.lastSec = -1; paintScrub(pending); }
    };
    sc.addEventListener('pointerdown', e => {
      speedDrag = speedMode();
      if (!speedDrag && !hasAudio()) return;
      dragging = true;
      sc.classList.add('drag');
      try { sc.setPointerCapture(e.pointerId); } catch (err) { /* old browsers */ }
      show(e.clientX);
    });
    sc.addEventListener('pointermove', e => { if (dragging) show(e.clientX); });
    sc.addEventListener('pointerup', () => {
      if (!dragging) return;
      dragging = false;
      sc.classList.remove('drag');
      if (speedDrag) srSeekWord(pending * srChapter().total); else seek(snap(pending));
    });
    sc.addEventListener('pointercancel', () => { dragging = false; sc.classList.remove('drag'); if (speedDrag) srPaintCurrent(); else tickOnce(); });
    sc.addEventListener('keydown', e => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      e.stopPropagation();
      const dir = e.key === 'ArrowLeft' ? -1 : 1;
      if (speedMode()) { const c = SR.on ? SR : srAt(); srSeekWord(srIndex(c.i, c.k) + dir * Math.round(srWpm() / 12)); }
      else seek(narr.currentTime + dir * 5);
    });
  }

  // -------------------------------------------------------------- labels
  const shortRec = t => (t || '').replace(/^Holy Bible,\s*/i, '').replace(/New International Version\S*\s*\(Angli[cs]i[sz]ed\),?\s*/i, '').trim() || t || '';
  const lastVerseNum = () => { const v = S.timeline[S.timeline.length - 1]; return v ? v.n.split('–').pop() : ''; };

  function updateLabels() {
    const ch = S.chapter;
    if (!ch) return;
    const v = S.timeline[S.idx];
    $('#chapLabel').textContent = ch.reference;
    $('#prevCh').disabled = !ch.prev;
    $('#nextCh').disabled = !ch.next;
    $('#verLabel').textContent = ch.version.abbreviation + (ch.audio ? ' · ' + shortRec(ch.audio.title) : '');
    $('#plRef').textContent = v ? `${ch.reference}:${v.n}` : ch.reference;
    $('#plCount').textContent = v ? `Verse ${v.n} of ${lastVerseNum()}` : (hasAudio() ? 'Introduction' : 'Text only');
    updateMini();
  }

  function updateMini() {
    const ch = S.chapter;
    if (!ch) return;
    const v = S.timeline[S.idx], tr = currentTrack();
    $('#miniRef').textContent = v ? `${ch.reference}:${v.n}` : ch.reference;
    $('#miniSub').textContent = [hasAudio() ? fmt(narr.currentTime) : 'Text only', tr && musicOn ? `${tr.title} playing` : ''].filter(Boolean).join(' · ');
  }

  function updateMusicLabel() {
    const tr = currentTrack();
    $('#musicLabel').textContent = tr ? tr.title : 'No music';
    $('#musicIcon').setAttribute('href', tr && tr.group === 'nature' ? '#i-leaf' : '#i-music');
  }

  const SPEEDS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2];   // the chip steps through these, 2× back round to 0.25×
  function updateSpeed() {
    const b = $('#speedChip');
    b.textContent = `${prefs.speed}×`;
    b.setAttribute('aria-label', `Playback speed ${prefs.speed}×`);
  }

  // -------------------------------------------------------------- scenes
  const PAGE_STYLES = [{ id: 'warm', title: 'Warm' }, { id: 'grey', title: 'Grey' }, { id: 'sepia', title: 'Sepia' }];
  const images = () => S.media.backgrounds.filter(b => b.type === 'image');
  const videos = () => S.media.backgrounds.filter(b => b.type === 'video');
  const sceneList = kind => (kind === 'video' ? videos() : images());
  function sceneItem(kind) { const list = sceneList(kind); return list.find(b => b.id === prefs.scene[kind]) || list[0] || null; }
  function shortName(item) {
    if (item.short) return item.short;
    const words = String(item.id || item.title || '').split(/[-\s]+/).filter(w => !/^(p|l|loop|video)$/.test(w)).slice(0, 2);
    return words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
  }
  function effectiveKind() {
    let kind = prefs.scene.kind;
    if (kind === 'video' && !videos().length) kind = images().length ? 'photo' : 'page';
    if (kind === 'photo' && !images().length) kind = 'page';
    return kind;
  }

  // The photo or video behind the scene, if any: the Photo and Video scenes, or the Word scene's chosen
  // background (Black and White have none).
  function mediaKind() {
    const kind = effectiveKind();
    if (kind === 'photo' || kind === 'video') return kind;
    const b = prefs.word.bg;
    return kind === 'word' && ((b === 'video' && videos().length) || (b === 'photo' && images().length)) ? b : null;
  }

  // Seconds between changes when a scene cycles: finer steps at the fast end of the 0.5 s – 1 min range.
  const CYCLE_STEPS = [0.5, 0.6, 0.8, 1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 25, 30, 40, 45, 50, 60];
  const fmtSecs = s => (s >= 60 ? `${s / 60} min` : `${s} s`);
  const cycling = kind => kind !== 'page' && !!prefs.scene.cycle[kind] && sceneList(kind).length > 1;
  const cycleSecs = kind => clamp(Number(prefs.scene.every[kind]) || 5, 0.5, 60);
  // Crossfade: 1.2 s normally, shorter when cycling so it never outlasts the interval (a cut at 0.2 s).
  const fadeMs = kind => (cycling(kind) ? Math.round(clamp(cycleSecs(kind) * 400, 60, 1200)) : 1200);

  function applyScene(force) {
    const kind = effectiveKind(), media = mediaKind();
    app.classList.toggle('scene-page', kind === 'page');
    app.classList.toggle('scene-photo', kind === 'photo');
    app.classList.toggle('scene-video', kind === 'video');
    app.classList.toggle('scene-word', kind === 'word');
    const wb = media ? 'media' : prefs.word.bg === 'white' ? 'white' : 'black';
    app.classList.toggle('word-media', kind === 'word' && wb === 'media');
    app.classList.toggle('word-white', kind === 'word' && wb === 'white');
    app.classList.toggle('no-hl', !!prefs.scene.hideHighlight);
    $('#wordStage').className = `wstage wb-${wb}${prefs.word.focus ? ' focus' : ''}`;
    $('#paper').className = 'paper ' + prefs.scene.page + (camOn() ? '' : ' static');
    if (!media) bgActive(false);
    else {
      const it = sceneItem(media);
      if (it) showBackground(it, media, force);
      bgActive(true);
    }
    if (kind !== 'word' && SR.on) pause();
    updateSceneLabel();
    resetPhrases();
    S.camReady = false;
    if (kind === 'page') { clearHighlight(); requestAnimationFrame(tickOnceOrManual); }
    if (kind === 'word') { S.wsShown = null; requestAnimationFrame(() => { tickOnceOrManual(); placeWord(); }); }
    scrubMode();
  }

  function updateSceneLabel() {
    const kind = effectiveKind();
    let label = 'Follow', icon = '#i-page';
    if (kind === 'word') { label = prefs.word.silent ? `Word · ${srWpm()} wpm` : 'Word'; icon = '#i-word'; }
    else if (kind !== 'page') {
      const it = sceneItem(kind);
      icon = kind === 'video' ? '#i-video' : '#i-image';
      label = cycling(kind) ? `${kind === 'video' ? 'Videos' : 'Photos'} · ${fmtSecs(cycleSecs(kind))}` : it ? shortName(it) : 'Scene';
    }
    $('#sceneLabel').textContent = label;
    $('#sceneIcon').setAttribute('href', icon);
  }

  function tickOnceOrManual() {
    if (SR.on) { srShow(); return; }
    if (hasAudio()) tickOnce();
    else if (S.chapter) {
      pageProgress(S.manualIdx, 0);
      if (wordScene()) { const c = speedMode() ? srAt() : { i: S.manualIdx, k: 0 }; wordOfVerse(c.i, c.k, false); }
      updateScrubber(0);
    }
  }

  // ------------------------------------------------------------ word scene
  // One word at a time in the middle of the screen. With the focus point on, the letter the eye should rest
  // on is coloured and the word is placed so that letter always sits on the guide's notches: the 1st letter
  // of a 1-letter word, the 2nd of 2-5, the 3rd of 6-9, the 4th of 10-13 and the 5th after that, with
  // punctuation not counted. Right-to-left words count from the right; Arabic vowel marks stay with their letter.
  const wordScene = () => app.classList.contains('scene-word') && prefs.mode !== 'read';
  const focusAt = n => (n <= 1 ? 0 : n <= 5 ? 1 : n <= 9 ? 2 : n <= 13 ? 3 : 4);

  function splitWord(w) {
    const g = w.match(/\P{M}\p{M}*/gu) || [];
    const letter = c => /[\p{L}\p{N}]/u.test(c);
    let a = 0, b = g.length;
    while (a < b && !letter(g[a])) a++;
    while (b > a && !letter(g[b - 1])) b--;
    if (a >= b) return ['', w, ''];
    const f = a + focusAt(b - a);
    return [g.slice(0, f).join(''), g[f], g.slice(f + 1).join('')];
  }

  function showWord(w) {
    w = w || '';
    if (S.wsShown === w) return;
    S.wsShown = w;
    const el = $('#wsWord');
    if (!w) { el.textContent = ''; return; }
    const [a, f, b] = splitWord(w);
    el.innerHTML = `<span>${esc(a)}</span><span class="wf">${esc(f)}</span><span>${esc(b)}</span>`;
    placeWord();
  }

  // Put the focus letter on the notches (or centre the word when the focus point is off), with smaller type
  // for a word too long to fit. The word is one run of text, so Arabic letters stay joined; it's measured.
  function placeWord() {
    const el = $('#wsWord'), f = el.querySelector('.wf');
    if (!f || !app.classList.contains('scene-word')) return;
    el.style.setProperty('--wscale', '1');
    const er = el.getBoundingClientRect(), fr = f.getBoundingClientRect();
    if (!er.width) return;
    const room = el.parentElement.clientWidth / 2 - 6;
    const left = prefs.word.focus ? fr.left + fr.width / 2 - er.left : er.width / 2;
    const scale = Math.min(1, room / Math.max(left, er.width - left, 1));
    el.style.setProperty('--wscale', scale.toFixed(3));
    el.style.setProperty('--wdx', `${(-left * scale).toFixed(1)}px`);
  }

  // With the narration: the word being spoken (early by the highlight setting), nothing in the pauses
  // between verses while it plays, and the nearest word while paused.
  function wordOfVerse(i, k, playing) {
    const v = S.timeline[i];
    if (!v || !v.words.length) { showWord(''); return; }
    if (k < 0) k = playing ? -1 : 0;
    else if (k >= v.words.length) k = playing ? -1 : v.words.length - 1;
    showWord(k >= 0 ? v.words[k] : '');
  }

  // When word k of verse v starts in the recording (exact timings, or the estimate wordAt uses).
  function wordTime(v, k) {
    if (!v || v.s == null || !v.words.length) return null;
    k = clamp(k, 0, v.words.length - 1);
    if (v.ws) return v.ws[k];
    const len = v.e - v.s, a = v.s + Math.min(0.15, len * 0.05), b = v.e - Math.min(0.45, len * 0.12);
    return a + (k ? v.cum[k - 1] + 1e-4 : 0) * Math.max(0.2, b - a);
  }

  // ---------------------------------------------------------- speed reader
  // Word scene with "Read without audio" (or a chapter with no recording): the words go by at
  // prefs.word.wpm with no narration. Long words, commas, sentence ends and verse ends get a little longer,
  // evened out over the chapter so the average is the pace chosen. The progress bar shows words read and
  // reading time at that pace. Pausing leaves the recording on the word showing, so narration carries on there.
  const speedMode = () => !!S.chapter && effectiveKind() === 'word' && prefs.mode !== 'read' && (prefs.word.silent || !hasAudio());
  const srWpm = () => clamp(Number(prefs.word.wpm) || 300, 100, 1000);

  function srWeight(w, verseEnd) {
    const n = w.replace(/[^\p{L}\p{N}]/gu, '').length;
    let m = 1;
    if (n > 8) m += Math.min(0.6, (n - 8) * 0.06);
    if (/[.!?…؟]['’”")\]»]*$/.test(w)) m += 1.2;
    else if (/[,;:–—،؛]['’”")\]»]*$/.test(w)) m += 0.5;
    if (verseEnd) m += 0.4;
    return m;
  }

  // Per chapter: where each verse's words start in the chapter, how many words it has, the average weight.
  function srChapter() {
    if (S.srInfo && S.srInfo.ch === S.chapter) return S.srInfo;
    let n = 0, sum = 0;
    const starts = S.timeline.map(v => {
      const at = n;
      v.words.forEach((w, j) => { sum += srWeight(w, j === v.words.length - 1); });
      n += v.words.length;
      return at;
    });
    S.srInfo = { ch: S.chapter, starts, total: n, avg: n ? sum / n : 1 };
    return S.srInfo;
  }

  const srDelay = (w, verseEnd) => (60000 / srWpm()) * srWeight(w, verseEnd) / srChapter().avg;
  const srIndex = (i, k) => (srChapter().starts[i] || 0) + Math.max(0, k);

  // Where to start: the narration's place, or the verse picked with the arrows in a chapter with no audio.
  function srAt(t) {
    const tl = S.timeline;
    if (hasAudio()) {
      const time = t != null ? t : (S.pendingSeek != null ? S.pendingSeek : narr.currentTime || 0);
      const i = findVerse(time);
      if (i < 0) return { i: 0, k: 0 };
      const k = wordAt(tl[i], time);
      return k >= tl[i].words.length ? { i: i + 1, k: 0 } : { i, k: Math.max(0, k) };
    }
    if (SR.ch === S.chapter.usfm && SR.i === S.manualIdx) return { i: SR.i, k: SR.k };
    return { i: Math.max(0, S.manualIdx), k: 0 };
  }

  function srStart() {
    if (!S.chapter || !S.timeline.length) return;
    Object.assign(SR, srAt(), { on: true, ch: S.chapter.usfm });
    narr.pause();
    srStep();
  }

  // Show the word under the cursor, then move on after its time.
  function srStep() {
    clearTimeout(SR.timer);
    if (!SR.on) return;
    const tl = S.timeline;
    while (SR.i < tl.length && SR.k >= tl[SR.i].words.length) { SR.i++; SR.k = 0; }
    if (SR.i >= tl.length) { srFinish(); return; }
    const v = tl[SR.i], w = v.words[SR.k];
    srShow();
    SR.timer = setTimeout(() => { SR.k++; srStep(); }, srDelay(w, SR.k === v.words.length - 1));
  }

  // The word under the cursor, with the verse labels, the reader's highlight and the progress bar.
  function srShow() {
    const v = S.timeline[SR.i];
    if (!v) return;
    if (SR.i !== S.idx) { if (!hasAudio()) S.manualIdx = SR.i; setVerse(SR.i); }
    showWord(v.words[clamp(SR.k, 0, Math.max(0, v.words.length - 1))] || '');
    if (!dragging) paintSpeed(srIndex(SR.i, SR.k));
  }

  function srHalt() { clearTimeout(SR.timer); SR.on = false; }

  function srPause() {
    if (!SR.on) return;
    srHalt();
    srSyncAudio();
    maybeSave(true);
  }

  // Keep the recording on the word showing, for when the narration plays again.
  function srSyncAudio() {
    const t = wordTime(S.timeline[SR.i], SR.k);
    if (t == null || !hasAudio()) return;
    if (narr.readyState >= 1) narr.currentTime = t; else S.pendingSeek = t;
    S.pausedFull = true;
  }

  function srGo(i, k) {
    Object.assign(SR, { i, k, ch: S.chapter.usfm });
    if (SR.on) srStep(); else { srShow(); srSyncAudio(); }
  }

  // The arrows: back to the start of this verse (or the one before, when near its start), or on to the next.
  function srJump(dir) {
    const tl = S.timeline, cur = SR.on && SR.ch === S.chapter.usfm ? { i: SR.i, k: SR.k } : srAt();
    let i = Math.min(cur.i, tl.length - 1);
    if (dir < 0) { if (cur.k <= 1) i -= 1; } else i += 1;
    if (i < 0) { goChapter(-1); return; }
    if (i >= tl.length) { goChapter(1); return; }
    srGo(i, 0);
  }

  function srFinish() {
    srHalt();
    markDone();
    SR.i = 0; SR.k = 0;
    if (prefs.autoNext && S.chapter && S.chapter.next) loadChapter(S.chapter.next, { autoplay: true });
    else { stopMusic(); reflectPlaying(); }
  }

  function srSeekWord(n) {
    const c = srChapter();
    if (!c.total) return;
    n = clamp(Math.round(n), 0, c.total - 1);
    let best = n, bd = c.total * 0.012;
    for (const at of c.starts) { const d = Math.abs(at - n); if (d < bd) { bd = d; best = at; } }
    let i = 0;
    while (i + 1 < c.starts.length && c.starts[i + 1] <= best) i++;
    srGo(i, best - c.starts[i]);
  }

  // The progress bar in the speed reader: words read, and reading time at the chosen pace.
  function paintSpeed(n) {
    const c = srChapter(), total = c.total || 1, f = clamp(n / total, 0, 1), wpm = srWpm();
    $('#scrubFill').style.transform = `scaleX(${f})`;
    $('#scrubThumb').style.left = (f * 100) + '%';
    $('#miniBar').style.transform = `scaleX(${f})`;
    $('#tNow').textContent = fmt(n / wpm * 60);
    $('#tLeft').textContent = '−' + fmt((total - n) / wpm * 60);
    const sc = $('#scrub');
    sc.setAttribute('aria-valuenow', String(Math.round(f * 100)));
    sc.setAttribute('aria-valuetext', `Word ${Math.min(n + 1, total)} of ${total}`);
  }

  function srPaintCurrent() {
    if (!S.chapter || !S.timeline.length) return;
    const c = SR.on && SR.ch === S.chapter.usfm ? SR : srAt();
    paintSpeed(srIndex(c.i, c.k));
  }

  function renderSpeedTicks() {
    const box = $('#ticks'), c = srChapter();
    box.innerHTML = '';
    if (!c.total) return;
    const frag = document.createDocumentFragment();
    c.starts.forEach((at, i) => {
      if (!i) return;
      const el = document.createElement('i');
      el.style.left = (at / c.total * 100).toFixed(3) + '%';
      frag.appendChild(el);
    });
    box.appendChild(frag);
  }

  // The bar follows the recording, or words read in the speed reader: redraw it when that changes.
  function scrubMode() {
    const speed = speedMode();
    if (speed === S.scrubSpeed) return;
    S.scrubSpeed = speed;
    S.lastSec = -1;
    renderTicks();
    if (speed) srPaintCurrent(); else tickOnce();
  }

  // Two layers crossfade. Each layer remembers which change put its content there (gen), so a
  // late clean-up never wipes content that a faster cycle has since put in.
  const BG = { active: 0, key: '', gen: 0, timer: 0, vids: new Map(), imgs: new Map() };
  const saveDataOn = () => { const c = navigator.connection; return !!(c && (c.saveData || c.type === 'cellular')); };

  function bgSource(item, kind) {
    if (!item) return null;
    const portrait = innerHeight >= innerWidth;
    const video = kind === 'video' && !(prefs.scene.saveData && saveDataOn());
    const f = item.files || {};
    const file = video ? (portrait ? f.portrait : f.landscape) || f.portrait || f.landscape
      : kind === 'video' ? f.poster : (portrait ? f.portrait : f.landscape) || f.portrait || f.landscape;
    return file ? { url: '/static/' + file, video, poster: f.poster ? '/static/' + f.poster : '' } : null;
  }

  // Video elements are kept and reused (a few at a time), so cycling back to one doesn't reload it.
  function pooledVideo(src) {
    let v = BG.vids.get(src.url);
    if (v) { BG.vids.delete(src.url); BG.vids.set(src.url, v); return v; }
    v = document.createElement('video');
    v.muted = true; v.defaultMuted = true; v.loop = true; v.playsInline = true; v.preload = 'auto';
    v.setAttribute('muted', ''); v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
    if (src.poster) v.poster = src.poster;
    v.src = src.url;
    BG.vids.set(src.url, v);
    for (const [url, old] of BG.vids) {
      if (BG.vids.size <= 4) break;
      if (old === v || old.isConnected) continue;
      old.pause(); old.removeAttribute('src'); old.load();
      BG.vids.delete(url);
    }
    return v;
  }

  function preloadImage(url) {
    if (BG.imgs.has(url)) return;
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    BG.imgs.set(url, img);
    if (BG.imgs.size > 40) BG.imgs.delete(BG.imgs.keys().next().value);
  }

  function clearLayer(layer) {
    for (const v of layer.querySelectorAll('video')) v.pause();
    layer.textContent = '';
  }

  function showBackground(item, kind, force) {
    const src = bgSource(item, kind);
    if (!src) return;
    $('#bg').style.setProperty('--bg-fade', fadeMs(kind) + 'ms');
    const key = `${src.url}|${src.video}`;
    if (key === BG.key && (!force || src.video)) { scheduleCycle(); return; }
    BG.key = key;
    const gen = ++BG.gen;
    const layers = $$('.bg-layer'), next = layers[1 - BG.active], cur = layers[BG.active];
    clearLayer(next);
    next.dataset.gen = String(gen);
    const ac = new AbortController();
    let shown = false;
    const reveal = () => {
      if (shown || gen !== BG.gen) return;
      shown = true;
      ac.abort();
      const v = next.querySelector('video');
      if (v && !document.hidden) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
      next.classList.add('on');
      cur.classList.remove('on');
      BG.active = 1 - BG.active;
      const oldGen = cur.dataset.gen;
      setTimeout(() => { if (!cur.classList.contains('on') && cur.dataset.gen === oldGen) clearLayer(cur); }, fadeMs(kind) + 200);
      scheduleCycle();
      if (cycling(kind)) preloadAhead(kind);
    };
    if (src.video) {
      const el = pooledVideo(src);
      next.appendChild(el);
      if (el.readyState >= 2) { reveal(); return; }
      el.addEventListener('loadeddata', reveal, { once: true, signal: ac.signal });
      el.addEventListener('error', () => {
        if (!src.poster || shown) return;
        const img = new Image();
        img.className = 'still';
        img.onload = reveal;
        img.src = src.poster;
        clearLayer(next);
        next.appendChild(img);
      }, { once: true, signal: ac.signal });
      const p = el.play();
      if (p && p.catch) p.catch(() => {});
      setTimeout(reveal, 2500);
    } else {
      const img = new Image();
      img.alt = '';
      img.decoding = 'async';
      const still = prefs.reduceMotion || (cycling(kind) && cycleSecs(kind) < 3);
      img.className = still ? 'still' : 'kb kb' + (1 + Math.floor(Math.random() * 4));
      img.onload = reveal;
      img.onerror = reveal;
      img.src = src.url;
      next.appendChild(img);
    }
  }

  function neighbour(kind, step) {
    const list = sceneList(kind);
    const i = Math.max(0, list.findIndex(b => b.id === (sceneItem(kind) || {}).id));
    return list[(i + step) % list.length];
  }

  // The timer starts once a scene is on screen, so a slow load never stacks changes up.
  function scheduleCycle() {
    clearTimeout(BG.timer);
    const kind = mediaKind();
    if (!kind || !cycling(kind) || document.hidden) return;
    BG.timer = setTimeout(() => stepScene(kind), cycleSecs(kind) * 1000);
  }

  function stepScene(kind) {
    if (mediaKind() !== kind || !cycling(kind)) return;
    const it = neighbour(kind, 1);
    prefs.scene[kind] = it.id;
    persist();
    showBackground(it, kind);
    if (openSheetEl && openSheetEl.id === 'sheetScene' && (S.sceneTab === kind || S.sceneTab === 'word')) {
      const key = S.sceneTab === 'word' ? `word:${kind}:${it.id}` : `${kind}:${it.id}`;
      $$('#sceneGrid .tile').forEach(t => {
        const on = t.dataset.scene === key;
        t.classList.toggle('on', on);
        t.setAttribute('aria-pressed', String(on));
      });
    }
  }

  function preloadAhead(kind) {
    for (const step of [1, 2]) {
      const src = bgSource(neighbour(kind, step), kind);
      if (!src) continue;
      if (src.video) pooledVideo(src); else preloadImage(src.url);
    }
  }

  function rotateScene() {
    const kind = mediaKind();
    if (!kind || cycling(kind)) return;
    const list = sceneList(kind);
    if (list.length < 2) return;
    prefs.scene[kind] = neighbour(kind, 1).id;
    persist();
    applyScene();
  }

  // Pause background videos and the cycle timer while hidden or on the Page scene; resume them after.
  function bgActive(on) {
    const kind = mediaKind();
    if (!on || !kind) {
      for (const v of $$('#bg video')) v.pause();
      clearTimeout(BG.timer);
      return;
    }
    const v = $('.bg-layer.on video');
    if (v && kind === 'video') { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
    scheduleCycle();
  }

  // --------------------------------------------------------------- sheets
  let openSheetEl = null, lastFocus = null;

  // `swap` replaces the open sheet in place (Settings and its pickers): no slide, and focus later goes back
  // to whatever opened the first sheet.
  function openSheet(id, swap) {
    const el = $('#' + id);
    if (swap && openSheetEl && openSheetEl !== el) {
      openSheetEl.classList.remove('open');
      openSheetEl.hidden = true;
      el.classList.add('dragging');  // no transition while it appears
    } else {
      if (openSheetEl) closeSheet(true);
      lastFocus = document.activeElement;
    }
    el.hidden = false;
    void el.offsetWidth;
    el.classList.add('open');
    $('#backdrop').classList.add('on');
    openSheetEl = el;
    el.scrollTop = 0;
    if (el.classList.contains('dragging')) { void el.offsetWidth; el.classList.remove('dragging'); }
  }

  function closeSheet(instant) {
    const el = openSheetEl;
    if (!el) return;
    openSheetEl = null;
    el.classList.remove('open');
    $('#backdrop').classList.remove('on');
    const hide = () => { if (!el.classList.contains('open')) el.hidden = true; };
    if (instant) hide(); else setTimeout(hide, 360);
    if (lastFocus && lastFocus.focus && !instant) lastFocus.focus({ preventScroll: true });
  }

  // Books
  function openBooks() {
    if (!S.version) return;
    S.bookTab = S.chapter ? S.chapter.book.testament : 'nt';
    S.openBook = S.chapter ? S.chapter.book.usfm : null;
    $('#bookSearch').value = '';
    renderBooks();
    renderContinue();
    openSheet('sheetBooks');
    requestAnimationFrame(() => { const row = $('#bookList .book-row.open'); if (row) row.scrollIntoView({ block: 'center' }); });
  }

  function renderBooks() {
    const ver = S.version;
    if (!ver) return;
    const q = $('#bookSearch').value.trim().toLowerCase();
    $('#testamentSeg').hidden = !!q;
    $$('#testamentSeg button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.t === S.bookTab)));
    const books = ver.books.filter(b => b.chapters.length && (q
      ? b.name.toLowerCase().includes(q) || b.usfm.toLowerCase().startsWith(q) || (b.long || '').toLowerCase().includes(q)
      : b.testament === S.bookTab));
    const cur = S.chapter;
    let html = '';
    for (const b of books) {
      const open = S.openBook === b.usfm || (q && books.length === 1);
      const n = b.chapters.length;
      html += `<button class="book-row${open ? ' open' : ''}" type="button" data-book="${esc(b.usfm)}" aria-expanded="${open}"><span>${esc(b.name)}</span><small>${n} ${n === 1 ? 'chapter' : 'chapters'}</small></button>`;
      if (open) {
        html += '<div class="ch-grid">' + b.chapters.map(c => {
          const u = `${b.usfm}.${c}`, isCur = cur && cur.usfm === u, isDone = done.has(`${S.versionId}:${u}`);
          return `<button type="button" data-ch="${esc(u)}" class="${isCur ? 'cur' : ''}${isDone ? ' done' : ''}"${isCur ? ' aria-current="true"' : ''} aria-label="${esc(b.name)} ${esc(c)}">${esc(c)}</button>`;
        }).join('') + '</div>';
      }
    }
    if (!books.length) html = `<p class="tiles-empty">No books match “${esc(q)}”.</p>`;
    $('#bookList').innerHTML = html;
  }

  function renderContinue() {
    const r = resume, card = $('#continueCard');
    const same = r && S.chapter && r.usfm === S.chapter.usfm && r.versionId === S.versionId;
    card.hidden = !r || !r.label || same;
    if (!card.hidden) $('#continueLabel').textContent = r.label;
  }

  // Sound
  const MOOD_LABELS = {
    'soft-piano': 'Soft piano', 'slowed-piano': 'Slowed piano + reverb', 'ambient-pad': 'Ambient pads', 'dark-ambient': 'Night ambient',
    'gentle-strings': 'Gentle strings', hymn: 'Hymn', vintage: 'Vintage record', piano: 'Piano', ambient: 'Ambient', slowed: 'Slowed',
    'relaxing-piano': 'Relaxing piano', rain: 'Rain', thunder: 'Thunderstorm', birds: 'Birdsong', ocean: 'Ocean waves',
    stream: 'Stream', forest: 'Forest', night: 'Night', waterfall: 'Waterfall',
  };
  const MOOD_COLORS = {
    'soft-piano': '#3B3426', piano: '#3B3426', 'slowed-piano': '#2E3440', 'ambient-pad': '#26353A', ambient: '#26353A',
    'dark-ambient': '#2B2533', 'gentle-strings': '#2F2A3A', hymn: '#33302A', vintage: '#3A2E26', slowed: '#2C2F3B',
    'relaxing-piano': '#3A3226', rain: '#26303A', thunder: '#272A37', birds: '#2B3826', ocean: '#22333F', stream: '#22363A',
    forest: '#273524', night: '#22222F', waterfall: '#24373C',
  };
  const moodLabel = m => MOOD_LABELS[m] || (m ? m.charAt(0).toUpperCase() + m.slice(1).replace(/-/g, ' ') : '');

  // Music and Nature sounds are two tabs over the track list; the panel opens on the tab of the track playing.
  function openSound() {
    const tr = currentTrack();
    if (tr) S.soundTab = tr.group === 'nature' ? 'nature' : 'music';
    renderSound();
    openSheet('sheetSound');
  }

  function renderSound() {
    const nv = Math.round(prefs.narration * 100), mv = Math.round(prefs.music.volume * 100);
    $('#narrVol').value = nv; $('#narrVal').textContent = nv + '%';
    $('#musicVol').value = mv;
    $('#musicVal').textContent = mv + '%';
    $('#narrVol').closest('.slider').hidden = isIOS;
    $('.sliders').style.gridTemplateColumns = isIOS ? '1fr' : '';
    $('#duck').checked = prefs.music.duck;
    renderTrackList();
  }

  const trackIcon = t => (t.group === 'nature' ? '#i-leaf' : '#i-music');

  function renderTrackList() {
    const sel = prefs.music.id || null;
    const row = t => {
      const on = sel === (t.id || null);
      const sub = t.id ? [moodLabel(t.mood), t.artist].filter(Boolean).join(' · ') : t.artist;
      const bg = t.id ? (MOOD_COLORS[t.mood] || '#2E2A22') : 'rgba(255,255,255,.08)';
      return `<button class="track${on ? ' on' : ''}" type="button" role="radio" aria-checked="${on}" data-track="${esc(t.id || '')}">` +
        `<span class="track-art" style="background:${bg}"><svg class="ic" aria-hidden="true"><use href="${on && t.id && musicOn ? '#i-eq' : trackIcon(t)}"/></svg></span>` +
        `<span class="track-text"><b>${esc(t.title)}</b><small>${esc(sub || '')}</small></span>` +
        `<svg class="ic tick" aria-hidden="true"><use href="#i-check"/></svg></button>`;
    };
    const hasNature = S.media.music.some(t => t.group === 'nature');
    const tab = hasNature && S.soundTab === 'nature' ? 'nature' : 'music';
    $('#soundSeg').hidden = !hasNature;
    $$('#soundSeg [data-g]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.g === tab)));
    const cur = currentTrack();
    $('#musicLbl').textContent = cur && cur.group === 'nature' ? 'Nature sounds' : 'Music';
    let html = row({ id: null, group: tab, title: tab === 'nature' ? 'No nature sounds' : 'No music', artist: 'Just the reading' });
    html += S.media.music.filter(t => (t.group || 'music') === tab).map(row).join('');
    $('#trackList').innerHTML = html;
    const tr = currentTrack();
    $('#trackCredit').innerHTML = tr ? creditHTML(tr) : '';
  }

  function renderTrackArt() {
    const b = $(`#trackList .track.on .track-art use`), tr = currentTrack();
    if (b && tr) b.setAttribute('href', musicOn ? '#i-eq' : trackIcon(tr));
    updateMini();
  }

  // Scene
  function openScene() { S.sceneTab = effectiveKind(); renderScene(); openSheet('sheetScene'); }

  function renderScene() {
    const tab = S.sceneTab;
    $$('#kindSeg button').forEach(b => b.setAttribute('aria-selected', String(b.dataset.k === tab)));
    const check = '<span class="tile-check"><svg class="ic" aria-hidden="true"><use href="#i-check"/></svg></span>';
    const mediaTile = (k, b, on, key) => {
      const thumb = k === 'video' ? (b.files.poster || b.files.portrait) : b.files.portrait;
      return `<button class="tile${on ? ' on' : ''}" type="button" data-scene="${esc(key)}" aria-label="${esc(b.title || shortName(b))}" aria-pressed="${on}">` +
        `<img src="/static/${esc(thumb)}" alt="" loading="lazy" decoding="async">` +
        (k === 'video' ? '<span class="tile-badge"><svg class="ic" style="width:8px;height:8px" aria-hidden="true"><use href="#i-play"/></svg>VIDEO</span>' : '') +
        `<span class="tile-lbl">${esc(shortName(b))}</span>${check}</button>`;
    };
    let html;
    if (tab === 'page') {
      html = PAGE_STYLES.map(p => {
        const on = effectiveKind() === 'page' && prefs.scene.page === p.id;
        return `<button class="tile${on ? ' on' : ''}" type="button" data-scene="page:${p.id}" aria-label="${p.title} paper" aria-pressed="${on}">` +
          `<span class="tile-paper tp-${p.id}"><i style="top:26px"></i><i style="top:40px;right:30px"></i><i class="h" style="top:54px"></i><i style="top:72px"></i><i style="top:86px;right:40px"></i></span>` +
          `<span class="tile-lbl dark">${p.title}</span>${check}</button>`;
      }).join('');
    } else if (tab === 'word') {
      // Black or White first, then every video and photo; each tile shows the focus letter.
      const word = effectiveKind() === 'word', media = mediaKind();
      const plain = (bg, title) => {
        const on = word && !media && (prefs.word.bg === 'white' ? 'white' : 'black') === bg;
        return `<button class="tile${on ? ' on' : ''}" type="button" data-scene="word:${bg}" aria-label="${title} background" aria-pressed="${on}">` +
          `<span class="tile-plain tpl-${bg}">W<i>o</i>rd</span><span class="tile-lbl${bg === 'white' ? ' dark' : ''}">${title}</span>${check}</button>`;
      };
      html = plain('black', 'Black') + plain('white', 'White') + ['video', 'photo'].map(k => sceneList(k).map(b =>
        mediaTile(k, b, word && media === k && (sceneItem(k) || {}).id === b.id, `word:${k}:${b.id}`)).join('')).join('');
    } else {
      const list = sceneList(tab);
      const curId = effectiveKind() === tab ? (sceneItem(tab) || {}).id : null;
      html = list.length ? list.map(b => mediaTile(tab, b, b.id === curId, `${tab}:${b.id}`)).join('')
        : `<p class="tiles-empty">${tab === 'video' ? 'No video scenes yet.' : 'No photos yet.'}</p>`;
    }
    $('#sceneGrid').innerHTML = html;
    $('#sceneGridLbl').hidden = tab !== 'word';
    $$('#sceneOpts [data-for]').forEach(row => { row.hidden = !row.dataset.for.split(' ').includes(tab); });
    $('#optCamera').checked = !!prefs.scene.camera;
    $('#optRotate').checked = !!prefs.scene.rotate;
    $('#optSaveData').checked = !!prefs.scene.saveData;
    $('#optNoHl').checked = !!prefs.scene.hideHighlight;
    $('#optSilent').checked = !!prefs.word.silent;
    $('#optFocus').checked = !!prefs.word.focus;
    $('#wpm').value = String(srWpm());
    $('#wpmVal').textContent = String(srWpm());
    if (tab === 'word') $('#wpmRow').hidden = !prefs.word.silent;
    if (tab === 'photo' || tab === 'video') {
      const on = !!prefs.scene.cycle[tab];
      $('#optCycle').checked = on;
      $('#cycleTitle').textContent = tab === 'video' ? 'Cycle through videos' : 'Cycle through photos';
      $('#cycleRow').hidden = !on;
      $('#rotateRow').hidden = on;
      showCycleValue(cycleSecs(tab), true);
    }
    const shown = tab === 'word' ? (effectiveKind() === 'word' ? mediaKind() : null) : effectiveKind() === tab ? tab : null;
    const it = shown && shown !== 'page' && !cycling(shown) ? sceneItem(shown) : null;
    $('#sceneCredit').innerHTML = it ? creditHTML(it) : '';
  }

  function showCycleValue(secs, moveSlider) {
    let i = CYCLE_STEPS.findIndex(s => s >= secs - 1e-6);
    if (i < 0) i = CYCLE_STEPS.length - 1;
    const input = $('#cycleEvery');
    if (moveSlider) input.value = String(i);
    input.setAttribute('aria-valuetext', `${CYCLE_STEPS[i]} seconds`);
    $('#cycleVal').textContent = fmtSecs(CYCLE_STEPS[i]);
  }

  // More
  // Languages: the most used first, then every language bible.com has. Arabic opens on AVD (Van Dyck).
  const POPULAR_LANGS = ['eng', 'arb', 'spa', 'fra', 'por', 'deu', 'ita', 'rus', 'ukr', 'pol', 'nld', 'ron', 'hun', 'ell', 'tur',
    'heb', 'pes', 'urd', 'hin', 'ben', 'tam', 'tel', 'mar', 'kor', 'jpn', 'zho_tw', 'zho_cn', 'cmn', 'vie', 'tha', 'ind', 'msa',
    'fil', 'tgl', 'swh', 'swa', 'amh', 'hau', 'yor', 'ibo', 'zul', 'afr'];
  const PREFERRED_VERSION = { arb: 13 };  // English goes back to the app's own default (NIVUK), see changeLanguage
  const curLang = () => (S.version && S.version.lang) || 'eng';

  async function loadVersions(lang) {
    if (S.versions && S.versions.length && S.versionsLang === lang) return S.versions;  // (an empty list is asked for again)
    let list = [];
    try { list = (await getJSON(`/api/versions?lang=${encodeURIComponent(lang)}`)).versions || []; } catch (e) { list = []; }
    S.versions = list;
    S.versionsLang = lang;
    return list;
  }

  // The full language list (about 2,500) is fetched the first time Settings or the picker needs it.
  function loadLanguages() {
    if (S.languages && S.languages.length) return Promise.resolve(S.languages);
    if (!S.langJob) {
      S.langJob = getJSON('/api/languages')
        .then(r => { S.languages = r.languages || []; }, () => { S.languages = S.languages || []; })
        .then(() => { S.langJob = null; return S.languages; });
    }
    return S.langJob;
  }

  async function openMore(swap) {
    renderMore();
    openSheet('sheetMore', swap === true);
    await Promise.all([loadVersions(curLang()), loadLanguages()]);
    renderMore();
  }

  // Language and version pickers. Search ignores case, accents and Arabic vowel marks, and matches English
  // names, native names and codes ("arabic", "العربية", "arb"); every word typed has to match somewhere.
  const fold = s => String(s || '').normalize('NFD')
    .replace(/[̀-ًͯ-ٰٟۖ-ۭـ]/g, '').replace(/ٱ/g, 'ا').toLowerCase();
  const popRank = tag => { const i = POPULAR_LANGS.indexOf(tag); return i < 0 ? POPULAR_LANGS.length : i; };
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const nativeName = l => (l.local && fold(l.local) !== fold(l.name) ? l.local : '');
  const langLabelHTML = l => (nativeName(l) ? `<bdi>${esc(nativeName(l))}</bdi> · ${esc(l.name)}` : esc(l.name));
  const verLabelHTML = v => `<bdi>${esc(v.abbreviation)}</bdi> · <bdi>${esc(v.title)}</bdi>`;
  let pickKind = 'lang';

  function langInfo(tag) {
    return (S.languages || []).find(l => l.tag === tag)
      || (tag === 'arb' ? { tag, name: 'Arabic', local: 'العربية' } : { tag, name: tag === 'eng' ? 'English' : tag, local: '' });
  }

  function pickerVersions() {
    const vs = S.versions && S.versionsLang === curLang() ? S.versions.slice() : [];
    if (S.version && !vs.some(v => v.id === S.versionId)) {
      vs.unshift({ id: S.version.id, abbreviation: S.version.abbreviation, title: S.version.title, audioCount: S.version.audio ? 1 : 0 });
    }
    return vs;
  }

  // Whole-name and start-of-name matches first, then start-of-word, then anywhere; ties keep `rank` order.
  function searchList(items, q, keysOf, rank) {
    const words = q.split(/\s+/).filter(Boolean), hits = [];
    for (const it of items) {
      const keys = it._keys || (it._keys = keysOf(it).filter(Boolean).map(fold));
      const hay = keys.join(' ');
      if (!words.every(w => hay.includes(w))) continue;
      const score = keys.includes(q) ? 0 : keys.some(k => k.startsWith(q)) ? 1
        : words.every(w => hay.split(/[^\p{L}\p{N}]+/u).some(x => x.startsWith(w))) ? 2 : 3;
      hits.push({ it, score, rank: rank(it) });
    }
    return hits.sort((a, b) => a.score - b.score || a.rank - b.rank).map(h => h.it);
  }

  function langRow(l, cur) {
    const on = l.tag === cur, native = nativeName(l);
    return `<button class="pick-row${on ? ' on' : ''}" type="button" role="option" aria-selected="${on}" data-lang="${esc(l.tag)}">` +
      `<span class="pick-text"><b dir="auto">${esc(native || l.name)}</b><small>${native ? `${esc(l.name)} · ` : ''}${plural(l.count || 1, 'version')}</small></span>` +
      `${l.audio ? '<span class="pick-tag">Audio</span>' : ''}<svg class="ic tick" aria-hidden="true"><use href="#i-check"/></svg></button>`;
  }

  function verRow(v) {
    const on = v.id === S.versionId;
    return `<button class="pick-row${on ? ' on' : ''}" type="button" role="option" aria-selected="${on}" data-ver="${v.id}">` +
      `<span class="pick-text"><b dir="auto">${esc(v.abbreviation)}</b><small dir="auto">${esc(v.title)}</small></span>` +
      `${v.audioCount ? '<span class="pick-tag">Audio</span>' : ''}<svg class="ic tick" aria-hidden="true"><use href="#i-check"/></svg></button>`;
  }

  // The list is drawn a page at a time: the first rows at once, more as it is scrolled near its end. Drawing all
  // 2,500 languages at once froze slower phones for up to a minute the first time (each language's own script
  // needs its font found and loaded), with the audio playing on and nothing on the screen answering.
  const PICK_FIRST = 100, PICK_PAGE = 80;
  let pickItems = [], pickShown = 0;

  function morePickRows(n) {
    if (pickShown >= pickItems.length) return;
    const end = Math.min(pickItems.length, pickShown + n);
    $('#pickList').insertAdjacentHTML('beforeend', pickItems.slice(pickShown, end).join(''));
    pickShown = end;
  }

  function renderPicker() {
    const raw = $('#pickSearch').value.trim(), q = fold(raw);
    const group = (title, rows) => (rows.length ? [`<h3 class="track-group">${title}</h3>`, ...rows] : []);
    const none = what => `<p class="pick-empty">No ${what} match “${esc(raw)}”.</p>`;
    let items;
    if (pickKind === 'lang') {
      const langs = S.languages, cur = curLang();
      if (!langs || (!langs.length && S.langJob)) items = ['<p class="pick-empty">Loading languages…</p>'];
      else if (!langs.length) items = ['<p class="pick-empty">The language list can’t be loaded right now.</p>'];
      else if (!q) {
        // (the current language first when it isn't a popular one, so it shows ticked without drawing the list down to it)
        const tags = POPULAR_LANGS.includes(cur) ? POPULAR_LANGS : [cur, ...POPULAR_LANGS];
        const popular = tags.map(t => langs.find(l => l.tag === t)).filter(Boolean);
        items = [...group('Popular', popular.map(l => langRow(l, cur))),
                 ...group(`All languages · ${langs.length.toLocaleString()}`, langs.map(l => langRow(l, cur)))];
      } else {
        const hits = searchList(langs, q, l => [l.name, l.local, l.tag], l => popRank(l.tag));
        items = hits.length ? hits.map(l => langRow(l, cur)) : [none('languages')];
      }
    } else {
      const vs = pickerVersions(), loading = !(S.versions && S.versionsLang === curLang());
      if (!q) {
        const audio = vs.filter(v => v.audioCount), text = vs.filter(v => !v.audioCount);
        items = [...group(`With audio · ${audio.length}`, audio.map(verRow)), ...group(`Text only · ${text.length}`, text.map(verRow))];
        if (loading) items.push('<p class="pick-empty">Loading versions…</p>');
      } else {
        const hits = searchList(vs, q, v => [v.abbreviation, v.title], v => (v.audioCount ? 0 : 1));
        items = hits.length ? hits.map(verRow) : [none('versions')];
      }
    }
    pickItems = items;
    pickShown = 0;
    $('#pickList').innerHTML = '';
    morePickRows(PICK_FIRST);
  }

  function openPicker(kind) {
    pickKind = kind;
    const input = $('#pickSearch');
    $('#pickTitle').textContent = kind === 'lang' ? 'Language' : 'Bible version';
    input.value = '';
    input.placeholder = kind === 'lang' ? 'Search languages, e.g. Arabic' : `Search ${langInfo(curLang()).name} versions`;
    renderPicker();
    openSheet('sheetPick', true);
    const showCurrent = () => { const on = $('#pickList .pick-row.on'); if (on) on.scrollIntoView({ block: 'center' }); };
    requestAnimationFrame(showCurrent);
    if (matchMedia('(hover: hover) and (pointer: fine)').matches) input.focus({ preventScroll: true });
    const ready = kind === 'lang' ? !!(S.languages && S.languages.length) : !!(S.versions && S.versionsLang === curLang());
    if (!ready) {
      (kind === 'lang' ? loadLanguages() : loadVersions(curLang())).then(() => {
        if (pickKind !== kind || openSheetEl !== $('#sheetPick')) return;
        renderPicker();
        if (!input.value.trim()) requestAnimationFrame(showCurrent);
      });
    }
  }

  // A choice goes back to Settings, which shows it straight away while the new version loads.
  function pickFrom(row) {
    const tag = row.dataset.lang, vid = Number(row.dataset.ver);
    if (tag && tag !== curLang()) S.pendingPick = { lang: tag };
    else if (vid && vid !== S.versionId) S.pendingPick = { ver: vid, row: pickerVersions().find(v => v.id === vid) };
    openMore(true);
    if (!S.pendingPick) return;
    const done = () => { S.pendingPick = null; renderMore(); };
    (tag ? changeLanguage(tag) : changeVersion(vid)).then(done, done);
  }

  const preferredVersion = tag => (tag === 'eng' ? S.cfg.defaultVersion : PREFERRED_VERSION[tag]);

  // The version a language opens on: the app's choice (NIVUK, AVD), else bible.com's default for it, else its
  // first version with audio. Null when the language's versions can't be loaded.
  async function versionForLang(tag) {
    const list = await loadVersions(tag);
    if (!list.length) return null;
    const ids = new Set(list.map(v => v.id));
    let lang = (S.languages || []).find(l => l.tag === tag);
    if (!lang && !ids.has(preferredVersion(tag))) lang = (await loadLanguages()).find(l => l.tag === tag);
    return [preferredVersion(tag), lang && lang.version].find(id => id && ids.has(id))
      || (list.find(v => v.audioCount) || list[0]).id;
  }

  async function changeLanguage(tag) {
    if (!tag || tag === curLang()) return;
    const pick = await versionForLang(tag);
    if (!pick) { toast("That language can't be loaded right now"); renderMore(); return; }
    await changeVersion(pick);
  }

  const leadLabel = s => (s > 0 ? `${s} s` : 'As spoken');

  function renderMore() {
    const pend = S.pendingPick;
    $('#langVal').innerHTML = langLabelHTML(langInfo(pend && pend.lang ? pend.lang : curLang()));
    const ver = pend ? pend.row : S.version;
    if (pend && !ver) $('#verVal').textContent = 'Loading…';
    else $('#verVal').innerHTML = ver ? verLabelHTML(ver) : '';
    const recs = (S.chapter && S.chapter.recordings) || [];
    $('#recField').hidden = recs.length < 2;
    const curRec = S.chapter && S.chapter.audio ? S.chapter.audio.recordingId : null;
    $('#recSel').innerHTML = recs.map(r => `<option value="${r.id}"${r.id === curRec ? ' selected' : ''}>${esc(shortRec(r.title))}</option>`).join('');
    $('#txtVal').textContent = Math.round(prefs.textSize * 100) + '%';
    $('#leadSel').value = prefs.lead;
    $('#leadVal').textContent = leadLabel(prefs.lead);
    $$('#themeSeg button').forEach(b => b.classList.toggle('on', b.dataset.theme === prefs.theme));
    $('#autoNext').checked = prefs.autoNext;
    $('#reduceMotion').checked = prefs.reduceMotion;
    renderCredits();
  }

  function creditHTML(it) {
    const parts = [];
    if (it.attribution) parts.push(esc(it.attribution));
    if (it.license) parts.push(httpUrl(it.license_url) ? `<a href="${esc(it.license_url)}" target="_blank" rel="noopener">${esc(it.license)}</a>` : esc(it.license));
    if (httpUrl(it.source_url)) parts.push(`<a href="${esc(it.source_url)}" target="_blank" rel="noopener">source</a>`);
    return parts.join(' · ');
  }

  function renderCredits() {
    const ch = S.chapter;
    let html = '';
    if (ch) {
      html += `<h3>Bible text and audio</h3><p>${esc(ch.copyright || '')}</p>`;
      if (ch.audio) html += `<p>Audio: ${esc(ch.audio.title)}. Text, audio and verse timings are provided by bible.com (YouVersion).</p>`;
    }
    if (S.media.music.length) html += '<h3>Music and nature sounds</h3>' + S.media.music.map(t => `<p><b>${esc(t.title)}</b>${t.artist ? ' · ' + esc(t.artist) : ''}. ${creditHTML(t)}</p>`).join('');
    if (S.media.backgrounds.length) html += '<h3>Photos and video</h3>' + S.media.backgrounds.map(b => `<p>${esc(b.title || shortName(b))}: ${creditHTML(b)}</p>`).join('');
    $('#credits').innerHTML = html;
  }

  async function changeVersion(vid, usfm) {
    if (!vid || (vid === S.versionId && !usfm)) return;
    let ver;
    try { ver = await getJSON(`/api/version/${vid}`); } catch (e) { toast("That version can't be loaded right now"); renderMore(); return; }
    const want = usfm || (S.chapter && S.chapter.usfm);
    const has = want && ver.books.some(b => b.usfm === want.split('.')[0] && b.chapters.includes(want.split('.')[1]));
    const target = has ? want : `${(ver.books.find(b => b.chapters.length) || ver.books[0]).usfm}.1`;
    const vNum = S.timeline[S.idx] ? S.timeline[S.idx].n.split('–')[0] : null;
    S.version = ver;
    S.versionId = vid;
    S.recordingId = vid === S.cfg.defaultVersion ? S.cfg.defaultRecording : null;
    const ok = await loadChapter(target, { autoplay: isPlaying(), startVerse: has && target === want ? vNum : null });
    if (ok) toast(`Now reading ${ver.abbreviation}`);
    renderMore();
  }

  // ----------------------------------------------------------- mode, prefs
  function setMode(mode) {
    if (mode === 'read' && SR.on) pause();
    prefs.mode = mode;
    persist();
    app.classList.toggle('mode-read', mode === 'read');
    app.classList.toggle('mode-listen', mode !== 'read');
    app.classList.remove('chrome-off', 'controls-open');
    $('#readIcon').setAttribute('href', mode === 'read' ? '#i-headphones' : '#i-book');
    $('#readBtn').setAttribute('aria-label', mode === 'read' ? 'Open the player' : 'Read the whole chapter');
    if (mode === 'read') requestAnimationFrame(() => { if (curRead[0]) scrollReaderTo(curRead[0], true); });
    else { S.phrase = null; S.camReady = false; requestAnimationFrame(tickOnceOrManual); }
    scrubMode();
  }

  function applyPrefs() {
    narr.volume = clamp(prefs.narration, 0, 1);
    document.documentElement.style.setProperty('--read-scale', String(prefs.textSize));
    $('#reader').className = 'reader ' + (prefs.theme === 'paper' ? 'paper' : 'night');
    app.classList.toggle('theme-paper', prefs.theme === 'paper');
    app.classList.toggle('with-panel', !!prefs.panel);
    app.classList.toggle('rm', !!prefs.reduceMotion);
    $('#panelBtn').setAttribute('aria-pressed', String(!!prefs.panel));
    $('#vhint').classList.toggle('gone', !!prefs.hintSeen);
    updateSpeed();
    setMode(prefs.mode === 'read' ? 'read' : 'listen');
  }

  // In the reader, the mini player opens into the full controls (music, scene, speed) in place,
  // instead of switching to the listening view.
  function setControls(open) {
    if (open && prefs.mode !== 'read') return;
    const was = app.classList.contains('controls-open');
    app.classList.toggle('controls-open', !!open);
    if (open && !was) {
      S.lastSec = -1;
      tickOnce();
      if (document.activeElement && document.activeElement.closest('#mini')) $('#playBtn').focus({ preventScroll: true });
    } else if (!open && was && document.activeElement && document.activeElement.closest('#player')) {
      $('#miniOpen').focus({ preventScroll: true });
    }
  }

  // Drag a sheet (or the reader's controls) down by its handle to close it. On a phone, pulling the
  // content down from the top does the same. Moves are taken over so the page behind never drags.
  function bindDragClose(el, { handle, body, enabled, close, backdrop }) {
    let mode = 0, viaPointer = false, pid = null, y0 = 0, last = 0, lastT = 0, vel = 0;
    const begin = (y, t) => { mode = 2; y0 = last = y; lastT = t; vel = 0; el.classList.add('dragging'); };
    const move = (y, t) => {
      const d = Math.max(0, y - y0);
      el.style.transform = `translate3d(0, ${d}px, 0)`;
      if (backdrop) backdrop.style.opacity = String(clamp(1 - d / (el.offsetHeight || 1), 0, 1));
      vel = 0.7 * ((y - last) / Math.max(8, t - lastT)) + 0.3 * vel;
      last = y; lastT = t;
    };
    const finish = () => {
      if (mode !== 2) { mode = 0; return; }
      mode = 0;
      const d = Math.max(0, last - y0), h = el.offsetHeight || 1;
      if (performance.now() - lastT > 120) vel = 0;  // held still before letting go: not a flick
      el.classList.remove('dragging');
      el.style.transform = '';
      if (backdrop) backdrop.style.opacity = '';
      if (d > Math.min(150, h * 0.3) || (vel > 0.45 && d > 30)) close();
    };
    el.addEventListener('pointerdown', e => {
      if (!enabled() || e.button > 0 || !e.target.closest(handle) || e.target.closest('button, input, select, a')) return;
      viaPointer = true;
      pid = e.pointerId;
      try { el.setPointerCapture(pid); } catch (err) { /* old browsers */ }
      begin(e.clientY, e.timeStamp);
    });
    el.addEventListener('pointermove', e => { if (viaPointer && e.pointerId === pid && mode === 2) move(e.clientY, e.timeStamp); });
    const pointerEnd = e => { if (!viaPointer || e.pointerId !== pid) return; viaPointer = false; finish(); };
    el.addEventListener('pointerup', pointerEnd);
    el.addEventListener('pointercancel', pointerEnd);
    let tracking = false, ty0 = 0;
    el.addEventListener('touchstart', e => {
      tracking = false;
      // (not from a row that scrolls sideways, like the picture's backgrounds)
      if (!body || !enabled() || e.touches.length !== 1 || e.target.closest(handle) || e.target.closest('input, select, textarea, [data-noclose]')) return;
      tracking = true;
      ty0 = e.touches[0].clientY;
    }, { passive: true });
    el.addEventListener('touchmove', e => {
      if (viaPointer) { if (e.cancelable) e.preventDefault(); return; }
      if (!tracking && mode !== 2) return;
      const y = e.touches[0].clientY;
      if (mode !== 2) {
        const dy = y - ty0;
        if (dy > 4 && el.scrollTop <= 0) { tracking = false; begin(y, e.timeStamp); }
        else { if (Math.abs(dy) > 4) tracking = false; return; }
      }
      if (e.cancelable) e.preventDefault();
      move(y, e.timeStamp);
    }, { passive: false });
    const touchEnd = () => { tracking = false; if (!viaPointer) finish(); };
    el.addEventListener('touchend', touchEnd);
    el.addEventListener('touchcancel', touchEnd);
  }

  function hideHint() {
    if (prefs.hintSeen) return;
    prefs.hintSeen = true;
    persist();
    $('#vhint').classList.add('gone');
  }

  // ---------------------------------------------------- resume & session
  function maybeSave(force) {
    if (!S.chapter || !S.played || !hasAudio()) return;
    const now = Date.now();
    if (!force && now - S.lastSave < 5000) return;
    S.lastSave = now;
    const t = narr.currentTime, v = S.timeline[S.idx], d = duration();
    resume = {
      versionId: S.versionId, recordingId: S.recordingId, usfm: S.chapter.usfm, t: Math.round(t * 10) / 10,
      label: `${S.chapter.reference}${v ? ':' + v.n : ''} · ${fmt(t)} of ${fmt(d)}`,
    };
    if (d && t / d > 0.9) done.add(`${S.versionId}:${S.chapter.usfm}`);
    persist();
  }

  function markDone() { if (S.chapter) { done.add(`${S.versionId}:${S.chapter.usfm}`); persist(); } }

  function updateMediaSession() {
    if (!('mediaSession' in navigator) || !S.chapter || typeof MediaMetadata === 'undefined') return;
    const ch = S.chapter, mk = mediaKind(), it = mk ? sceneItem(mk) : null;
    const art = it ? [{ src: '/static/' + ((it.files || {}).poster || (it.files || {}).portrait), sizes: '1080x1920', type: 'image/webp' }]
      : [{ src: '/static/icons/comfy-512.png?v=2', sizes: '512x512', type: 'image/png' }];
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: ch.reference,
        artist: ch.version.abbreviation + (ch.audio ? ' · ' + shortRec(ch.audio.title) : ''),
        album: 'Comfy Bible',
        artwork: art,
      });
    } catch (e) { /* unsupported */ }
  }

  let lastPos = 0;
  function updatePosition(t) {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    const now = Date.now();
    if (now - lastPos < 1000) return;
    lastPos = now;
    const d = duration();
    if (!d || !(t >= 0) || t > d) return;
    try { navigator.mediaSession.setPositionState({ duration: d, position: t, playbackRate: narr.playbackRate || 1 }); } catch (e) { /* ignore */ }
  }

  // Older links: #/JHN.3, #/13/JHN.3, #/JHN.3.16.
  function parseHash() {
    const m = /^#\/?(?:(\d+)\/)?([1-4A-Za-z][A-Za-z0-9]{2})\.(\d{1,3})(?:\.(\d{1,3}))?$/.exec(location.hash);
    return m ? { vid: m[1] ? Number(m[1]) : null, usfm: `${m[2].toUpperCase()}.${Number(m[3])}`, verse: m[4] ? Number(m[4]) : null } : null;
  }

  // The address names the language, version, narrator (recording) and chapter, and the verse once you're past
  // the first: /?lang=arb&version=13&recording=36&chapter=JHN.3&verse=16. A copied or shared link opens the same.
  const LANG_PARAM = /^[A-Za-z0-9_-]{2,16}$/;
  function parseAddress() {
    const q = new URLSearchParams(location.search);
    const m = /^([1-4A-Za-z][A-Za-z0-9]{2})\.(\d{1,3})(?:\.(\d{1,3}))?$/.exec(q.get('chapter') || '');
    const lang = LANG_PARAM.test(q.get('lang') || '') ? q.get('lang') : null;
    const vid = Number(q.get('version')) || null;
    if (!m && !lang && !vid) return parseHash();
    return { lang, vid, rec: Number(q.get('recording')) || null, usfm: m ? `${m[1].toUpperCase()}.${Number(m[2])}` : null,
             verse: (m && m[3] ? Number(m[3]) : Number(q.get('verse'))) || null };
  }

  const verseNo = v => v.n.split('–')[0];
  const lastNo = v => v.n.split('–').pop();
  // The verse a link names: the one on screen, unless it's the chapter's first (the link then starts at the top).
  const linkVerse = () => (S.idx > 0 && S.timeline[S.idx] ? verseNo(S.timeline[S.idx]) : null);

  function shareUrl(ch, verse) {
    const q = new URLSearchParams({ lang: (ch.version && ch.version.lang) || curLang(), version: String(S.versionId) });
    if (ch.audio) q.set('recording', String(ch.audio.recordingId));
    q.set('chapter', ch.usfm);
    if (verse) q.set('verse', String(verse));
    return `${location.origin}/?${q}`;
  }

  // Browsers share the page's canonical link rather than the address (Chrome on Android, Safari), so it follows
  // the address. A first visit to the bare address, still on the first chapter, keeps both bare: that's the
  // page search engines see.
  function showInAddress(ch) {
    if (S.bareStart && ch.usfm === 'JHN.1' && S.versionId === S.cfg.defaultVersion) return;
    S.bareStart = false;
    const url = shareUrl(ch, linkVerse());
    if (url === location.href) return;
    try { history.replaceState(null, '', url); } catch (e) { return; /* file:// */ }
    const canon = document.querySelector('link[rel=canonical]');
    if (canon) canon.href = url;
  }

  // The verse changes every few seconds while playing: the address catches up once it settles.
  let addressTimer = 0;
  function queueAddress() {
    clearTimeout(addressTimer);
    addressTimer = setTimeout(() => { if (S.chapter) showInAddress(S.chapter); }, 800);
  }

  // ----------------------------------------------------------------- share
  // The Share button: a picture of the verse on screen, drawn fresh on a canvas (the words with no highlight,
  // over the scene's photo, video frame, paper or plain colour), a link to the same verse, version and
  // narrator, or the verse's words to paste.
  const FORMATS = { story: [1080, 1920], square: [1080, 1080], wide: [1920, 1080] };
  const PLAIN_BGS = [{ id: 'black', title: 'Black' }, { id: 'white', title: 'White' }, { id: 'warm', title: 'Warm paper' },
                     { id: 'grey', title: 'Grey paper' }, { id: 'sepia', title: 'Sepia paper' }];
  const PALETTES = {
    media: { ink: '#F8F4EA', ref: 'rgba(248,244,234,.88)', num: '#F2D64B', brand: 'rgba(248,244,234,.82)', shadow: true },
    black: { ink: '#F6F2E9', ref: 'rgba(246,242,233,.62)', num: '#F2D64B', brand: 'rgba(246,242,233,.5)', glow: ['#24201B', '#070605'] },
    white: { ink: '#16130F', ref: 'rgba(22,19,15,.56)', num: '#C8402F', brand: 'rgba(22,19,15,.46)', glow: ['#FFFFFF', '#ECE8E0'] },
    warm: { ink: '#221F19', ref: '#6A6254', num: '#9A7424', brand: 'rgba(34,31,25,.55)', paper: ['#EFEADF', '#E5DECE', '#D2C9B4'] },
    grey: { ink: '#1D1D1C', ref: '#5E5D59', num: '#86692A', brand: 'rgba(29,29,28,.55)', paper: ['#E8E7E3', '#D4D2CC', '#A9A6A0'] },
    sepia: { ink: '#2B1F12', ref: '#6E5536', num: '#94601E', brand: 'rgba(43,31,18,.55)', paper: ['#F0E2C6', '#DFCAA3', '#B99F76'] },
  };
  const SERIF = '"EB Garamond", "Iowan Old Style", "Palatino Linotype", Georgia, serif';
  const NASKH = '"Noto Naskh Arabic", "Geeza Pro", "Traditional Arabic", serif';
  const SANS = 'Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  const SITE = 'bible.samehf.com';
  const SH = { from: 0, to: 0, bg: 'black', file: null, frame: null, job: 0, full: false, imgs: new Map(), stills: new Map() };
  const shareFormat = () => (FORMATS[prefs.share.format] ? prefs.share.format : innerHeight >= innerWidth ? 'story' : 'wide');
  const canShareFiles = () => {
    try { return !!(navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.png', { type: 'image/png' })] })); } catch (e) { return false; }
  };
  const canCopyImage = () => !!(navigator.clipboard && navigator.clipboard.write && window.ClipboardItem);

  // The verse on screen (the first one while the chapter's title shows).
  function shownVerse() {
    const i = SR.on ? SR.i : S.idx;
    return clamp(i >= 0 ? i : 0, 0, Math.max(0, S.timeline.length - 1));
  }

  function passageRef(from, to) {
    const a = S.timeline[from], b = S.timeline[to] || a;
    if (!a) return S.chapter.reference;
    const first = verseNo(a), last = lastNo(b);
    return `${S.chapter.reference}:${first}${last !== first ? '–' + last : ''}`;
  }

  const shareTitle = () => `${passageRef(SH.from, SH.to)} · ${S.chapter.version.abbreviation}`;
  const shareLinkUrl = () => shareUrl(S.chapter, SH.from > 0 && S.timeline[SH.from] ? verseNo(S.timeline[SH.from]) : null);

  // What the screen shows behind the words, as one of the picture's backgrounds.
  function sceneBg() {
    if (prefs.mode === 'read') return prefs.theme === 'paper' ? 'warm' : 'black';
    const kind = effectiveKind(), media = mediaKind();
    if (kind === 'page') return PALETTES[prefs.scene.page] ? prefs.scene.page : 'warm';
    if (media) { const it = sceneItem(media); if (it) return `${media}:${it.id}`; }
    return kind === 'word' && prefs.word.bg === 'white' ? 'white' : 'black';
  }

  // The video's picture at the moment Share was pressed, so the picture shows what was on screen.
  function captureFrame() {
    SH.frame = null;
    const v = $('.bg-layer.on video');
    if (mediaKind() !== 'video' || !v || v.readyState < 2 || !v.videoWidth) return;
    const c = document.createElement('canvas');
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    try { c.getContext('2d').drawImage(v, 0, 0); } catch (e) { return; }
    SH.frame = { id: (sceneItem('video') || {}).id, canvas: c };
  }

  function loadImg(url) {
    if (!SH.imgs.has(url)) {
      const job = new Promise((resolve, reject) => {
        const im = new Image();
        im.decoding = 'async';
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = url;
      });
      SH.imgs.set(url, job);
      job.catch(() => SH.imgs.delete(url));
    }
    return SH.imgs.get(url);
  }

  // A still from a video file: the landscape loop, for a wide picture (the posters are portrait).
  function videoStill(url) {
    if (SH.stills.has(url)) return SH.stills.get(url);
    const job = new Promise((resolve, reject) => {
      const v = document.createElement('video');
      let over = false, timer = 0;
      const finish = err => {
        if (over) return;
        over = true;
        clearTimeout(timer);
        if (err || !v.videoWidth) reject(err || new Error('no picture'));
        else {
          const c = document.createElement('canvas');
          c.width = v.videoWidth;
          c.height = v.videoHeight;
          c.getContext('2d').drawImage(v, 0, 0);
          resolve(c);
        }
        v.removeAttribute('src');
        v.load();
      };
      timer = setTimeout(() => finish(new Error('slow')), 8000);
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      v.setAttribute('muted', ''); v.setAttribute('playsinline', '');
      v.addEventListener('loadeddata', () => { v.pause(); v.currentTime = Math.min(1.5, (v.duration || 3) / 3); }, { once: true });
      v.addEventListener('seeked', () => finish(), { once: true });
      v.addEventListener('error', () => finish(new Error('video')), { once: true });
      v.src = url;
      const p = v.play();
      if (p && p.catch) p.catch(() => {});
    });
    SH.stills.set(url, job);
    job.catch(() => SH.stills.delete(url));
    return job;
  }

  // The picture behind the words for 'photo:<id>' or 'video:<id>' ({el, w, h}); null for a plain background.
  async function bgPicture(key, fmt) {
    const [kind, ...rest] = key.split(':');
    if (kind !== 'photo' && kind !== 'video') return null;
    const id = rest.join(':'), item = sceneList(kind).find(b => b.id === id);
    if (!item) return null;
    const f = item.files || {}, wide = fmt === 'wide';
    const pic = el => ({ el, w: el.naturalWidth || el.width, h: el.naturalHeight || el.height });
    if (kind === 'photo') return pic(await loadImg('/static/' + ((wide ? f.landscape : f.portrait) || f.portrait || f.landscape)));
    const fr = SH.frame && SH.frame.id === id ? SH.frame.canvas : null;
    if (fr && (fmt === 'square' || (wide ? fr.width > fr.height : fr.height >= fr.width))) return pic(fr);
    if (wide && f.landscape) { try { return pic(await videoStill('/static/' + f.landscape)); } catch (e) { /* the poster, below */ } }
    if (fr) return pic(fr);
    return f.poster ? pic(await loadImg('/static/' + f.poster)) : null;
  }

  // A radial gradient over the whole canvas: an ellipse with radii rx, ry around (cx, cy).
  function glow(ctx, W, H, cx, cy, rx, ry, stops) {
    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(1, ry / rx);
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
    for (const [at, c] of stops) g.addColorStop(at, c);
    ctx.fillStyle = g;
    ctx.fillRect(-cx, -cy * rx / ry, W, H * rx / ry);
    ctx.restore();
  }

  // Draws the picture: the background, then the reference and the words, centred, as large as fits, with the
  // lines evened out, and the app's name at the bottom. Says whether the words fit at all.
  function paintShare(canvas, o) {
    const ch = S.chapter, tl = S.timeline, [W, H] = FORMATS[o.format];
    const rtl = ch.version.dir === 'rtl', arabic = ch.version.code === 'ar';
    const pal = o.picture ? PALETTES.media : PALETTES[o.bg] || PALETTES.black;
    const u = Math.min(W, H) / 1080, story = o.format === 'story';
    const face = arabic ? NASKH : SERIF, LH = arabic ? 1.62 : 1.28;
    canvas.width = W;
    canvas.height = H;
    const ctx = canvas.getContext('2d');
    ctx.direction = rtl ? 'rtl' : 'ltr';
    ctx.textBaseline = 'middle';

    // The words, measured once at 100px (widths grow with the size). Several verses carry their numbers.
    const many = o.to > o.from, units = [], NUM_GAP = 0.16;
    const measure = (font, s) => { ctx.font = font; return ctx.measureText(s).width / 100; };
    const space = measure(`500 100px ${face}`, ' ');
    for (let i = o.from; i <= o.to; i++) {
      tl[i].words.forEach((w, j) => {
        const parts = [];
        if (many && j === 0) parts.push({ s: tl[i].n, num: true, w: measure(`600 46px ${SANS}`, tl[i].n) });
        parts.push({ s: w, w: measure(`500 100px ${face}`, w) });
        units.push({ parts, w: parts.reduce((a, p) => a + p.w, 0) + (parts.length - 1) * NUM_GAP });
      });
    }
    const breakLines = width => {
      const lines = [];
      let line = null;
      for (const un of units) {
        if (line && line.w + space + un.w <= width) { line.items.push(un); line.w += space + un.w; }
        else { line = { items: [un], w: un.w }; lines.push(line); }
      }
      return lines;
    };

    const maxW = o.format === 'wide' ? Math.min(W - 480 * u, 1320 * u) : W - 190 * u;
    const refPx = Math.round((arabic ? 34 : 30) * u);
    const top = H * (story ? 0.12 : 0.1), bottom = H - H * (o.brand ? (story ? 0.12 : 0.15) : 0.09);
    const widest = Math.max(...units.map(x => x.w));
    const minPx = Math.round(30 * u);
    let px = Math.round((story ? 102 : o.format === 'square' ? 92 : 88) * u), lines, blockH;
    for (;;) {
      lines = breakLines(maxW / px);
      blockH = refPx * 1.5 + px * 0.55 + lines.length * px * LH;
      if ((blockH <= bottom - top && widest * px <= maxW) || px <= minPx) break;
      px -= 2;
    }
    const overflow = blockH > bottom - top || widest * px > maxW;
    // Even lines: the narrowest width that still needs no more lines than that.
    let lo = widest, hi = maxW / px;
    while (hi - lo > 0.05) { const mid = (lo + hi) / 2; if (breakLines(mid).length <= lines.length) hi = mid; else lo = mid; }
    lines = breakLines(hi);
    const cy = (top + bottom) / 2 - (story ? H * 0.015 : 0), y0 = cy - blockH / 2;

    // Background.
    if (o.picture) {
      const p = o.picture, s = Math.max(W / p.w, H / p.h), dw = p.w * s, dh = p.h * s;
      ctx.drawImage(p.el, (W - dw) / 2, (H - dh) / 2, dw, dh);
      ctx.fillStyle = 'rgba(10,8,6,.22)';
      ctx.fillRect(0, 0, W, H);
      glow(ctx, W, H, W / 2, cy, W * 0.78, blockH / 2 + H * 0.2, [[0, 'rgba(10,8,6,.5)'], [0.55, 'rgba(10,8,6,.26)'], [1, 'rgba(10,8,6,0)']]);
      const g = ctx.createLinearGradient(0, 0, 0, H);
      g.addColorStop(0, 'rgba(10,8,6,.36)'); g.addColorStop(0.2, 'rgba(10,8,6,0)');
      g.addColorStop(0.74, 'rgba(10,8,6,0)'); g.addColorStop(1, 'rgba(10,8,6,.62)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    } else if (pal.paper) {
      ctx.fillStyle = pal.paper[2];
      ctx.fillRect(0, 0, W, H);
      glow(ctx, W, H, W / 2, H * 0.38, W * 0.9, H * 0.7, [[0, pal.paper[0]], [0.56, pal.paper[1]], [1, pal.paper[2]]]);
      glow(ctx, W, H, W / 2, H * 0.4, W * 0.86, H * 0.7, [[0.5, 'rgba(14,12,9,0)'], [1, 'rgba(14,12,9,.2)']]);
    } else {
      ctx.fillStyle = pal.glow[1];
      ctx.fillRect(0, 0, W, H);
      const r = Math.max(W, H) * 0.72;
      glow(ctx, W, H, W / 2, cy, r, r, [[0, pal.glow[0]], [1, pal.glow[1]]]);
    }

    const shade = (blur, alpha) => {
      ctx.shadowColor = pal.shadow ? `rgba(0,0,0,${alpha})` : 'transparent';
      ctx.shadowBlur = pal.shadow ? blur * u : 0;
      ctx.shadowOffsetY = pal.shadow ? 2 * u : 0;
    };

    // The reference, as on screen: spaced-out capitals (Arabic as it is), then the version.
    const ref = `${passageRef(o.from, o.to)} · ${ch.version.abbreviation}`;
    const spaced = !arabic && 'letterSpacing' in ctx;
    ctx.font = `600 ${refPx}px ${arabic ? NASKH : SANS}`;
    ctx.fillStyle = pal.ref;
    ctx.textAlign = 'center';
    if (spaced) ctx.letterSpacing = `${(refPx * 0.16).toFixed(1)}px`;
    shade(14, 0.5);
    ctx.fillText(arabic ? ref : ref.toUpperCase(), W / 2 + (spaced ? refPx * 0.08 : 0), y0 + refPx * 0.75);
    if (spaced) ctx.letterSpacing = '0px';

    // The words, one at a time so the verse numbers can be smaller and raised: right to left for Arabic.
    const dir = rtl ? -1 : 1;
    ctx.textAlign = rtl ? 'right' : 'left';
    let y = y0 + refPx * 1.5 + px * 0.55 + (px * LH) / 2;
    for (const line of lines) {
      let x = W / 2 - (dir * line.w * px) / 2;
      for (const un of line.items) {
        un.parts.forEach((p, k) => {
          ctx.font = p.num ? `600 ${Math.round(px * 0.46)}px ${SANS}` : `500 ${px}px ${face}`;
          ctx.fillStyle = p.num ? pal.num : pal.ink;
          const py = p.num ? y - px * 0.3 : y;
          if (pal.shadow) { shade(22, 0.55); ctx.fillText(p.s, x, py); shade(3, 0.35); }
          ctx.fillText(p.s, x, py);
          x += dir * (p.w + (k < un.parts.length - 1 ? NUM_GAP : 0)) * px;
        });
        x += dir * space * px;
      }
      y += px * LH;
    }

    // The app's name and address, small, at the bottom.
    if (o.brand) {
      const by = H - H * (story ? 0.062 : 0.078), iconS = Math.round(46 * u), gap = 14 * u, sep = 16 * u;
      const nameFont = `500 ${Math.round(34 * u)}px ${SERIF}`, siteFont = `500 ${Math.round(23 * u)}px ${SANS}`;
      ctx.direction = 'ltr';
      ctx.textAlign = 'left';
      ctx.font = nameFont;
      const nameW = ctx.measureText('Comfy Bible').width;
      ctx.font = siteFont;
      const siteW = ctx.measureText(SITE).width;
      let x = (W - ((o.icon ? iconS + gap : 0) + nameW + sep * 2 + 5 * u + siteW)) / 2;
      if (o.icon) {
        ctx.save();
        shade(12, 0.4);
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(x, by - iconS / 2, iconS, iconS, iconS * 0.24); else ctx.rect(x, by - iconS / 2, iconS, iconS);
        ctx.fillStyle = '#1B1611';
        ctx.fill();
        ctx.clip();
        ctx.drawImage(o.icon, x, by - iconS / 2, iconS, iconS);
        ctx.restore();
        x += iconS + gap;
      }
      shade(10, 0.45);
      ctx.fillStyle = pal.brand;
      ctx.font = nameFont;
      ctx.fillText('Comfy Bible', x, by + 1 * u);
      x += nameW + sep;
      ctx.beginPath();
      ctx.arc(x + 2.5 * u, by, 2.5 * u, 0, Math.PI * 2);
      ctx.fill();
      x += 5 * u + sep;
      ctx.font = siteFont;
      ctx.fillText(SITE, x, by);
    }
    shade(0, 0);
    return { overflow };
  }

  // The web fonts the picture uses, for the letters it has (each font comes in parts by alphabet).
  async function shareFonts(text, arabic) {
    if (!document.fonts || !document.fonts.load) return;
    const jobs = [document.fonts.load(`500 60px ${arabic ? NASKH : SERIF}`, text), document.fonts.load(`600 30px ${arabic ? NASKH : SANS}`, text.slice(0, 60)),
                  document.fonts.load(`500 34px ${SERIF}`, 'Comfy Bible'), document.fonts.load(`500 23px ${SANS}`, SITE + ' 0123456789')];
    await Promise.race([Promise.all(jobs), new Promise(r => setTimeout(r, 3000))]).catch(() => {});
  }

  function shareFileName(ext) {
    const a = S.timeline[SH.from], b = S.timeline[SH.to] || a;
    const abbr = (S.chapter.version.abbreviation || '').replace(/[^A-Za-z0-9]+/g, '');
    const verses = verseNo(a) + (lastNo(b) !== verseNo(a) ? '-' + lastNo(b) : '');
    return `${S.chapter.usfm.replace('.', '-')}-${verses}${abbr ? '-' + abbr : ''}.${ext}`;
  }

  function drawThumb(src) {
    const t = $('#shareThumb'), s = Math.min(240 / src.width, 300 / src.height);
    t.width = Math.round(src.width * s);
    t.height = Math.round(src.height * s);
    const c = t.getContext('2d');
    c.imageSmoothingQuality = 'high';
    c.drawImage(src, 0, 0, t.width, t.height);
    t.classList.add('ready');
  }

  function setImageBusy(on) {
    $('#imgCanvas').classList.toggle('busy', on);
    for (const id of ['#imgSave', '#imgCopy', '#imgShare']) $(id).disabled = on;
  }

  // Draws the picture for the current choices, then makes the file to share, so Share works at once when tapped
  // (iPhones only open the share sheet straight from a tap).
  async function updateShareImage() {
    const job = ++SH.job, ch = S.chapter, tl = S.timeline;
    if (!ch || !tl[SH.from] || !tl[SH.from].words.length) return;
    const fmt = shareFormat(), canvas = $('#imgCanvas'), arabic = ch.version.code === 'ar';
    SH.file = null;
    setImageBusy(true);
    let picture = null, icon = null;
    try { picture = await bgPicture(SH.bg, fmt); } catch (e) { picture = null; }
    await shareFonts(`${tl.slice(SH.from, SH.to + 1).map(v => v.text).join(' ')} ${ch.reference}`, arabic);
    if (prefs.share.brand) { try { icon = await loadImg('/static/icons/comfy-small-96.png?v=1'); } catch (e) { icon = null; } }
    if (job !== SH.job) return;
    const res = paintShare(canvas, { format: fmt, from: SH.from, to: SH.to, bg: SH.bg, picture, brand: !!prefs.share.brand, icon });
    if (res.overflow && SH.to > SH.from) {
      SH.to -= 1;
      SH.full = true;
      renderImageRange();
      toast('That’s as many verses as fit on this shape');
      updateShareImage();
      return;
    }
    canvas.setAttribute('aria-label', `${shareTitle()}: ${tl.slice(SH.from, SH.to + 1).map(v => v.text).join(' ')}`);
    drawThumb(canvas);
    // JPEG for all: a PNG of the soft gradients is ten times the size and takes a second to make.
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.93));
    if (job !== SH.job) return;
    if (blob) SH.file = new File([blob], shareFileName('jpg'), { type: 'image/jpeg' });
    setImageBusy(false);
  }

  function openShare(back) {
    const ch = S.chapter;
    if (!ch) return;
    if (back !== true) {
      SH.from = SH.to = shownVerse();
      SH.bg = sceneBg();
      SH.full = false;
      SH.file = null;
      captureFrame();
      $('#shareThumb').classList.remove('ready');
    }
    const v = S.timeline[SH.from], rec = ch.audio ? shortRec(ch.audio.title) : '';
    $('#shareSub').textContent = [v ? passageRef(SH.from, SH.to) : ch.reference, ch.version.abbreviation, rec].filter(Boolean).join(' · ');
    const words = !!(v && v.words.length);
    $('#shareImgOpt').disabled = !words;
    $('#copyTextBtn').disabled = !words;
    openSheet('sheetShare', back === true);
    if (back !== true && words) updateShareImage();
  }

  async function copyText(text, done) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
      ta.remove();
    }
    if (ok) { closeSheet(); toast(done); } else toast(text, 10000);
  }

  // The link: the phone's share sheet where there is one (the installed app has no address bar), else copied.
  async function shareLink() {
    const url = shareLinkUrl();
    if (navigator.share) {
      try { await navigator.share({ title: shareTitle(), url }); closeSheet(); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    copyText(url, 'Link copied');
  }

  function copyVerse() {
    const words = S.timeline.slice(SH.from, SH.to + 1).map(v => v.text).join(' ');
    copyText(`${words}\n— ${passageRef(SH.from, SH.to)} (${S.chapter.version.abbreviation})\n${shareLinkUrl()}`, 'Verse copied');
  }

  function openImage() {
    if ($('#shareImgOpt').disabled) return;
    renderImageTiles();
    renderImage();
    openSheet('sheetImage', true);
    requestAnimationFrame(() => {
      const strip = $('#imgBgs'), on = $('#imgBgs .img-bg.on');
      if (on) strip.scrollLeft += on.getBoundingClientRect().left - strip.getBoundingClientRect().left - (strip.clientWidth - on.offsetWidth) / 2;
    });
    if (!SH.file) updateShareImage();
  }

  // The backgrounds: plain ones first, then every photo and video (the one on screen is picked).
  function renderImageTiles() {
    const tile = (key, label, inner) => `<button class="img-bg${SH.bg === key ? ' on' : ''}" type="button" role="radio" aria-checked="${SH.bg === key}" data-bg="${esc(key)}" aria-label="${esc(label)}" title="${esc(label)}">${inner}</button>`;
    let html = PLAIN_BGS.map(p => tile(p.id, p.title, `<span class="img-bg-plain ib-${p.id}">Aa</span>`)).join('');
    for (const kind of ['photo', 'video']) {
      html += sceneList(kind).map(b => {
        const f = b.files || {}, thumb = kind === 'video' ? f.poster || f.portrait : f.portrait;
        return tile(`${kind}:${b.id}`, b.title || shortName(b), `<img src="/static/${esc(thumb)}" alt="" loading="lazy" decoding="async">` +
          (kind === 'video' ? '<i class="img-bg-badge"><svg class="ic" aria-hidden="true"><use href="#i-play"/></svg></i>' : ''));
      }).join('');
    }
    $('#imgBgs').innerHTML = html;
  }

  function renderImage() {
    const fmt = shareFormat();
    $$('#imgFormat [data-f]').forEach(b => { const on = b.dataset.f === fmt; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
    $('#imgBrand').checked = !!prefs.share.brand;
    const share = canShareFiles();
    $('#imgShare').hidden = !share;
    $('#imgCopy').hidden = !canCopyImage();
    $('#imgSave').hidden = share && isIOS;  // on iPhones the share sheet's Save Image puts it in Photos
    $('#imgShare').classList.toggle('main', share);
    $('#imgSave').classList.toggle('main', !share);
    renderImageRange();
  }

  function renderImageRange() {
    const tl = S.timeline, a = tl[SH.from], b = tl[SH.to] || a, next = tl[SH.to + 1];
    if (!a) return;
    $('#imgRange').textContent = verseNo(a) + (lastNo(b) !== verseNo(a) ? '–' + lastNo(b) : '');
    $('#imgLess').disabled = SH.to <= SH.from;
    $('#imgMore').disabled = SH.full || !next || !next.words.length;
  }

  async function shareImage() {
    const f = SH.file;
    if (!f) return;
    // (iPhones drop Save Image from the share sheet when anything but pictures comes along)
    try { await navigator.share(isIOS ? { files: [f] } : { files: [f], title: shareTitle() }); }
    catch (e) { if (!e || e.name !== 'AbortError') toast(canCopyImage() ? 'That didn’t share. Try Copy or Save.' : 'That didn’t share. Try Save.'); }
  }

  function saveImage() {
    const f = SH.file;
    if (!f) return;
    const url = URL.createObjectURL(f), a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    toast('Saved to your downloads');
  }

  async function copyImage() {
    const canvas = $('#imgCanvas');
    const png = new Promise(r => canvas.toBlob(r, 'image/png'));  // (what the clipboard takes)
    try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); toast('Picture copied: paste it into a message'); }
    catch (e) { toast('This browser can’t copy pictures. Use Save instead.'); }
  }

  // ------------------------------------------------------------- binding
  function bindSurface(el, canSwipe = () => true) {
    let x0 = 0, y0 = 0, t0 = 0, swiped = false;
    el.addEventListener('touchstart', e => { const t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; t0 = Date.now(); swiped = false; }, { passive: true });
    el.addEventListener('touchend', e => {
      if (!canSwipe()) return;
      const t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0;
      if (Math.abs(dx) > 48 && Math.abs(dx) > Math.abs(dy) * 1.4 && Date.now() - t0 < 700) {
        swiped = true;
        if (dx < 0) nextVerse(); else prevVerse();
        hideHint();
      }
    }, { passive: true });
    el.addEventListener('click', () => {
      if (swiped || S.justPanned) { swiped = false; return; }
      if (prefs.mode !== 'read') app.classList.toggle('chrome-off');
      S.phrase = null;
      setTimeout(tickOnceOrManual, 380);
    });
  }

  // Follow scene: drag the page to look around. Only the page moves; the blur and vignette stay fixed to
  // the screen. Letting go while the narration plays goes back to following the highlighted words; while
  // paused, the page coasts to a stop and stays there until play, a verse change or a seek.
  function bindPan(el) {
    const cam = $('#cam');
    let pid = null, sx = 0, sy = 0, bx = 0, by = 0, moved = false, trail = [];
    const enabled = () => !!S.chapter && app.classList.contains('scene-page') && camOn() && prefs.mode !== 'read';
    const pos = () => { const m = new DOMMatrixReadOnly(getComputedStyle(cam).transform); return [m.m41, m.m42]; };
    const dev = v => { const d = window.devicePixelRatio || 1; return Math.round(v * d) / d; };  // whole device pixels stay sharp
    const place = (x, y) => { cam.style.transform = `translate3d(${dev(x)}px, ${dev(y)}px, 0)`; };
    // The page's sides can come in to the screen's edges (and a little past), and its first or last line
    // up to the middle of the view.
    const bounds = () => {
      const page = $('#page'), vw = el.clientWidth, W = page.offsetWidth, band = viewBand(), mid = (band.top + band.bottom) / 2;
      const first = page.firstElementChild, last = page.lastElementChild;
      const top = first ? first.offsetTop : 0, bottom = last ? last.offsetTop + last.offsetHeight : page.offsetHeight;
      return { x0: Math.min(vw - W, 0) - 24, x1: Math.max(vw - W, 0) + 24, y0: mid - bottom, y1: mid - top };
    };
    const give = (v, lo, hi) => (v < lo ? lo - (lo - v) * 0.3 : v > hi ? hi + (v - hi) * 0.3 : v);  // stretchy past the edges
    el.addEventListener('pointerdown', e => {
      if (pid !== null || e.button > 0 || !e.isPrimary || !enabled()) return;
      pid = e.pointerId; sx = e.clientX; sy = e.clientY; moved = false; trail = [];
    });
    el.addEventListener('pointermove', e => {
      if (e.pointerId !== pid) return;
      if (!moved) {
        if (Math.hypot(e.clientX - sx, e.clientY - sy) < 8) return;
        moved = true;
        try { el.setPointerCapture(pid); } catch (err) { /* old browsers */ }
        [bx, by] = pos();
        sx = e.clientX; sy = e.clientY;
        cam.style.transition = 'none';
        el.classList.add('panning');
        S.camFree = true;
      }
      const b = bounds();
      place(give(bx + e.clientX - sx, b.x0, b.x1), give(by + e.clientY - sy, b.y0, b.y1));
      trail.push([e.timeStamp, e.clientX, e.clientY]);
      while (trail.length > 2 && e.timeStamp - trail[0][0] > 100) trail.shift();
    });
    const end = e => {
      if (e.pointerId !== pid) return;
      pid = null;
      if (!moved) return;
      el.classList.remove('panning');
      S.justPanned = true;
      setTimeout(() => { S.justPanned = false; }, 350);
      if (hasAudio() && !narr.paused) { followAgain(); return; }
      const [x, y] = pos(), b = bounds(), last = trail[trail.length - 1];
      let vx = 0, vy = 0;
      if (e.type === 'pointerup' && trail.length > 1 && e.timeStamp - last[0] < 80) {
        const dt = Math.max(16, last[0] - trail[0][0]);
        vx = (last[1] - trail[0][1]) / dt; vy = (last[2] - trail[0][2]) / dt;
      }
      cam.style.transition = 'transform .6s cubic-bezier(.2,.7,.25,1)';
      place(clamp(x + vx * 240, b.x0, b.x1), clamp(y + vy * 240, b.y0, b.y1));
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  }

  // Back to following the highlighted words after the page was dragged away.
  function followAgain() {
    if (!S.camFree) return;
    S.camFree = false;
    $('#cam').style.transition = '';
    S.phrase = null;
    tickOnceOrManual();
  }

  function bindUI() {
    $('#playBtn').addEventListener('click', toggle);
    $('#miniPlay').addEventListener('click', toggle);
    $('#prevV').addEventListener('click', prevVerse);
    $('#nextV').addEventListener('click', nextVerse);
    $('#miniPrev').addEventListener('click', prevVerse);
    $('#miniNext').addEventListener('click', nextVerse);
    $('#prevCh').addEventListener('click', () => goChapter(-1));
    $('#nextCh').addEventListener('click', () => goChapter(1));
    $('#rNext').addEventListener('click', () => goChapter(1));
    $('#chapBtn').addEventListener('click', openBooks);
    $('#readBtn').addEventListener('click', () => setMode(prefs.mode === 'read' ? 'listen' : 'read'));
    $('#miniOpen').addEventListener('click', () => setControls(true));
    $('#miniUp').addEventListener('click', () => setControls(true));
    $('#plCollapse').addEventListener('click', () => setControls(false));
    const phone = () => innerWidth < 700;
    for (const sheet of $$('.sheet')) {
      bindDragClose(sheet, { handle: '.sh-top', body: true, enabled: phone, close: () => closeSheet(), backdrop: $('#backdrop') });
    }
    bindDragClose($('#player'), {
      handle: '.pl-grab, .pl-top', body: false, enabled: () => phone() && app.classList.contains('controls-open'), close: () => setControls(false),
    });
    $('#moreBtn').addEventListener('click', openMore);
    $('#musicChip').addEventListener('click', openSound);
    $('#sceneChip').addEventListener('click', openScene);
    $('#panelBtn').addEventListener('click', () => {
      prefs.panel = !prefs.panel;
      persist();
      applyPrefs();
      S.phrase = null; S.camReady = false;
      setTimeout(tickOnceOrManual, 50);
    });
    $('#speedChip').addEventListener('click', () => {
      const i = SPEEDS.indexOf(prefs.speed);
      prefs.speed = SPEEDS[(i + 1) % SPEEDS.length];
      narr.defaultPlaybackRate = prefs.speed;
      narr.playbackRate = prefs.speed;
      updateSpeed();
      persist();
    });
    $('#backdrop').addEventListener('click', () => closeSheet());
    $$('[data-close]').forEach(b => b.addEventListener('click', () => closeSheet()));

    $('#bookList').addEventListener('click', e => {
      const c = e.target.closest('[data-ch]');
      if (c) { closeSheet(); loadChapter(c.dataset.ch, { autoplay: isPlaying() }); return; }
      const b = e.target.closest('[data-book]');
      if (!b) return;
      S.openBook = S.openBook === b.dataset.book ? null : b.dataset.book;
      renderBooks();
      const row = $(`#bookList [data-book="${b.dataset.book}"]`);
      if (row) row.scrollIntoView({ block: 'nearest' });
    });
    $('#testamentSeg').addEventListener('click', e => { const b = e.target.closest('[data-t]'); if (b) { S.bookTab = b.dataset.t; S.openBook = null; renderBooks(); } });
    $('#bookSearch').addEventListener('input', renderBooks);
    $('#continueCard').addEventListener('click', async () => {
      const r = resume;
      closeSheet();
      if (!r) return;
      if (r.versionId !== S.versionId) await changeVersion(r.versionId, r.usfm);
      S.recordingId = r.recordingId || S.recordingId;
      loadChapter(r.usfm, { startTime: r.t });
    });

    $('#trackList').addEventListener('click', e => { const b = e.target.closest('[data-track]'); if (b) chooseTrack(b.dataset.track || null); });
    $('#soundSeg').addEventListener('click', e => { const b = e.target.closest('[data-g]'); if (b) { S.soundTab = b.dataset.g; renderTrackList(); } });
    $('#narrVol').addEventListener('input', e => { prefs.narration = e.target.value / 100; narr.volume = prefs.narration; $('#narrVal').textContent = e.target.value + '%'; persist(); });
    $('#musicVol').addEventListener('input', e => {
      prefs.music.volume = e.target.value / 100;
      $('#musicVal').textContent = e.target.value + '%';
      if (musicOn) setGain(musicTarget(), 0.06);
      persist();
    });
    $('#duck').addEventListener('change', e => { prefs.music.duck = e.target.checked; persist(); });

    $('#kindSeg').addEventListener('click', e => {
      const b = e.target.closest('[data-k]');
      if (!b) return;
      S.sceneTab = b.dataset.k;
      if (b.dataset.k === 'page' || b.dataset.k === 'word' || sceneList(b.dataset.k).length) { prefs.scene.kind = b.dataset.k; persist(); applyScene(); updateMediaSession(); }
      renderScene();
    });
    $('#sceneGrid').addEventListener('click', e => {
      const b = e.target.closest('[data-scene]');
      if (!b) return;
      const parts = b.dataset.scene.split(':'), kind = parts[0];
      prefs.scene.kind = kind;
      if (kind === 'word') {
        prefs.word.bg = parts[1];
        if (parts.length > 2) prefs.scene[parts[1]] = parts.slice(2).join(':');
      } else if (kind === 'page') prefs.scene.page = parts[1];
      else prefs.scene[kind] = parts.slice(1).join(':');
      persist();
      applyScene();
      renderScene();
      updateMediaSession();
    });
    $('#optCamera').addEventListener('change', e => { prefs.scene.camera = e.target.checked; persist(); applyScene(true); });
    $('#optRotate').addEventListener('change', e => { prefs.scene.rotate = e.target.checked; persist(); });
    $('#optSaveData').addEventListener('change', e => { prefs.scene.saveData = e.target.checked; persist(); applyScene(true); });
    $('#optNoHl').addEventListener('change', e => { prefs.scene.hideHighlight = e.target.checked; persist(); app.classList.toggle('no-hl', e.target.checked); });
    $('#optCycle').addEventListener('change', e => {
      const tab = S.sceneTab;
      if (tab === 'page') return;
      prefs.scene.cycle[tab] = e.target.checked;
      if (e.target.checked && sceneList(tab).length) prefs.scene.kind = tab;  // cycling in a tab shows that kind of scene
      persist();
      applyScene();
      renderScene();
      updateMediaSession();
    });
    $('#cycleEvery').addEventListener('input', e => {
      const tab = S.sceneTab;
      if (tab === 'page') return;
      const secs = CYCLE_STEPS[clamp(Number(e.target.value) || 0, 0, CYCLE_STEPS.length - 1)];
      prefs.scene.every[tab] = secs;
      showCycleValue(secs, false);
      persist();
      if (mediaKind() === tab) {
        $('#bg').style.setProperty('--bg-fade', fadeMs(tab) + 'ms');
        scheduleCycle();
        updateSceneLabel();
      }
    });

    $('#langBtn').addEventListener('click', () => openPicker('lang'));
    $('#verBtn').addEventListener('click', () => openPicker('ver'));
    $('#shareBtn').addEventListener('click', openShare);
    $('#shareImgOpt').addEventListener('click', openImage);
    $('#shareLinkOpt').addEventListener('click', shareLink);
    $('#copyLinkBtn').addEventListener('click', () => copyText(shareLinkUrl(), 'Link copied'));
    $('#copyTextBtn').addEventListener('click', copyVerse);
    $('#imageBack').addEventListener('click', () => openShare(true));
    $('#imgFormat').addEventListener('click', e => {
      const b = e.target.closest('[data-f]');
      if (!b || b.dataset.f === shareFormat()) return;
      prefs.share.format = b.dataset.f;
      persist();
      SH.full = false;
      renderImage();
      updateShareImage();
    });
    $('#imgBgs').addEventListener('click', e => {
      const b = e.target.closest('[data-bg]');
      if (!b || b.dataset.bg === SH.bg) return;
      SH.bg = b.dataset.bg;
      $$('#imgBgs .img-bg').forEach(t => { const on = t === b; t.classList.toggle('on', on); t.setAttribute('aria-checked', String(on)); });
      updateShareImage();
    });
    $('#imgLess').addEventListener('click', () => { if (SH.to > SH.from) { SH.to -= 1; SH.full = false; renderImageRange(); updateShareImage(); } });
    $('#imgMore').addEventListener('click', () => { if (SH.to + 1 < S.timeline.length) { SH.to += 1; renderImageRange(); updateShareImage(); } });
    $('#imgBrand').addEventListener('change', e => { prefs.share.brand = e.target.checked; persist(); SH.full = false; renderImageRange(); updateShareImage(); });
    $('#imgShare').addEventListener('click', shareImage);
    $('#imgSave').addEventListener('click', saveImage);
    $('#imgCopy').addEventListener('click', copyImage);
    $('#readRowBtn').addEventListener('click', () => { closeSheet(true); setMode('read'); });
    $('#pickBack').addEventListener('click', () => openMore(true));
    let pickFrame = 0;
    $('#pickSearch').addEventListener('input', () => {
      cancelAnimationFrame(pickFrame);
      pickFrame = requestAnimationFrame(() => { renderPicker(); $('#sheetPick').scrollTop = 0; });
    });
    $('#pickSearch').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = e.target.value.trim() && $('#pickList .pick-row');
      if (first) pickFrom(first);
    });
    $('#pickList').addEventListener('click', e => { const row = e.target.closest('[data-lang], [data-ver]'); if (row) pickFrom(row); });
    // more of the list while its end is in or near view (a page at a time, see morePickRows)
    const fillPick = () => {
      const s = $('#sheetPick');
      if (pickShown >= pickItems.length || s.scrollTop + s.clientHeight < s.scrollHeight - 1200) return;
      morePickRows(PICK_PAGE);
      requestAnimationFrame(fillPick);
    };
    $('#sheetPick').addEventListener('scroll', fillPick, { passive: true });
    $('#recSel').addEventListener('change', e => {
      S.recordingId = Number(e.target.value);
      const v = S.timeline[S.idx];
      if (S.chapter) loadChapter(S.chapter.usfm, { autoplay: isPlaying(), startVerse: v ? v.n.split('–')[0] : null });
    });
    const sizes = [0.85, 0.92, 1, 1.1, 1.2, 1.35, 1.5];
    const step = d => {
      let i = sizes.findIndex(s => Math.abs(s - prefs.textSize) < 0.01);
      if (i < 0) i = 2;
      prefs.textSize = sizes[clamp(i + d, 0, sizes.length - 1)];
      persist();
      applyPrefs();
      renderMore();
    };
    $('#txtDown').addEventListener('click', () => step(-1));
    $('#txtUp').addEventListener('click', () => step(1));
    $('#themeSeg').addEventListener('click', e => { const b = e.target.closest('[data-theme]'); if (b) { prefs.theme = b.dataset.theme; persist(); applyPrefs(); renderMore(); } });
    $('#autoNext').addEventListener('change', e => { prefs.autoNext = e.target.checked; persist(); });
    $('#leadSel').addEventListener('input', e => {
      prefs.lead = Math.round(clamp(Number(e.target.value) || 0, 0, 1) * 100) / 100;
      $('#leadVal').textContent = leadLabel(prefs.lead);
      persist();
      tickOnce();
    });
    $('#reduceMotion').addEventListener('change', e => { prefs.reduceMotion = e.target.checked; persist(); applyPrefs(); applyScene(true); });

    $('#rBody').addEventListener('click', e => {
      const el = e.target.closest('.vi');
      if (!el) return;
      const i = S.timeline.findIndex(v => v.v.split('+').includes(el.dataset.v));
      if (i < 0) return;
      S.userScrollAt = 0;
      if (hasAudio()) { seekVerse(i); if (!isPlaying()) play(); } else setManual(i);
    });
    const markScroll = () => { S.userScrollAt = Date.now(); };
    $('#reader').addEventListener('wheel', markScroll, { passive: true });
    $('#reader').addEventListener('touchmove', markScroll, { passive: true });

    bindSurface($('#stage'));
    bindSurface($('#paper'), () => !camOn());
    bindPan($('#paper'));
    bindSurface($('#wordStage'));
    // Word scene options. Turning the speed reader on or off while playing carries on from the same word.
    $('#optSilent').addEventListener('change', e => {
      const was = isPlaying();
      if (was) pause();
      prefs.word.silent = e.target.checked;
      persist();
      scrubMode();
      updateSceneLabel();
      renderScene();
      if (was) play();
    });
    $('#wpm').addEventListener('input', e => {
      prefs.word.wpm = clamp(Math.round((Number(e.target.value) || 300) / 25) * 25, 100, 1000);
      $('#wpmVal').textContent = String(prefs.word.wpm);
      persist();
      updateSceneLabel();
      if (speedMode()) srPaintCurrent();
    });
    $('#optFocus').addEventListener('change', e => {
      prefs.word.focus = e.target.checked;
      persist();
      $('#wordStage').classList.toggle('focus', prefs.word.focus);
      placeWord();
    });
    bindScrubber();

    document.addEventListener('keydown', e => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') {
        if (openSheetEl) closeSheet();
        else if (app.classList.contains('controls-open')) setControls(false);
        else app.classList.remove('chrome-off');
        return;
      }
      if (openSheetEl) return;
      const tag = (e.target.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'select' || tag === 'textarea') return;
      if (e.key === ' ' || e.key === 'k' || e.key === 'K') { if (e.key === ' ' && tag === 'button') return; e.preventDefault(); toggle(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); if (e.shiftKey) goChapter(1); else nextVerse(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); if (e.shiftKey) goChapter(-1); else prevVerse(); }
      else if (e.key === 'm' || e.key === 'M') chooseTrack(prefs.music.id ? null : (prefs.music.last || (S.media.music[0] || {}).id || null));
      else if (e.key === 'r' || e.key === 'R') setMode(prefs.mode === 'read' ? 'listen' : 'read');
      else return;
      app.classList.remove('chrome-off');
    });

    let resizeTimer = 0;
    addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const mk = mediaKind();
        if (mk) { const it = sceneItem(mk); if (it) showBackground(it, mk); }
        resetPhrases();
        S.camReady = false;
        tickOnceOrManual();
        placeWord();
      }, 220);
    });
    // Lines can break differently once the web fonts have loaded.
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { resetPhrases(); tickOnceOrManual(); placeWord(); });
    // Fonts for other scripts and punctuation load the first time they're needed: line the word up again.
    if (document.fonts && document.fonts.addEventListener) document.fonts.addEventListener('loadingdone', () => placeWord());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { if (SR.on) pause(); maybeSave(true); persist(true); bgActive(false); toLocked(); }
      else { bgActive(true); toScreen(); tickOnceOrManual(); }
    });
    addEventListener('pagehide', () => { maybeSave(true); persist(true); });
    // A tap lets iOS restart Web Audio if it wouldn't on its own after the phone was unlocked.
    document.addEventListener('pointerdown', () => { if (lockedOn && !document.hidden) toScreen(); }, true);
    addEventListener('hashchange', () => {
      const h = parseHash();
      if (!h) return;
      if (h.vid && h.vid !== S.versionId) { changeVersion(h.vid, h.usfm); return; }
      if (S.chapter && h.usfm === S.chapter.usfm && !h.verse) return;
      loadChapter(h.usfm, { startVerse: h.verse });
    });

    if ('mediaSession' in navigator) {
      const set = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch (e) { /* unsupported */ } };
      set('play', play);
      set('pause', pause);
      set('previoustrack', prevVerse);
      set('nexttrack', nextVerse);
      set('seekto', d => { if (d && typeof d.seekTime === 'number') seek(d.seekTime); });
    }
  }

  // ----------------------------------------------------------------- init
  function defaultTrack() {
    const m = S.media.music;
    const pick = m.find(t => /slowed/i.test(`${t.id} ${t.title}`)) || m.find(t => /piano/i.test(t.mood || '')) || m[0];
    return pick ? pick.id : null;
  }

  async function init() {
    bindUI();
    applyPrefs();
    try { S.cfg = await getJSON('/api/config'); } catch (e) { /* defaults */ }
    const h = parseAddress();
    S.bareStart = !h && !resume;
    const langVid = h && !h.vid && h.lang ? await versionForLang(h.lang) : null;
    S.versionId = (h && (h.vid || langVid)) || (resume && resume.versionId) || S.cfg.defaultVersion;
    S.recordingId = (h && h.rec) || (resume && resume.versionId === S.versionId && resume.recordingId ? resume.recordingId
      : (S.versionId === S.cfg.defaultVersion ? S.cfg.defaultRecording : null));

    const mediaReady = getJSON('/api/media').then(m => {
      S.media = { backgrounds: m.backgrounds || [], music: m.music || [] };
      if (prefs.music.id === undefined || (prefs.music.id && !currentTrack())) prefs.music.id = defaultTrack();
      updateMusicLabel();
      applyScene();
      updateMediaSession();
    }).catch(() => { applyScene(); });

    try { S.version = await getJSON(`/api/version/${S.versionId}`); } catch (e) { S.version = null; }
    if (!S.version && S.versionId !== S.cfg.defaultVersion) {
      S.versionId = S.cfg.defaultVersion;
      S.recordingId = S.cfg.defaultRecording;
      try { S.version = await getJSON(`/api/version/${S.versionId}`); } catch (e) { S.version = null; }
    }
    if (!S.version) {
      app.classList.remove('loading');
      $('#chapLabel').textContent = 'Offline';
      toast("Can't reach the Bible service right now. Check your connection and reload.", 8000);
      return;
    }
    let usfm = 'JHN.1';
    const opts = { rotate: false };
    if (h && h.usfm) {
      usfm = h.usfm;
      opts.startVerse = h.verse;
      // Reloading the page: the address names where you were, so carry on from the moment you left.
      if (resume && resume.usfm === h.usfm && resume.versionId === S.versionId) opts.startTime = resume.t;
    }
    else if (resume && resume.usfm && (h || resume.versionId === S.versionId)) {
      usfm = resume.usfm;                                // (a link with only a language keeps your chapter)
      if (resume.versionId === S.versionId) opts.startTime = resume.t;
    }
    const ok = await loadChapter(usfm, opts);
    if (!ok && usfm !== 'JHN.1') await loadChapter('JHN.1', { rotate: false });
    await mediaReady;
  }

  init();
})();
