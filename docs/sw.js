// Service worker: lets the PWA open without network (or with a bad one).
//
// · The page, the snapshot and goals: network first, so a new sync or a new
//   version shows up right away; if the network fails or takes longer than
//   NET_TIMEOUT_MS, the last saved copy is served instead (marked with the
//   x-sw-cache header so the page can say "sin conexión").
// · Per-run details and Leaflet (versioned URL): cache first — they don't change.
// · Everything else (map tiles, GitHub API for "Sincronizar ahora") is left alone.
const VERSION = "v2";
const SHELL = `shell-${VERSION}`;
const DATA = `data-${VERSION}`;
const STATIC = `static-${VERSION}`;
const KEEP = [SHELL, DATA, STATIC];
const NET_TIMEOUT_MS = 3500;

const SHELL_FILES = ["./", "./index.html", "./lib/calc.js", "./manifest.json", "./icons/icon-180.png", "./icons/icon-192.png", "./icons/icon-512.png"];
const CDN_FILES = [
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css",
  "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js",
];

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL);
    await Promise.allSettled(SHELL_FILES.map((u) => shell.add(new Request(u, { cache: "reload" }))));
    const st = await caches.open(STATIC);
    // cdnjs serves CORS headers, so these come back as normal (non-opaque) responses.
    await Promise.allSettled(CDN_FILES.map(async (u) => { const r = await fetch(u, { mode: "cors" }); if (r.ok) await st.put(u, r); }));
    const data = await caches.open(DATA);
    await Promise.allSettled(["./data/snapshot.json", "./data/goals.json", "./data/wellness.json", "./data/gear.json"].map((u) => data.add(new Request(u, { cache: "reload" }))));
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (!KEEP.includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

const strip = (url) => { const u = new URL(url); u.search = ""; u.hash = ""; return u.href; };

function markCached(res) {
  const h = new Headers(res.headers);
  h.set("x-sw-cache", "1");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

async function networkFirst(request, cacheName, fallbackKeys = []) {
  const cache = await caches.open(cacheName);
  const key = strip(request.url);
  // cache: "no-cache" asks the server every time (a cheap 304 when nothing
  // changed). Plain fetch() went through the browser's HTTP cache, and
  // GitHub Pages allows 10 minutes there, so a fixed page kept loading the
  // old, broken copy. A new Request: a navigation can't take options.
  const net = fetch(new Request(request.url, { cache: "no-cache", credentials: "same-origin" })).then(async (res) => {
    if (res && res.ok) await cache.put(key, res.clone());
    return res;
  });
  const cachedNow = async () => {
    let hit = await cache.match(key);
    for (const k of fallbackKeys) if (!hit) hit = await cache.match(new URL(k, self.registration.scope).href);
    return hit;
  };
  try {
    const timeout = new Promise((resolve) => setTimeout(() => resolve("timeout"), NET_TIMEOUT_MS));
    const first = await Promise.race([net, timeout]);
    if (first !== "timeout" && first.ok) return first;
    const hit = await cachedNow();
    if (hit) return markCached(hit);
    return first === "timeout" ? await net : first;
  } catch (e) {
    const hit = await cachedNow();
    if (hit) return markCached(hit);
    throw e;
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const key = request.mode === "no-cors" || new URL(request.url).origin !== self.location.origin ? request.url : strip(request.url);
  const hit = await cache.match(key);
  if (hit) return hit;
  const res = await fetch(request);
  if (res && (res.ok || res.type === "opaque")) await cache.put(key, res.clone());
  return res;
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  if (url.origin === "https://cdnjs.cloudflare.com") { event.respondWith(cacheFirst(req, STATIC)); return; }
  if (url.origin !== self.location.origin) return;

  if (url.pathname.includes("/data/details/")) { event.respondWith(cacheFirst(req, STATIC)); return; }
  if (url.pathname.includes("/data/")) { event.respondWith(networkFirst(req, DATA)); return; }
  if (req.mode === "navigate") { event.respondWith(networkFirst(req, SHELL, ["./index.html", "./"])); return; }
  // The page's own code (lib/calc.js) goes with the page: network first, saved copy offline.
  if (/\/(manifest\.json|icons\/|lib\/)/.test(url.pathname)) { event.respondWith(networkFirst(req, SHELL)); return; }
});
