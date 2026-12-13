// Offline support for the app shell only; data (api/) always comes from the network.
const CACHE = "lectern-v14";
const SHELL = ["/lectern/", "/lectern/app.css", "/lectern/app.js", "/lectern/particles.js", "/lectern/manifest.webmanifest", "/lectern/icon-192.png", "/lectern/icon-180.png", "/lectern/icon-512.png", "/lectern/icon-maskable.png"];
self.addEventListener("install", (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL))); self.skipWaiting(); });
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});
const SHELL_SET = new Set(SHELL);
self.addEventListener("fetch", (e) => {
  const u = new URL(e.request.url);
  // only the app shell from a fixed list; nothing else (not the API, not anything added later) is ever cached
  if (e.request.method !== "GET" || u.origin !== location.origin || !SHELL_SET.has(u.pathname)) return;
  const key = new Request(u.origin + u.pathname);
  // network first (so a new version shows up at once), cache when offline
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok) { const c = r.clone(); caches.open(CACHE).then((cc) => cc.put(key, c)); }
    return r;
  }).catch(() => caches.match(key).then((r) => r || (e.request.mode === "navigate" ? caches.match("/lectern/") : Response.error()))));
});
