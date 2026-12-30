/* 書包置物櫃: keeps the big game files (engine, game data, scripts, photos) by their content.
   GitHub Pages renews every file's ETag on each release, so without this a returning visitor re-downloads the whole
   campus after every update. Each file is stored under its SHA-256 from version.json (tools/build_web.ps1): a file
   whose content did not change is served from here, a changed one is fetched, checked against the hash and stored.
   version.json always comes from the network; music and video (range requests) are left to the browser.

   備援首頁 (2026-12-30 老師：廣播連結讓全班同時開，兩位小朋友看到 GitHub 的 Rate limit exceeded): the whole school shares one
   address, so a class opening the link in the same second can be refused by GitHub Pages (HTTP 429). The page itself still
   comes from the network every time, and the last good copy is kept. When GitHub refuses, or there is no network, that copy
   opens instead, with the files already in the cabinet, so the game starts without asking GitHub for the big files again.
   A computer that has none of it yet waits a few seconds and asks again. Tested by tools/qa_sw_fallback.py. */
const CACHE = 'shimen-campus-files-v1';
const KEEP = /\.(wasm|pck|js|webp|png|svg|woff2|webmanifest)$/;
const KEEP_NAMES = new Set(['shaders.json']);
// The game cannot start without these: a refused one is asked for again after each wait (milliseconds, give or take 30 % so
// that a class does not come back in the same second).
const NEEDED = /\.(wasm|pck|js)$/, WAITS = [4000, 10000, 20000];
let manifest = null, manifestAt = 0;
let savedOnly = false; // GitHub refused or the network is gone: use what the cabinet holds, whichever release it is

const storing = new Set(); // on their way into the cabinet

const kept = name => (KEEP.test(name) || KEEP_NAMES.has(name)) && name !== 'sw.js';
const refused = response => response.status === 429 || response.status === 403 || response.status >= 500;

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil((async () => {
  // Only this game's old cabinets: the origin is shared with the other cagoooo.github.io sites.
  for (const name of await caches.keys()) if (name.startsWith('shimen-campus-files-') && name !== CACHE) await caches.delete(name);
  await self.clients.claim();
})()));

const scope = () => new URL(self.registration.scope);
const keyFor = (name, sha) => { const url = new URL(name, scope()); url.search = 'sha=' + sha; return url.href; };

// Asked once per page load (a navigation clears it); a failed answer (offline) means "serve what we have".
function files() {
  const now = Date.now();
  if (!manifest || now - manifestAt > 15000) {
    manifestAt = now;
    manifest = Promise.race([
      fetch(new URL('version.json', scope()), { cache: 'no-store' })
        .then(r => { if (refused(r)) savedOnly = true; return r.ok ? r.json() : null; }).then(info => info && info.files ? info.files : null).catch(() => null),
      new Promise(resolve => setTimeout(() => resolve(null), 3000))
    ]);
  }
  return manifest;
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.headers.has('range')) return;
  const url = new URL(request.url), base = scope();
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return;
  const name = decodeURIComponent(url.pathname.slice(base.pathname.length));
  if (request.mode === 'navigate') {
    manifest = null; // each page load asks for a fresh file list, so a release is picked up on the very next visit
    if (name === '' || name === 'index.html') event.respondWith(home(event));
    return;
  }
  if (!kept(name)) return;
  event.respondWith(serve(event, url, name));
});

// The visit that brings this worker in loads the page and its first files (index.js) before the worker is in charge. The page
// then names them here, and they are taken from the browser's own cache, so GitHub is not asked twice. Without this a computer
// that opened the campus only once would have the big files but no index.js to start them. Later visits come through serve().
let keeping = Promise.resolve();
self.addEventListener('message', event => {
  const { home, keep } = event.data || {};
  if (!home || !Array.isArray(keep)) return;
  keeping = keeping.then(() => firstCopy(home, keep)).catch(() => {});
  event.waitUntil(keeping);
});

const homeKey = () => keyFor('index.html', 'home');

