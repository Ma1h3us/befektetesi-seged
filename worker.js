// AI kereskedőasztal – a nyolc ügynök Cloudflare Workers változata (papírpénz, valódi pénz nem mozog).
// Az időzítő percenként indít egy kört. Az állapotot egy Durable Object őrzi, és ő dolgozik a körökben is.
//   GET  /allapot.json  az asztal állapota (ezt mutatja az asztal.html)
//   POST /kor           azonnal lefuttat egy kört (legfeljebb 20 másodpercenként egyet)

const KRAKEN = "https://api.kraken.com/0/public";
const FX = "https://api.frankfurter.dev/v1";

const PIACOK = [
  { k: "BTC", nev: "BTC/USD", kr: "XBTUSD", kulcs: ["XXBTZUSD", "XBTUSD"] },
  { k: "ETH", nev: "ETH/USD", kr: "ETHUSD", kulcs: ["XETHZUSD", "ETHUSD"] },
  { k: "SOL", nev: "SOL/USD", kr: "SOLUSD", kulcs: ["SOLUSD"] },
  { k: "XRP", nev: "XRP/USD", kr: "XRPUSD", kulcs: ["XXRPZUSD", "XRPUSD"] },
  { k: "ADA", nev: "ADA/USD", kr: "ADAUSD", kulcs: ["ADAUSD"] },
  { k: "DOGE", nev: "DOGE/USD", kr: "XDGUSD", kulcs: ["XDGUSD", "XXDGZUSD"] },
  { k: "AVAX", nev: "AVAX/USD", kr: "AVAXUSD", kulcs: ["AVAXUSD"] },
  { k: "LINK", nev: "LINK/USD", kr: "LINKUSD", kulcs: ["LINKUSD"] },
  { k: "DOT", nev: "DOT/USD", kr: "DOTUSD", kulcs: ["DOTUSD"] },
  { k: "LTC", nev: "LTC/USD", kr: "LTCUSD", kulcs: ["XLTCZUSD", "LTCUSD"] },
  { k: "XAU", nev: "Arany/USD", kr: "PAXGUSD", kulcs: ["PAXGUSD"] },
  { k: "EUR", nev: "EUR/USD", fx: true }];
// Bátrabb tesztbeállítás: 1 órás gyertyák, 2% kockázat, legfeljebb 5 pozíció, egyenként 25%.
const KEZDO = 10000, DIJ = 0.0015, KOCKAZAT = 0.02, MAX_POZ = 5, MAX_SULY = 0.25, NAPI_LIMIT = 0.06;
const GYERTYA_PERC = 5, GYERTYA_KORONKENT = 4, KEZI_SZUNET_MP = 20;

// ---------- segédek ----------
const varj = ms => new Promise(r => setTimeout(r, ms));
const szam = (x, d = 2) => x.toLocaleString("hu-HU", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/\u00a0/g, " ").replace("-", "−");
const arF = (m, x) => m.k === "EUR" ? szam(x, 5) : szam(x, x < 10 ? 4 : 2);
const usd = x => szam(x) + " $";
const szaz = x => (x >= 0 ? "+" : "") + szam(x * 100, 2) + "%";
const budapestNap = t => new Date(t).toLocaleDateString("hu-HU", { timeZone: "Europe/Budapest" });
const sma = (a, n) => a.length < n ? null : a.slice(-n).reduce((s, x) => s + x, 0) / n;
function atr(b, n = 14) {
  if (b.length < n + 1) return null;
  let s = 0;
  for (let i = b.length - n; i < b.length; i++) s += Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
  return s / n;
}
function rsi(c, n = 14) {
  if (c.length < n + 1) return null;
  let f = 0, l = 0;
  for (let i = c.length - n; i < c.length; i++) { const d = c[i] - c[i - 1]; if (d > 0) f += d; else l -= d; }
  return l === 0 ? 100 : 100 - 100 / (1 + f / l);
}
async function json(url) {
  const r = await fetch(url, { headers: { "User-Agent": "ai-kereskedoasztal (papirkereskedes)" } });
  if (!r.ok) throw new Error(`hiba ${r.status}`);
  const j = await r.json();
  if (Array.isArray(j.error) && j.error.length) throw new Error(j.error.join(", "));
  return j;
}

