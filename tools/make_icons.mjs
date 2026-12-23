#!/usr/bin/env node
// Render the app icon (bible-reader/static/icons/comfy.svg) to the PNGs the page, the web manifest and
// the lock screen use. Needs a Chromium browser: set CHROME_PATH, or Edge or Chrome in the usual place.
//
//   node tools/make_icons.mjs
//
// favicon.ico (16, 32 and 48 px): browser tab, served at /favicon.ico; browsers that can use comfy.svg do.
// comfy-180.png: iPhone home screen (square, iOS rounds the corners).
// comfy-192/512.png: web manifest and lock screen. comfy-maskable-512.png: Android, art inside the safe zone.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const ICONS = join(dirname(fileURLToPath(import.meta.url)), '..', 'bible-reader', 'static', 'icons');
const svg = readFileSync(join(ICONS, 'comfy.svg'), 'utf8');
const square = svg.replace(/(<rect id="bg"[^>]*?)\s+rx="[\d.]+"/, '$1');
const maskable = square.replace('<g id="art">', '<g id="art" transform="translate(256 256) scale(.78) translate(-256 -256)">');
if (square === svg || maskable === square) throw new Error('comfy.svg needs <rect id="bg" rx=...> and <g id="art">');
const outputs = [
  ['ico-16', 16, svg], ['ico-32', 32, svg], ['ico-48', 48, svg],
  ['comfy-180.png', 180, square], ['comfy-192.png', 192, svg],
  ['comfy-512.png', 512, svg], ['comfy-maskable-512.png', 512, maskable],
];

// An .ico file holding PNG images (fine in every browser since Windows Vista's format update).
function ico(pngs) {
  const head = Buffer.alloc(6 + 16 * pngs.length);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(pngs.length, 4);
  let offset = head.length;
  pngs.forEach(([size, png], i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e); head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(png.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...pngs.map(p => p[1])]);
}
const icoParts = [];

const browser = [process.env.CHROME_PATH, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe', '/usr/bin/chromium', '/usr/bin/google-chrome']
  .find(p => p && existsSync(p));
if (!browser) throw new Error('No Chromium browser found; set CHROME_PATH');
const port = 9390, profile = mkdtempSync(join(tmpdir(), 'icons-'));
const proc = spawn(browser, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
try {
  let pages;
  for (let i = 0; i < 80 && !pages; i++) {
    try { pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { await sleep(250); }
  }
  if (!pages) throw new Error(`${browser} did not start`);
  const ws = new WebSocket(pages.find(p => p.type === 'page').webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let id = 0;
  const waiting = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } });
  const send = (method, params = {}) => new Promise((res, rej) => {
    const n = ++id;
    waiting.set(n, m => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
    ws.send(JSON.stringify({ id: n, method, params }));
  });
  await send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  for (const [name, size, art] of outputs) {
    await send('Emulation.setDeviceMetricsOverride', { width: size, height: size, deviceScaleFactor: 1, mobile: false });
    const html = `<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block;width:${size}px;height:${size}px}</style>${art}`;
    await send('Page.navigate', { url: 'data:text/html;base64,' + Buffer.from(html).toString('base64') });
    await sleep(400);
    const shot = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: size, height: size, scale: 1 } });
    const png = Buffer.from(shot.data, 'base64');
    if (name.startsWith('ico-')) { icoParts.push([size, png]); continue; }
    writeFileSync(join(ICONS, name), png);
    console.log('made', name);
  }
  writeFileSync(join(ICONS, 'favicon.ico'), ico(icoParts));
  console.log('made favicon.ico', icoParts.map(p => p[0]).join(', '));
  ws.close();
} finally {
  proc.kill();
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* still locked: the OS cleans temp */ }
}
