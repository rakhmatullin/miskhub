/* Only the SiteControl shell. Domain data stays in the selected provider. */
const cacheName = "miskhub-sitecontrol-shell-0.1.0";
const assets = new Set([
  "./", "./index.html", "./sitecontrol.css", "./app.js", "./domain.js", "./demo.js", "./ui.js", "./qr.js",
  "./vendor/qrcode.mjs", "../assets/favicon.svg", "../storage/workspace.js", "../storage/local-provider.js",
  "../storage/memory-provider.js", "../storage/folder-preference.js",
].map(path => new URL(path, self.location).href));

self.addEventListener("install", event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll([...assets])));
});
self.addEventListener("activate", event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys
    .filter(key => key.startsWith("miskhub-sitecontrol-shell-") && key !== cacheName)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener("fetch", event => {
  if (event.request.method !== "GET" || !assets.has(event.request.url)) return;
  event.respondWith(caches.open(cacheName).then(async cache =>
    (await cache.match(event.request)) ?? fetch(event.request)));
});