const ures = () => ({
  v: 1, keszpenz: KEZDO, pozik: [], kotesek: [], naplo: [], gorbe: [[Date.now(), KEZDO, KEZDO]], elemzes: null,
  napKezd: null, nap: null, lehul: {}, bench: null, megb: [], indulas: Date.now(), kor: 0, utolsoKor: [], arak: {}, fal: {} });

// Egy teljes kör: A az állapot, GY a gyertyák piaconként ({bars, ido, ido_kod}). Visszaadja a frissült piacokat.
async function korFut(A, GY) {
  const ARAK = A.arak = A.arak || {};
  const ar = k => ARAK[k]?.ar ?? GY[k]?.bars?.at(-1)?.c ?? null;
  const egyenleg = () => A.keszpenz + A.pozik.reduce((s, p) => s + p.db * (ar(p.k) ?? p.be), 0);
  const frissult = [];
  let korUzenetek = [], kotes = false, hiba = false;
  const mond = (ag, msg) => korUzenetek.push({ ag, msg });
  function megb(m) {
    A.megb.unshift({ id: Date.now().toString(36) + Math.random().toString(36).slice(2, 5), t: Date.now(), ...m });
    A.megb = A.megb.slice(0, 30);
  }

  async function arakLe() {
    const kr = PIACOK.filter(m => m.kr);
    const j = await json(`${KRAKEN}/Ticker?pair=${kr.map(m => m.kr).join(",")}`);
    for (const m of kr) {
      const kulcs = [...m.kulcs, m.kr].find(k => j.result[k]);
      const t = kulcs && j.result[kulcs];
      if (!t) continue;
      const most = parseFloat(t.c[0]), nyito = parseFloat(t.o);
      ARAK[m.k] = { ar: most, valt: nyito ? most / nyito - 1 : 0 };
    }
  }
  // Körönként csak néhány, a legrégebben frissített grafikont tölti újra, hogy kevés lekérés legyen.
  async function gyertyakLe() {
    const sor = PIACOK.filter(m => !GY[m.k] || Date.now() - GY[m.k].ido > (m.fx ? 60 : GYERTYA_PERC) * 60e3)
      .sort((a, b) => (GY[a.k]?.ido || 0) - (GY[b.k]?.ido || 0)).slice(0, GYERTYA_KORONKENT);
    for (const m of sor) {
      if (m.fx) {
        const tol = new Date(Date.now() - 200 * 864e5).toISOString().slice(0, 10);
        const j = await json(`${FX}/${tol}..?from=EUR&to=USD`);
        const bars = Object.entries(j.rates).map(([d, r]) => ({ t: Date.parse(d), o: r.USD, h: r.USD, l: r.USD, c: r.USD }));
        bars.forEach((x, i) => { if (i) { x.o = bars[i - 1].c; x.h = Math.max(x.o, x.c); x.l = Math.min(x.o, x.c); } });
        GY[m.k] = { bars, ido: Date.now(), ido_kod: "1 nap" };
        if (bars.length > 1) ARAK[m.k] = { ar: bars.at(-1).c, valt: bars.at(-1).c / bars.at(-2).c - 1 };
      } else {
        const j = await json(`${KRAKEN}/OHLC?pair=${m.kr}&interval=60&since=${Math.floor(Date.now() / 1000) - 201 * 3600}`);
        const kulcs = Object.keys(j.result).find(k => k !== "last");
        const bars = j.result[kulcs].slice(-200).map(r => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4] }));
        GY[m.k] = { bars, ido: Date.now(), ido_kod: "1 óra" };
        await varj(300);
      }
      frissult.push(m.k);
    }
    return sor.length;
  }

  const LEPESEK = [
    ["gyujto", async c => {
      await arakLe();
      let uj = 0;
      try { uj = await gyertyakLe(); } catch (e) { c.gyHiba = e.message; }
      const b = ARAK.BTC;
      mond("gyujto", (b ? `BTC ${szam(b.ar, 0)} $ · ` : "") + `${Object.keys(ARAK).length} piac frissítve` + (uj ? `, ${uj} grafikon újratöltve` : "") + (c.gyHiba ? ` (grafikon: ${c.gyHiba})` : ""));
    }],
    ["hir", async c => {
      const v = PIACOK.map(m => ARAK[m.k]?.valt).filter(x => x != null);
      const atl = v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0;
      c.ideges = PIACOK.filter(m => Math.abs(ARAK[m.k]?.valt ?? 0) > 0.06).map(m => m.k);
      const hang = atl > 0.01 ? "derűs" : atl < -0.01 ? "borús" : "semleges";
      mond("hir", `Hangulat: ${hang} (${szaz(atl)} ma)` + (c.ideges.length ? ` · ideges: ${c.ideges.join(", ")}` : ""));
    }],
    ["szken", async c => {
      const jelek = [];
      for (const m of PIACOK) {
        const b = GY[m.k]?.bars, p = ar(m.k);
        if (!b || b.length < 55 || !p || Date.now() - GY[m.k].ido > 2 * 3600e3) continue;
        if (A.pozik.some(x => x.k === m.k) || (A.lehul[m.k] && A.lehul[m.k] >= b.at(-1).t)) continue;
        const zart = b.slice(0, -1), cs = Math.max(...zart.slice(-20).map(x => x.h));
        const s50 = sma(zart.map(x => x.c), 50), at = atr(zart);
        if (!at || !s50) continue;
        const pont = Math.round(Math.max(0, Math.min(100, 50 + 25 * (p - cs) / at + 20 * (p / s50 - 1) / (at / p) / 10)));
        jelek.push({ m, p, cs, s50, at, pont, jo: p > cs && p > s50 });
      }
      const jok = jelek.filter(x => x.jo).sort((a, b) => b.pont - a.pont);
      c.jel = jok[0] || null;
      if (c.jel) mond("szken", `${c.jel.m.nev}: kitörés ${arF(c.jel.m, c.jel.cs)} fölé, pontszám ${c.jel.pont}`);
      else {
        const kozel = jelek.sort((a, b) => (b.p / b.cs) - (a.p / a.cs))[0];
        mond("szken", kozel ? `Nincs jel. Legközelebb: ${kozel.m.nev}, ${szaz(kozel.p / kozel.cs - 1)} a csúcstól` : "Nincs elég adat a jelhez.");
      }
    }],
    ["kotek", async c => {
      const j = c.jel;
      if (!j) {
        const p = A.pozik[0];
        mond("kotek", p ? (ar(p.k) < p.be ? `A ${p.k} még mindig a belépő alatt van. Mondtam.` : `A ${p.k} pluszban van, de ez még semmit nem jelent.`)
          : ["Jel nélkül nincs mibe belekötnöm. Ez is gyanús.", "A semmittevés is döntés. Most jó döntés.", "Ha nincs jel, ne találjunk ki egyet."][A.kor % 3]);
        return;
      }
      const zart = GY[j.m.k].bars.slice(0, -1), r = rsi([...zart.map(x => x.c), j.p]);
      let nem = null;
      if (r > 85) nem = `túlvett (RSI ${szam(r, 0)})`;
      else if ((j.p - j.s50) / j.at > 9) nem = "túl messzire futott az átlagtól";
      else if (c.ideges.includes(j.m.k)) nem = "túl ideges ma a piac";
      j.ok = !nem;
      A.elemzes = { t: Date.now(), piac: j.m.nev, pont: j.pont, igen: !nem, ar: j.p, ok: nem || `RSI ${szam(r, 0)}, trend felfelé. Legyen, de figyelek.` };
      mond("kotek", nem ? `NEM: ${j.m.k} ${nem}.` : `IGEN, ${j.m.k} mehet. De ha rossz lesz, én szóltam.`);
    }],
    ["meret", async c => {
      const j = c.jel;
      if (!j || !j.ok) { mond("meret", "Nincs mit méreteznem."); return; }
      const eg = egyenleg(), stop = j.p - 2 * j.at;
      j.db = Math.min(eg * KOCKAZAT / (j.p - stop), eg * MAX_SULY / j.p);
      j.stop = stop;
      mond("meret", `${szam(j.db, j.p > 100 ? 5 : 2)} ${j.m.k} ≈ ${usd(j.db * j.p)}, stop ${arF(j.m, stop)}, kockázat ${usd(j.db * (j.p - stop))}`);
    }],
    ["kock", async c => {
      const j = c.jel, eg = egyenleg(), ma = budapestNap(Date.now());
      if (A.nap !== ma) { A.nap = ma; A.napKezd = eg; }
      const napi = eg / A.napKezd - 1;
      if (!j || !j.ok) { mond("kock", `Rendben. Napi eredmény ${szaz(napi)}, ${A.pozik.length} nyitott pozíció.`); return; }
      let nem = null;
      if (A.pozik.length >= MAX_POZ) nem = `már ${MAX_POZ} pozíció nyitva`;
      else if (napi <= -NAPI_LIMIT) nem = `ma már ${szam(NAPI_LIMIT * 100, 0)}%-ot buktunk, mára elég`;
      else if (A.keszpenz < j.db * j.p * (1 + DIJ)) nem = "nincs rá elég készpénz";
      j.mehet = !nem;
      mond("kock", nem ? `NEM. ${nem[0].toUpperCase() + nem.slice(1)}.` : "Átengedem. Tőkeáttétel nincs, a stop a helyén.");
    }],
    ["vegre", async c => {
      const lepes = [];
      for (const p of [...A.pozik]) {
        const most = ar(p.k), m = PIACOK.find(x => x.k === p.k), b = GY[p.k]?.bars;
        if (!most) continue;
        p.csucs = Math.max(p.csucs, most);
        const at = b ? atr(b.slice(0, -1)) : null;
        if (at) p.stop = Math.max(p.stop, p.csucs - 2.5 * at);
        if (most <= p.stop) {
          const ki = most * (1 - DIJ), pnl = p.db * (ki - p.be);
          A.keszpenz += p.db * ki;
          A.pozik = A.pozik.filter(x => x !== p);
          A.kotesek.unshift({ k: p.k, nev: m.nev, be: p.be, ki, db: p.db, pnl, t: Date.now() });
          A.kotesek = A.kotesek.slice(0, 50);
          if (b) A.lehul[p.k] = b.at(-1).t;
          lepes.push(`${p.k} zárva ${arF(m, most)}-n, ${pnl >= 0 ? "+" : ""}${usd(pnl)}`);
          megb({ tip: "ELADÁS", k: p.k, ar: most });
        }
      }
      const j = c.jel;
      if (j && j.ok && j.mehet) {
        const be = j.p * (1 + DIJ);
        A.keszpenz -= j.db * be;
        A.pozik.push({ k: j.m.k, db: j.db, be, stop: j.stop, csucs: j.p, t: Date.now() });
        lepes.push(`Vétel: ${szam(j.db, j.p > 100 ? 5 : 2)} ${j.m.k} ${arF(j.m, j.p)}-n`);
        megb({ tip: "VÉTEL", k: j.m.k, ar: j.p, suly: j.db * j.p / egyenleg(), stop: j.stop });
      }
      kotes = lepes.length > 0;
      mond("vegre", kotes ? lepes.join(" · ") : "Nincs teendő, a stopok a helyükön.");
    }],
    ["fonok", async c => {
      const eg = egyenleg();
      if (!A.bench && ar("BTC")) A.bench = { t: Date.now(), btc: ar("BTC") };
      if (kotes || Date.now() - (A.gorbe.at(-1)?.[0] || 0) > 10 * 60e3) {
        const tart = A.bench && ar("BTC") ? KEZDO * ar("BTC") / A.bench.btc : KEZDO;
        A.gorbe.push([Date.now(), Math.round(eg * 100) / 100, Math.round(tart * 100) / 100]);
        // hosszú futásnál a régi felét ritkítja, így a görbe eleje sem vész el
        if (A.gorbe.length > 2000) A.gorbe = A.gorbe.filter((_, i) => i === 0 || i >= 1000 || i % 2 === 0);
      }
      mond("fonok", `Egyenleg ${usd(eg)} (${szaz(eg / KEZDO - 1)}), ${A.pozik.length} nyitott pozíció. Folytatjuk.`);
    }]];

  A.kor = (A.kor || 0) + 1;
  const c = {}, t = Date.now();
  for (const [id, fn] of LEPESEK) {
    try { await fn(c); }
    catch (e) { hiba = true; mond(id, "Hiba: " + e.message); if (id === "gyujto") break; }   // friss ár nélkül nincs kötés
  }
  A.utolsoKor = korUzenetek;
  // naplóba kerül: minden kötés, minden új jel (ugyanaz a jel óránként egyszer), a hiba kezdete, és negyedóránként egy csendes kör
  const jel = c.jel ? [c.jel.m.k, !!c.jel.ok, !!c.jel.mehet].join(":") : "";
  const ujJel = jel && (!A.jel || A.jel.mi !== jel || t - A.jel.t > 3600e3);
  if (ujJel) A.jel = { mi: jel, t };
  if (kotes || ujJel || (hiba && !A.hibas) || Date.now() - (A.naplo[0]?.t || 0) > 14 * 60e3) {
    A.naplo.unshift(...korUzenetek.slice().reverse().map(u => ({ t, ...u })));
    A.naplo = A.naplo.slice(0, 200);
  }
  A.hibas = hiba;
  A.fal = Object.fromEntries(PIACOK.filter(m => GY[m.k]).map(m => [m.k, { ido_kod: GY[m.k].ido_kod,
    bars: GY[m.k].bars.slice(-40).map(b => [b.t, +b.o.toPrecision(7), +b.h.toPrecision(7), +b.l.toPrecision(7), +b.c.toPrecision(7)]) }]));
  A.egyenleg = egyenleg();
  A.frissitve = Date.now();
  return frissult;
}

