// A Kereskedőpult saját szolgáltatása. Ha módosítod az appot, emeld meg a verziót.
const VERZIO = "pult-v1", FAJLOK = ["./", "index.html", "pult.webmanifest", "pult-192.png", "pult-512.png", "pult-180.png"];
const SZERVER = "https://befektetesi-seged.magyarmaate.workers.dev/pult";
self.addEventListener("install", e => e.waitUntil(caches.open(VERZIO).then(c => c.addAll(FAJLOK)).then(() => self.skipWaiting())));
self.addEventListener("activate", e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(n => n.startsWith("pult-") && n !== VERZIO).map(n => caches.delete(n)))).then(() => self.clients.claim())));
self.addEventListener("fetch", e => {
  const u = new URL(e.request.url);
  if (e.request.method !== "GET" || u.origin !== location.origin) return;   // az élő adat mindig a netről jön
  e.respondWith(fetch(e.request.url, { cache: "no-cache" }).then(r => { if (r.ok) { const m = r.clone(); caches.open(VERZIO).then(c => c.put(e.request, m)); } return r; }).catch(() => caches.match(e.request).then(r => r || caches.match("index.html"))));
});
const NEV = { XAUUSD: "Arany", XAGUSD: "Ezüst", SPOTCRUDE: "WTI olaj", US500: "S&P 500", NAS100: "Nasdaq 100", US30: "Dow Jones", GER40: "DAX 40", UK100: "FTSE 100", JPN225: "Nikkei 225", BTCUSD: "Bitcoin", ETHUSD: "Ethereum" };
const nev = k => NEV[k] || k.slice(0, 3) + "/" + k.slice(3), sz = x => x.toLocaleString("hu-HU", { maximumSignificantDigits: 6 });
async function szovegek() {   // a push üres, a részleteket a szervertől kérjük
  const v = await (await fetch(SZERVER + "/piacok.json", { cache: "no-store" })).json();
  if (!v.hirek?.length || v.proba > v.hirT) return [{ c: "Működik az értesítés", s: "Ilyen üzenet jön, ha egy piacon lezárt a jelgyertya.", id: "proba" }];
  return v.hirek.slice(0, 5).map(h => ({ c: `${nev(h.k)}: ${h.ir > 0 ? "vételi" : "short"} jel`, s: `${h.mas ? "Stop távolsága" : `Ár ${sz(h.be)}, stop távolsága`}: ${sz(Math.abs(h.be - h.stop))}. Nyisd meg a pultot, és ellenőrizd, mielőtt belépsz.`, id: h.k + h.t }));
}
self.addEventListener("push", e => e.waitUntil(szovegek().catch(() => [{ c: "Új jel a pulton", s: "Nyisd meg az appot a részletekért.", id: "uj" }])
  .then(l => Promise.all(l.map(x => self.registration.showNotification(x.c, { body: x.s, icon: "pult-192.png", badge: "pult-192.png", tag: x.id, lang: "hu" }))))));
self.addEventListener("notificationclick", e => { e.notification.close(); e.waitUntil(self.clients.matchAll({ type: "window" }).then(l => { const n = l.find(c => c.url.includes("/pult/")); return n ? n.focus() : self.clients.openWindow("./"); })); });