async function home(event) {
  const cache = await caches.open(CACHE).catch(() => null);
  let response = null, failure;
  try { response = await fetch(event.request); } catch (error) { failure = error; }
  if (response && !refused(response)) {
    savedOnly = false;
    if (cache && response.status === 200) event.waitUntil(keepHome(cache, response.clone()).catch(() => {}));
    return response;
  }
  const saved = cache && await cache.match(homeKey());
  if (!saved) {
    if (response) return response;
    throw failure;
  }
  savedOnly = true;
  // data-saved lets the landing page say which copy this is (web/shell.html, ver-line).
  const html = (await saved.text()).replace('<html ', `<html data-saved="${response ? 'busy' : 'offline'}" `);
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}

async function keepHome(cache, response) {
  const html = await response.text();
  // Only the game's own page: a sign-in or filter page can also answer 200.
  if (!html.includes('<meta name="whats-new"')) return;
  await cache.put(homeKey(), new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }));
}

// What the browser already holds; null when it does not (this mode never goes to the network).
const atHand = href => fetch(href, { cache: 'only-if-cached', mode: 'same-origin' }).then(r => r.status === 200 ? r : null).catch(() => null);

async function firstCopy(page, loaded) {
  const cache = await caches.open(CACHE), base = scope();
  if (!await cache.match(homeKey())) {
    const response = await atHand(page) || await fetch(base.href);
    if (response.status === 200) await keepHome(cache, response);
  }
  const list = await files();
  for (const href of loaded) {
    const url = new URL(href, base);
    if (!list || url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) continue;
    const name = decodeURIComponent(url.pathname.slice(base.pathname.length)), want = list[name];
    if (!want || !kept(name) || storing.has(name) || await cache.match(keyFor(name, want.sha256))) continue;
    // Only the small scripts are worth another request; a big file is stored when the next visit asks for it.
    const response = await atHand(url.href) || (/\.js$/.test(name) ? await fetch(url.href) : null);
    if (response && response.status === 200) await store(cache, name, want.sha256, response.body, response.headers.get('content-type') || 'application/octet-stream');
  }
}

async function serve(event, url, name) {
  const list = await files();
  const want = list && list[name];
  const cache = await caches.open(CACHE).catch(() => null);
  if (want && cache) {
    const hit = await cache.match(keyFor(name, want.sha256));
    if (hit) return hit;
  }
  if (savedOnly && cache) {
    const old = await oldCopy(cache, name);
    if (old) return old;
  }
  let response, failure;
  for (let turn = 0; ; turn++) {
    response = null;
    // The .svg icons carry ?v=<release> in the page, so the browser's own copy is the right one and needs no question.
    try { response = await fetch(url.href, { cache: name.endsWith('.svg') ? 'default' : 'no-cache' }); } catch (error) { failure = error; }
    if (!response || !refused(response) || !NEEDED.test(name) || turn >= WAITS.length) break;
    await new Promise(resolve => setTimeout(resolve, WAITS[turn] * (0.7 + Math.random() * 0.6)));
  }
  if (!response || refused(response)) {
    // Offline or still refused: any copy of this file we still hold.
    const old = cache && await oldCopy(cache, name);
    if (old) return old;
    if (!response) throw failure;
    return response;
  }
  if (!want || !cache || response.status !== 200 || !response.body) return response;
  // One stream to the game (the loading bar keeps moving), one to the cabinet once its hash matches.
  const [toPage, toCache] = response.body.tee();
  const type = response.headers.get('content-type') || 'application/octet-stream';
  storing.add(name);
  event.waitUntil(store(cache, name, want.sha256, toCache, type).catch(() => {}).then(() => storing.delete(name)));
  const headers = new Headers(response.headers);
  headers.delete('content-encoding'); headers.delete('content-length'); // the stream is already unpacked
  return new Response(toPage, { status: 200, statusText: response.statusText, headers });
}

async function store(cache, name, sha, stream, type) {
  const blob = await new Response(stream).blob();
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  // Right after a release the server can still hand out the previous file for a moment: never store it under the new hash.
  if (hex !== sha) return;
  await cache.put(keyFor(name, sha), new Response(blob, { headers: { 'content-type': type, 'content-length': String(blob.size) } }));
  const path = new URL(name, scope()).pathname;
  for (const request of await cache.keys()) {
    const url = new URL(request.url);
    if (url.pathname === path && url.search !== '?sha=' + sha) await cache.delete(request);
  }
}

async function oldCopy(cache, name) {
  const path = new URL(name, scope()).pathname;
  for (const request of await cache.keys()) if (new URL(request.url).pathname === path) return cache.match(request);
  return null;
}
