// Offline működés: az app saját fájljait eltárolja, az árfolyamokat mindig a netről kéri.
// Ha módosítod az appot, emeld meg a verziót, hogy a telefon is frissüljön.
const VERZIO = "befseged-v11";
const FAJLOK = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png",
                "icon-maskable-512.png", "apple-touch-icon.png",
                "asztal.html", "asztal.webmanifest", "asztal-192.png", "asztal-512.png", "asztal-maskable-512.png", "asztal-apple-180.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERZIO).then(c => c.addAll(FAJLOK)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(k => Promise.all(k.filter(n => n !== VERZIO).map(n => caches.delete(n))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return; // árfolyam: mindig a netről
  // Hálózat előbb (hogy a frissítés megérkezzen), net nélkül a tárolt példány.
  e.respondWith(
    fetch(e.request.url, { cache: "no-cache" })   // mindig megkérdezi a szervert, hogy a frissítés azonnal megjöjjön
      .then(r => { const m = r.clone(); caches.open(VERZIO).then(c => c.put(e.request, m)); return r; })
      .catch(() => caches.match(e.request).then(r => r || caches.match(url.pathname.includes("asztal") ? "asztal.html" : "index.html")))
  );
});
