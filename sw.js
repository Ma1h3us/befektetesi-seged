// Offline működés: az app saját fájljait eltárolja, az árfolyamokat mindig a netről kéri.
// Ha módosítod az appot, emeld meg a verziót, hogy a telefon is frissüljön.
const VERZIO = "befseged-v25";
const FAJLOK = ["./", "index.html", "manifest.webmanifest", "icon-192.png", "icon-512.png",
                "icon-maskable-512.png", "apple-touch-icon.png",
                "asztal.html", "asztal.webmanifest", "asztal-192.png", "asztal-512.png", "asztal-maskable-512.png", "asztal-apple-180.png"];

self.addEventListener("install", e => {
  e.waitUntil(caches.open(VERZIO).then(c => c.addAll(FAJLOK)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
  e.waitUntil(caches.keys()
    .then(k => Promise.all(k.filter(n => n !== VERZIO && n !== "beall").map(n => caches.delete(n))))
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

// Jelzés érkezett: a push üres, a részleteket az asztal szerverétől kérjük le.
const SZERVER = "https://befektetesi-seged.magyarmaate.workers.dev";
const sz = (x, d = 2) => x.toLocaleString("hu-HU", { minimumFractionDigits: d, maximumFractionDigits: d }).replace("-", "−");
// MetaTrader-méret: 10 000 $ tőke, 1% kockázat. Ugyanez a számítás van az asztal.html-ben (mtMeret).
const MT_TOKE = 10000, MT_KOCK = 0.01, LOT = { XAU: 100 };
function mtSor(h) {
  const tav = Math.abs(h.be - h.stop), db = Math.min(MT_TOKE * MT_KOCK / tav, MT_TOKE * 0.5 / h.be), e = LOT[h.k];
  const lot = e ? Math.floor(db / e * 100 + 1e-9) / 100 : null, n = e ? lot * e : db;
  if (lot === 0) return "MetaTrader: 0,01 lot is túl nagy, hagyd ki";
  return `MetaTrader: ${e ? sz(lot) + " lot" : sz(n, Math.min(6, Math.max(0, 2 - Math.floor(Math.log10(n))))) + " " + h.k}, +${sz(n * Math.abs(h.cel - h.be), 0)} $ vagy −${sz(n * tav, 0)} $`;
}
async function jelSzoveg() {   // egy percben több jelzés is jöhet
  const v = await (await fetch(SZERVER + "/jelzes.json", { cache: "no-store" })).json(), l = v.hirek?.length ? v.hirek : v.hir ? [v.hir] : [];
  if (!l.length || v.proba > (l[0].tv || l[0].t)) return [{ cim: "Működik az értesítés", szoveg: "Ilyen üzenet jön, ha a csapat belépőt talál.", id: "proba" }];
  let k = 50; try { k = parseFloat((await (await (await caches.open("beall")).match("/keret")).text()).replace(",", ".")) || 50; } catch {}
  const a = x => sz(x, x < 10 ? 4 : 2), szazalek = x => (x >= 0 ? "+" : "") + sz(x * 100, 1) + "%";
  return l.slice(0, 5).map(h => {
    if (h.ok) return { cim: `${h.nev}: ${h.ok === "cel" ? "elérte a célt" : h.ok === "stop" ? "elérte a stopot" : "lejárt a jelzés"}`, szoveg: `Eredmény: ${szazalek(h.e)}. Ha benne vagy, nézd meg, lezárult-e nálad.`, id: h.id + "v" };
    const st = Math.abs(h.stop / h.be - 1), tet = Math.min(k * 0.25, k * 0.02 / st);
    return { cim: `${h.ir > 0 ? "VÉTEL" : "ELADÁS (esésre)"}: ${h.nev} ${a(h.be)}`, id: h.id,
      szoveg: `Stop: ${a(h.stop)}, cél: ${a(h.cel)}\n${mtSor(h)}${h.ir > 0 ? `\nRevolut X: ${sz(tet)} €, +${sz(tet * (Math.abs(h.cel / h.be - 1) - 0.003))} € vagy −${sz(tet * (st + 0.003))} €` : ""}` };
  });
}
self.addEventListener("push", e => {
  e.waitUntil(jelSzoveg().catch(() => [{ cim: "Új jelzés az asztalon", szoveg: "Nyisd meg az appot a részletekért.", id: "uj" }])
    .then(l => Promise.all(l.map(u => self.registration.showNotification(u.cim, { body: u.szoveg, icon: "asztal-192.png", badge: "asztal-192.png", tag: u.id, lang: "hu" })))));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: "window" }).then(l => { const n = l.find(c => c.url.includes("asztal.html")); return n ? n.focus() : self.clients.openWindow("asztal.html"); }));
});