// ---------- az asztal őre ----------
export class Asztal {
  constructor(state) { this.tar = state.storage; this.fut = null; }

  async kor(kezi) {
    if (this.fut) return this.fut;                       // ha épp fut egy kör, azt várja meg
    this.fut = (async () => {
      const A = (await this.tar.get("allapot")) || ures();
      if (kezi && A.frissitve && Date.now() - A.frissitve < KEZI_SZUNET_MP * 1000) return A;
      const GY = {};
      for (const m of PIACOK) { const g = await this.tar.get("gy:" + m.k); if (g) GY[m.k] = g; }
      const frissult = await korFut(A, GY);
      for (const k of frissult) await this.tar.put("gy:" + k, GY[k]);
      await this.tar.put("allapot", A);
      return A;
    })();
    try { return await this.fut; } finally { this.fut = null; }
  }

  async fetch(keres) {
    const ut = new URL(keres.url).pathname;
    if (ut === "/idozito") { await this.kor(false); return new Response("ok"); }
    if (ut === "/kor") return Response.json(await this.kor(true));
    const A = await this.tar.get("allapot");
    return A ? Response.json(A) : Response.json({ uzenet: "Az első kör még nem futott le." }, { status: 404 });
  }
}

const FEJ = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
const asztal = env => env.ASZTAL.get(env.ASZTAL.idFromName("fo"));

export default {
  async scheduled(esemeny, env) { await asztal(env).fetch("https://asztal/idozito"); },

  async fetch(keres, env) {
    const ut = new URL(keres.url).pathname;
    let v;
    if (keres.method === "GET" && ut === "/allapot.json") v = await asztal(env).fetch("https://asztal/allapot.json");
    else if (keres.method === "POST" && ut === "/kor") v = await asztal(env).fetch("https://asztal/kor", { method: "POST" });
    else if (keres.method === "GET" && ut === "/") return new Response("Az AI kereskedőasztal szervere működik.", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    else return new Response("Nincs ilyen oldal.", { status: 404, headers: FEJ });
    v = new Response(v.body, v);
    for (const [k, e] of Object.entries(FEJ)) v.headers.set(k, e);
    return v;
  }
};
