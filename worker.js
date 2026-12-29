// AI kereskedőasztal – a nyolc ügynök Cloudflare Workers változata (papírpénz, valódi pénz nem mozog).
// Az időzítő percenként indít egy kört. Az állapotot egy Durable Object őrzi, és ő dolgozik a körökben is.
//   GET  /allapot.json  az asztal állapota (ezt mutatja az asztal.html)
//   GET  /teszt         a két stratégia visszatesztje az elmúlt kb. 30 nap valódi árain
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
// Bátrabb tesztbeállítás: 1 órás gyertyák, 2% kockázat, legfeljebb 3 pozíció, egyenként 25%; a maradék kb. 25% tartalék.
const KEZDO = 50,   // induló virtuális pénz dollárban: akkora, amekkorával élesben is indulna
   DIJ = 0.0015, KOCKAZAT = 0.02, MAX_POZ = 3, MAX_SULY = 0.25, NAPI_LIMIT = 0.06;
// Esésvétel: visszapattanásra játszik, fix céllal, szoros stoppal, legfeljebb egy napig tartja.
const ESES_RSI = 35, ESES_CEL_R = 1.5, ESES_MAX_ORA = 24, ESES_SZUNET_ORA = 3;
// Csere: ha minden hely tele van, egy erős új jelért eladja a leggyengébb, egy helyben álló pozíciót.
const CSERE_PONT = 65, CSERE_MAX_R = 0.3, CSERE_MIN_ORA = 2, CSERE_SZUNET_ORA = 1, CSERE_NAPI = 4;
// "Mi lett volna, ha": ugyanezek a kötések tőkeáttétellel, csak papíron. A kölcsön díja 8 óránként 0,01%.
const TK = 10, TK_KAMAT_ORA = 0.0001 / 8, TK_NULLA = 0.01;
// "Mindent vagy semmit" fogadás, csak papíron: 10 $ tét 10×-es tőkeáttétellel, siker +2 $, bukás −10 $ (díjakkal együtt).
const FOG = { tet: 10, nyer: 2, x: 10 };
const fogSzint = (be, nyer = FOG.nyer, veszt = FOG.tet) => { const d = 2 * DIJ, m = FOG.tet * FOG.x; return { cel: be * (1 + nyer / m + d), buko: be * (1 - veszt / m + d) }; };
const GYERTYA_PERC = 5, GYERTYA_KORONKENT = 4, KEZI_SZUNET_MP = 20;

// ---------- segédek ----------
const varj = ms => new Promise(r => setTimeout(r, ms));
const szam = (x, d = 2) => x.toLocaleString("hu-HU", { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/\u00a0/g, " ").replace("-", "−");
const arF = (m, x) => m.k === "EUR" ? szam(x, 5) : szam(x, x < 10 ? 4 : 2);
const usd = x => szam(x, x !== 0 && Math.abs(x) < 1 ? 3 : 2) + " $";
// darabszám 4 értékes jegyre, mert 12 dollárért néha csak 0,0002 BTC jön ki
const dbF = x => szam(x, x > 0 ? Math.min(8, Math.max(0, 3 - Math.floor(Math.log10(x)))) : 0);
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

// A két stratégia jele a lezárt gyertyákból (z) és a mostani árból (p). Az élő asztal és a visszateszt is ezt használja.
function jelKeres(z, p, fx) {
  if (z.length < 54) return { ki: null, es: null };
  const at = atr(z), zc = z.map(x => x.c), s50 = sma(zc, 50), cs = Math.max(...z.slice(-20).map(x => x.h));
  if (!at) return { ki: null, es: null };
  const ki = { strat: "kitores", p, cs, s50, at, stop: p - 2 * at, jo: p > cs && p > s50,
    pont: Math.round(Math.max(0, Math.min(100, 50 + 25 * (p - cs) / at + 2 * (p - s50) / at))) };
  let es = null;
  if (!fx) {
    // túladott volt az utolsó 3 gyertya valamelyikén, és most az ár az előző gyertya csúcsa fölé fordult
    const r = Math.min(rsi(zc), rsi(zc.slice(0, -1)), rsi(zc.slice(0, -2))), fordulo = z.at(-1).h;
    const alja = Math.min(...z.slice(-6).map(x => x.l)) - 0.25 * at;
    const tav = Math.min(2.5 * at, Math.max(0.8 * at, p - alja)), stop = p - tav;
    es = { strat: "eses", p, at, s50, r, fordulo, stop, cel: p + ESES_CEL_R * tav, jo: r <= ESES_RSI && p > fordulo && p < s50,
      pont: Math.round(Math.max(0, Math.min(100, 40 + 1.2 * (ESES_RSI - r) + 4 * Math.min(5, (s50 - p) / at)))) };
  }
  return { ki, es };
}
// A cserére jelölhető leggyengébb pozíció: elég régi, és a kockázatához képest alig haladt előre (R).
function gyenge(pozik, arFn, most) {
  return pozik.map(p => ({ p, r: ((arFn(p.k) ?? p.be) - p.be) / (p.r0 || Math.max(1e-12, p.be - p.stop)) }))
    .filter(x => most - x.p.t >= CSERE_MIN_ORA * 3600e3 && x.r < CSERE_MAX_R).sort((a, b) => a.r - b.r)[0] || null;
}
const NEVELO = k => ["ETH", "XRP", "ADA", "AVAX", "LTC", "XAU", "EUR"].includes(k) ? "Az" : "A";
const STRAT = { kitores: "kitörés", eses: "esésvétel" };

const ures = () => ({
  v: 1, kezdo: KEZDO, keszpenz: KEZDO, pozik: [], kotesek: [], naplo: [], gorbe: [[Date.now(), KEZDO, KEZDO]], elemzes: null,
  napKezd: null, nap: null, lehul: {}, bench: null, megb: [], indulas: Date.now(), kor: 0, utolsoKor: [], arak: {}, fal: {} });

// Egy teljes kör: A az állapot, GY a gyertyák piaconként ({bars, ido, ido_kod}). Visszaadja a frissült piacokat.
async function korFut(A, GY) {
  const ARAK = A.arak = A.arak || {};
  const ar = k => ARAK[k]?.ar ?? GY[k]?.bars?.at(-1)?.c ?? null;
  const egyenleg = () => A.keszpenz + A.pozik.reduce((s, p) => s + p.db * (ar(p.k) ?? p.be), 0);
  const frissult = [];
  let korUzenetek = [], kotes = false, hiba = false;
  const mond = (ag, msg, k) => korUzenetek.push(k ? { ag, msg, k } : { ag, msg });   // k: melyik piacról szól, ezt mutatja a grafikon
  // a stopjához vagy céljához legközelebbi nyitott pozíció
  const elen = () => A.pozik.map(p => { const x = ar(p.k) ?? p.be; return [p.k, Math.min(x / p.stop - 1, p.cel ? p.cel / x - 1 : 9)]; }).sort((a, b) => a[1] - b[1])[0]?.[0];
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
      mond("gyujto", (b ? `BTC ${szam(b.ar, 0)} $ · ` : "") + `${Object.keys(ARAK).length} piac frissítve` + (uj ? `, ${uj} grafikon újratöltve` : "") + (c.gyHiba ? ` (grafikon: ${c.gyHiba})` : ""), "BTC");
    }],
    ["hir", async c => {
      const v = PIACOK.map(m => ARAK[m.k]?.valt).filter(x => x != null);
      const atl = v.length ? v.reduce((s, x) => s + x, 0) / v.length : 0;
      c.ideges = PIACOK.filter(m => Math.abs(ARAK[m.k]?.valt ?? 0) > 0.06).map(m => m.k);
      const hang = atl > 0.01 ? "derűs" : atl < -0.01 ? "borús" : "semleges";
      mond("hir", `Hangulat: ${hang} (${szaz(atl)} ma)` + (c.ideges.length ? ` · ideges: ${c.ideges.join(", ")}` : ""), PIACOK.map(m => [m.k, Math.abs(ARAK[m.k]?.valt ?? 0)]).sort((a, b) => b[1] - a[1])[0][0]);
    }],
    ["szken", async c => {
      const teli = A.pozik.length >= MAX_POZ;
      const jok = [];
      let csucs = null, eses = null;
      for (const m of PIACOK) {
        const b = GY[m.k]?.bars, p = ar(m.k);
        if (!b || b.length < 55 || !p || Date.now() - GY[m.k].ido > 2 * 3600e3) continue;
        if (A.pozik.some(x => x.k === m.k) || (A.lehul[m.k] && A.lehul[m.k] >= b.at(-1).t)) continue;
        const { ki, es } = jelKeres(b.slice(0, -1), p, m.fx);
        for (const x of [ki, es]) if (x?.jo) jok.push({ m, ...x });
        if (ki && (!csucs || p / ki.cs > csucs.p / csucs.cs)) csucs = { m, ...ki };
        if (es && (!eses || es.r < eses.r)) eses = { m, ...es };
      }
      jok.sort((a, b) => b.pont - a.pont);
      const j = c.jel = jok[0] || null;
      if (j) mond("szken", j.strat === "eses" ? `${j.m.nev}: beesett (RSI ${szam(j.r, 0)}) és fordul felfelé, pontszám ${j.pont}` : `${j.m.nev}: kitörés ${arF(j.m, j.cs)} fölé, pontszám ${j.pont}`, j.m.k);
      else if (teli) mond("szken", `Megvan a ${MAX_POZ} pozíció, de jobb jelet keresek cserére.` + (eses && eses.r <= ESES_RSI ? ` ${eses.m.nev} beesett, a fordulásra várok.` : csucs ? ` Csúcshoz legközelebb ${csucs.m.nev} (${szaz(csucs.p / csucs.cs - 1)}).` : ""), (eses && eses.r <= ESES_RSI ? eses : csucs)?.m.k);
      else if (eses && eses.r <= ESES_RSI) mond("szken", `${eses.m.nev} beesett (RSI ${szam(eses.r, 0)}), de még nem fordult. Vétel ${arF(eses.m, eses.fordulo)} fölött.`, eses.m.k);
      else mond("szken", csucs ? `Nincs jel. Csúcshoz legközelebb ${csucs.m.nev} (${szaz(csucs.p / csucs.cs - 1)})` + (eses ? `, legjobban beesve ${eses.m.nev} (RSI ${szam(eses.r, 0)})` : "") : "Nincs elég adat a jelhez.", csucs?.m.k);
    }],
    ["kotek", async c => {
      const j = c.jel;
      if (!j) {
        const p = A.pozik[0];
        mond("kotek", p ? (ar(p.k) < p.be ? `${NEVELO(p.k)} ${p.k} még mindig a belépő alatt van. Mondtam.` : `${NEVELO(p.k)} ${p.k} pluszban van, de ez még semmit nem jelent.`)
          : ["Jel nélkül nincs mibe belekötnöm. Ez is gyanús.", "A semmittevés is döntés. Most jó döntés.", "Ha nincs jel, ne találjunk ki egyet."][A.kor % 3], p?.k ?? c.latott);
        return;
      }
      const zart = GY[j.m.k].bars.slice(0, -1), r = rsi([...zart.map(x => x.c), j.p]);
      let nem = null;
      if (j.strat === "eses") {
        if ((ARAK[j.m.k]?.valt ?? 0) < -0.12) nem = "ez nem beesés, ez szabadesés";
        else if (j.cel / j.p - 1 < 6 * DIJ) nem = "túl kicsi a várható nyereség, a díj megenné";
      } else if (r > 85) nem = `túlvett (RSI ${szam(r, 0)})`;
      else if ((j.p - j.s50) / j.at > 9) nem = "túl messzire futott az átlagtól";
      else if (c.ideges.includes(j.m.k)) nem = "túl ideges ma a piac";
      j.ok = !nem;
      A.elemzes = { t: Date.now(), piac: j.m.nev, pont: j.pont, igen: !nem, ar: j.p, strat: j.strat,
        ok: nem || (j.strat === "eses" ? `Beesett, RSI ${szam(j.r, 0)} volt, most fordul. Cél ${arF(j.m, j.cel)}.` : `Kitörés, RSI ${szam(r, 0)}, trend felfelé. Legyen, de figyelek.`) };
      mond("kotek", nem ? `NEM: ${j.m.k}: ${nem}.` : j.strat === "eses" ? `IGEN, ${j.m.k} mehet. De eső késbe nyúlunk, stop nélkül ne.` : `IGEN, ${j.m.k} mehet. De ha rossz lesz, én szóltam.`, j.m.k);
    }],
    ["meret", async c => {
      const j = c.jel;
      if (!j || !j.ok) { mond("meret", "Nincs mit méreteznem.", c.latott); return; }
      const eg = egyenleg(), stop = j.stop;
      j.db = Math.min(eg * KOCKAZAT / (j.p - stop), eg * MAX_SULY / j.p);
      mond("meret", `${dbF(j.db)} ${j.m.k} ≈ ${usd(j.db * j.p)}, stop ${arF(j.m, stop)}, kockázat ${usd(j.db * (j.p - stop))}`, j.m.k);
    }],
    ["kock", async c => {
      const j = c.jel, eg = egyenleg(), ma = budapestNap(Date.now());
      if (A.nap !== ma) { A.nap = ma; A.napKezd = eg; }
      const napi = eg / A.napKezd - 1;
      if (!j || !j.ok) { mond("kock", `Rendben. Napi eredmény ${szaz(napi)}, ${A.pozik.length} nyitott pozíció.`); return; }
      let nem = null;
      let ki = null;
      if (A.pozik.length >= MAX_POZ) {
        const t = Date.now(), cs = A.cserek = (A.cserek || []).filter(x => t - x < 24 * 3600e3);
        ki = gyenge(A.pozik, ar, t);
        if (j.pont < CSERE_PONT) nem = `mind a ${MAX_POZ} hely tele van, és ez a jel nem elég erős a cseréhez (${j.pont} pont)`;
        else if (!ki) nem = `mind a ${MAX_POZ} hely tele van, és egyik pozíció sem elég gyenge vagy régi a cseréhez`;
        else if (cs.length && t - cs.at(-1) < CSERE_SZUNET_ORA * 3600e3) nem = "nemrég cseréltünk, előbb várjunk egy órát";
        else if (cs.length >= CSERE_NAPI) nem = `ma már ${CSERE_NAPI} csere volt, a díjak elvinnék a hasznot`;
      }
      if (!nem && napi <= -NAPI_LIMIT) nem = `ma már ${szam(NAPI_LIMIT * 100, 0)}%-ot buktunk, mára elég`;
      else if (!nem && A.keszpenz + (ki ? ki.p.db * (ar(ki.p.k) ?? 0) * (1 - DIJ) : 0) < j.db * j.p * (1 + DIJ)) nem = "nincs rá elég készpénz";
      j.mehet = !nem;
      if (j.mehet && ki) j.csere = ki.p.k;
      mond("kock", nem ? `NEM. ${nem[0].toUpperCase() + nem.slice(1)}.` : j.csere ? `Csere: kiszáll ${j.csere}, mert egy helyben áll, és bejön ${j.m.k}.` : "Átengedem. Tőkeáttétel nincs, a stop a helyén.", j.m.k);
    }],
    ["vegre", async c => {
      const lepes = [];
      let erintett = null;
      for (const p of [...A.pozik]) {
        const most = ar(p.k), m = PIACOK.find(x => x.k === p.k), b = GY[p.k]?.bars;
        if (!most) continue;
        p.csucs = Math.max(p.csucs, most);
        const st = p.strat || "kitores", at = b ? atr(b.slice(0, -1)) : null;
        if (st === "kitores" && at) p.stop = Math.max(p.stop, p.csucs - 2.5 * at);
        const ok = most <= p.stop ? "stop" : p.cel && most >= p.cel ? "cél" : st === "eses" && Date.now() - p.t > ESES_MAX_ORA * 3600e3 ? "lejárt" : c.jel?.mehet && c.jel.csere === p.k ? "csere" : null;
        if (ok) {
          const ki = most * (1 - DIJ), pnl = p.db * (ki - p.be);
          A.keszpenz += p.db * ki;
          A.pozik = A.pozik.filter(x => x !== p);
          A.kotesek.unshift({ k: p.k, nev: m.nev, be: p.be, ki, db: p.db, pnl, t: Date.now(), strat: st, ok });
          const e = (A.strat = A.strat || {})[st] = A.strat[st] || { n: 0, nyert: 0, pnl: 0 };
          e.n++; e.pnl += pnl; if (pnl > 0) e.nyert++;
          A.kotesek = A.kotesek.slice(0, 50);
          if (b) A.lehul[p.k] = b.at(-1).t + (st === "eses" ? ESES_SZUNET_ORA * 3600e3 : 0);
          erintett = p.k;
          lepes.push(`${p.k} zárva (${ok}) ${arF(m, most)}-n, ${pnl >= 0 ? "+" : ""}${usd(pnl)}`);
          megb({ tip: "ELADÁS", k: p.k, ar: most });
        }
      }
      const j = c.jel;
      if (j && j.ok && j.mehet && A.pozik.length < MAX_POZ) {
        if (j.csere) A.cserek.push(Date.now());
        const be = j.p * (1 + DIJ);
        A.keszpenz -= j.db * be;
        A.pozik.push({ k: j.m.k, db: j.db, be, stop: j.stop, csucs: j.p, t: Date.now(), strat: j.strat, r0: be - j.stop, ...(j.cel ? { cel: j.cel } : {}) });
        erintett = j.m.k;
        lepes.push(`Vétel (${STRAT[j.strat]}): ${dbF(j.db)} ${j.m.k} ${arF(j.m, j.p)}-n`);
        megb({ tip: "VÉTEL", k: j.m.k, ar: j.p, suly: j.db * j.p / egyenleg(), stop: j.stop, strat: j.strat, ...(j.cel ? { cel: j.cel } : {}) });
      }
      kotes = lepes.length > 0;
      mond("vegre", kotes ? lepes.join(" · ") : "Nincs teendő, a stopok a helyükön.", kotes ? erintett : elen());
    }],
    ["fonok", async c => {
      const eg = egyenleg();
      if (!A.bench && ar("BTC")) A.bench = { t: Date.now(), btc: ar("BTC") };
      if (kotes || Date.now() - (A.gorbe.at(-1)?.[0] || 0) > 10 * 60e3) {
        const tart = A.bench && ar("BTC") ? KEZDO * ar("BTC") / A.bench.btc : KEZDO;
        A.gorbe.push([Date.now(), +eg.toPrecision(7), +tart.toPrecision(7)]);
        // hosszú futásnál a régi felét ritkítja, így a görbe eleje sem vész el
        if (A.gorbe.length > 2000) A.gorbe = A.gorbe.filter((_, i) => i === 0 || i >= 1000 || i % 2 === 0);
      }
      mond("fonok", `Egyenleg ${usd(eg)} (${szaz(eg / KEZDO - 1)}), ${A.pozik.length} nyitott pozíció. Folytatjuk.`);
    }]];

  A.kor = (A.kor || 0) + 1;
  const c = {}, t = Date.now();
  for (const [id, fn] of LEPESEK) {
    try { await fn(c); if (id === "szken") c.latott = korUzenetek.at(-1)?.k; }
    catch (e) { hiba = true; mond(id, "Hiba: " + e.message); if (id === "gyujto") break; }   // friss ár nélkül nincs kötés
  }
  A.utolsoKor = korUzenetek;
  // naplóba kerül: minden kötés, minden új jel (ugyanaz a jel óránként egyszer), a hiba kezdete, és negyedóránként egy csendes kör
  const jel = c.jel ? [c.jel.m.k, c.jel.strat, !!c.jel.ok, !!c.jel.mehet].join(":") : "";
  A.jelek = Object.fromEntries(Object.entries(A.jelek || {}).filter(([, x]) => t - x < 3600e3));
  const ujJel = jel && !A.jelek[jel];
  if (ujJel) A.jelek[jel] = t;
  if (kotes || ujJel || (hiba && !A.hibas) || Date.now() - (A.naplo[0]?.t || 0) > 14 * 60e3) {
    A.naplo.unshift(...korUzenetek.slice().reverse().map(u => ({ t, ...u })));
    A.naplo = A.naplo.slice(0, 200);
  }
  A.hibas = hiba;
  A.fal = Object.fromEntries(PIACOK.filter(m => GY[m.k]).map(m => [m.k, { ido_kod: GY[m.k].ido_kod,
    bars: GY[m.k].bars.slice(-72).map(b => [b.t, +b.o.toPrecision(7), +b.h.toPrecision(7), +b.l.toPrecision(7), +b.c.toPrecision(7)]) }]));
  tkFrissit(A, ar); fogFrissit(A, ar);
  A.egyenleg = egyenleg();
  A.frissitve = Date.now();
  return frissult;
}

// ---------- mi lett volna tőkeáttétellel ----------
// Pozíciónként külön fedezet: ha a veszteség majdnem eléri a betett részt, a bróker kényszerből zár.
const tkLikvid = be => be * (1 - 1 / TK + 0.005);
const tkErtek = (T, arFn) => T.kp + T.poz.reduce((s, p) => s + p.db * ((arFn(p.k) ?? p.be) - p.be), 0);
function tkIndit(A) {   // az eddigi kötésekből visszamenőleg is felépíti
  const T = { x: TK, kp: KEZDO, poz: [], latott: [], t: Date.now(), min: KEZDO, max: KEZDO, likvid: 0, nulla: null };
  const nyit = k => A.megb.find(m => m.tip === "VÉTEL" && m.k === k.k && m.t < k.t)?.t ?? k.t;
  const es = [...A.kotesek.map(k => ({ k: k.k, be: k.be, t: nyit(k), ki: k.ki, veg: k.t })), ...A.pozik.map(p => ({ k: p.k, be: p.be, t: p.t }))]
    .flatMap(x => [{ t: x.t, nyit: true, x }, ...(x.veg ? [{ t: x.veg, nyit: false, x }] : [])]).sort((a, b) => a.t - b.t || a.nyit - b.nyit);
  for (const e of es) {
    if (e.nyit) { e.x.db = TK * MAX_SULY * T.kp / e.x.be; if (!e.x.veg) T.poz.push({ k: e.x.k, t: e.x.t, be: e.x.be, db: e.x.db }); }
    else T.kp += e.x.db * (e.x.ki - e.x.be) - e.x.db * e.x.be * TK_KAMAT_ORA * (e.x.veg - e.x.t) / 3600e3;
    T.min = Math.min(T.min, T.kp); T.max = Math.max(T.max, T.kp);
  }
  T.latott = A.pozik.map(p => p.k + p.t);
  return T;
}
function tkFrissit(A, ar) {
  const T = A.tk = A.tk || tkIndit(A), t = Date.now(), ora = Math.max(0, t - T.t) / 3600e3;
  T.t = t;
  T.poz = T.poz.filter(p => {
    T.kp -= p.db * p.be * TK_KAMAT_ORA * ora;
    const el = A.pozik.some(x => x.k === p.k && x.t === p.t), most = ar(p.k) ?? p.be;
    if (el && most > tkLikvid(p.be)) return true;
    if (el) T.likvid++;
    T.kp += p.db * ((el ? most * (1 - DIJ) : A.kotesek.find(x => x.k === p.k)?.ki ?? most) - p.be);
    return false;
  });
  for (const p of A.pozik) if (!T.latott.includes(p.k + p.t) && !T.nulla) {
    const e = tkErtek(T, ar), resz = Math.min(1, p.db * p.be / (A.keszpenz + A.pozik.reduce((s, x) => s + x.db * (ar(x.k) ?? x.be), 0)));
    if (e > 0) T.poz.push({ k: p.k, t: p.t, be: p.be, db: TK * resz * e / p.be });
  }
  T.latott = A.pozik.map(p => p.k + p.t);
  T.ertek = tkErtek(T, ar);
  if (!T.nulla && T.ertek <= KEZDO * TK_NULLA) { T.nulla = t; T.kp = Math.max(0, T.ertek); T.poz = []; T.ertek = T.kp; }
  T.min = Math.min(T.min, T.ertek); T.max = Math.max(T.max, T.ertek);
}

// ---------- mindent vagy semmit ----------
function fogFrissit(A, ar) {
  const t = Date.now(), F = A.fog = A.fog || { kp: KEZDO, poz: null, nyert: 0, bukott: 0, lista: [], latott: A.pozik.map(p => p.k + p.t), indult: t };
  if (F.poz) {
    const most = ar(F.poz.k), z = fogSzint(F.poz.be), jo = most >= z.cel, rossz = most != null && most <= z.buko;
    if (jo || rossz) {
      const e = jo ? FOG.nyer : -FOG.tet;
      F.kp += e; jo ? F.nyert++ : F.bukott++;
      F.lista = [{ k: F.poz.k, t, e }, ...F.lista].slice(0, 30); F.poz = null;
    }
  }
  const uj = A.pozik.find(p => p.k !== "EUR" && !F.latott.includes(p.k + p.t));
  if (uj && !F.poz && F.kp >= FOG.tet) F.poz = { k: uj.k, be: ar(uj.k) ?? uj.be, t };
  F.latott = A.pozik.map(p => p.k + p.t);
  F.ertek = F.kp + (F.poz ? Math.max(-FOG.tet, FOG.tet * FOG.x * ((ar(F.poz.k) ?? F.poz.be) / F.poz.be - 1 - 2 * DIJ)) : 0);
}
// Ugyanez a múltra: "jatek" = 50 $-ról egyszerre egy tét, "osszes" = minden jel külön tétként, hogy a találati arány ne a szerencsén múljon.
function fogTeszt(adat, nyer, veszt) {
  const jelek = [];
  for (const k in adat) if (k !== "EUR") for (let i = 60; i < adat[k].length; i++) {
    const g = adat[k][i], z = adat[k].slice(Math.max(0, i - 199), i);
    for (const [nev, szint] of [["ki", Math.max(...z.slice(-20).map(x => x.h))], ["es", z.at(-1).h]]) {
      if (g.h <= szint) continue;
      const be = Math.max(g.o, szint * 1.0001), j = jelKeres(z, be)[nev];
      if (!j?.jo) continue;
      const c = fogSzint(be, nyer, veszt); let v = 0, e = 0;
      for (let n = i + 1; n < adat[k].length && !v; n++) {
        const h = adat[k][n];
        if (h.l <= c.buko) { v = h.t; e = -veszt; } else if (h.h >= c.cel) { v = h.t; e = nyer; }
      }
      jelek.push({ k, t: g.t, v, e }); break;
    }
  }
  jelek.sort((a, b) => a.t - b.t);
  const szabad = {}; let nyert = 0, bukott = 0, nyitva = 0, vege = 0, kp = KEZDO, jn = 0, jb = 0, min = KEZDO, max = KEZDO;
  for (const j of jelek) {
    if (!(szabad[j.k] > j.t)) { szabad[j.k] = j.v || Infinity; j.e > 0 ? nyert++ : j.e < 0 ? bukott++ : nyitva++; }
    if (vege <= j.t && kp >= veszt) { vege = j.v || Infinity; kp += j.e; j.e > 0 ? jn++ : j.e < 0 && jb++; min = Math.min(min, kp); max = Math.max(max, kp); }
  }
  return { osszes: { nyert, bukott, nyitva }, jatek: { veg: kp, nyert: jn, bukott: jb, min, max } };
}

// ---------- visszateszt az elmúlt kb. 30 nap óránkénti gyertyáin ----------
// Óvatos feltevések: a stop mindig megelőzi a célt, és a belépés gyertyáján belül is kiüthet.
function szimulal(adat, engedett, { csere = false, max = MAX_POZ, suly = MAX_SULY, tk = 1 } = {}) {
  const idok = [...new Set(Object.values(adat).flatMap(b => b.map(x => x.t)))].sort((a, b) => a - b);
  const hol = Object.fromEntries(Object.entries(adat).map(([k, b]) => [k, new Map(b.map((x, i) => [x.t, i]))]));
  let kp = KEZDO, csucs = KEZDO, eses = 0;
  const poz = {}, lehul = {}, utolso = {}, e = { n: 0, nyert: 0, csere: 0 };
  let cserek = [];
  const ertek = () => kp + Object.entries(poz).reduce((s, [k, p]) => s + p.db * (utolso[k] ?? p.be), 0);
  const zar = (k, p, ar, t) => { const ki = ar * (1 - DIJ); kp += p.db * ki; e.n++; if (ki > p.be) e.nyert++; delete poz[k]; lehul[k] = t + (p.strat === "eses" ? ESES_SZUNET_ORA * 3600e3 : 0); };
  let nulla = null;
  for (const t of idok.slice(60)) {
    if (tk > 1) {
      for (const p of Object.values(poz)) kp -= p.db * p.be * TK_KAMAT_ORA;
      if (ertek() <= KEZDO * TK_NULLA) { nulla = t; break; }
    }
    for (const k of Object.keys(poz)) {
      const i = hol[k].get(t), p = poz[k]; if (i == null) continue;
      const g = adat[k][i];
      if (g.l <= p.stop) zar(k, p, Math.min(g.o, p.stop), t);
      else if (p.cel && g.h >= p.cel) zar(k, p, Math.max(g.o, p.cel), t);
      else if (p.strat === "eses" && t - p.t >= ESES_MAX_ORA * 3600e3) zar(k, p, g.c, t);
      else if (p.strat === "kitores") { p.csucs = Math.max(p.csucs, g.h); p.stop = Math.max(p.stop, p.csucs - 2.5 * atr(adat[k].slice(i - 20, i))); }
    }
    const jelek = [];
    for (const k in adat) {
      const i = hol[k].get(t); if (i == null || i < 60 || poz[k] || lehul[k] >= t) continue;
      const g = adat[k][i], z = adat[k].slice(Math.max(0, i - 199), i);
      const cs = Math.max(...z.slice(-20).map(x => x.h)), ford = z.at(-1).h;
      for (const [strat, szint] of [["kitores", cs], ["eses", ford]]) {
        if (!engedett.includes(strat) || g.h <= szint) continue;
        const be = Math.max(g.o, szint * 1.0001), j = jelKeres(z, be)[strat === "eses" ? "es" : "ki"];
        if (!j?.jo || (strat === "eses" && j.cel / be - 1 < 6 * DIJ)) continue;
        if (strat === "kitores" && (rsi([...z.map(x => x.c), be]) > 85 || (be - j.s50) / j.at > 9)) continue;
        jelek.push({ k, g, ...j });
      }
    }
    jelek.sort((a, b) => b.pont - a.pont);
    for (const j of jelek) {
      if (poz[j.k]) continue;
      let ki = null;
      if (Object.keys(poz).length >= max) {
        cserek = cserek.filter(x => t - x < 24 * 3600e3);
        if (!csere || j.pont < CSERE_PONT || cserek.length >= CSERE_NAPI || (cserek.length && t - cserek.at(-1) < CSERE_SZUNET_ORA * 3600e3)) continue;
        const zaroar = k => { const i = hol[k].get(t); return i == null ? null : adat[k][i].c; };
        ki = gyenge(Object.entries(poz).map(([k, p]) => ({ k, ...p })), zaroar, t);
        if (!ki || zaroar(ki.p.k) == null) continue;
        zar(ki.p.k, poz[ki.p.k], zaroar(ki.p.k), t); cserek.push(t); e.csere++;
      }
      const eg = ertek(), db = tk * Math.min(eg * KOCKAZAT / (j.p - j.stop), eg * suly / j.p), be = j.p * (1 + DIJ);
      if (tk === 1 && kp < db * be) continue;
      kp -= db * be; poz[j.k] = { db, be, stop: j.stop, cel: j.cel, csucs: j.p, strat: j.strat, t, r0: be - j.stop };
      utolso[j.k] = j.p;
      if (j.g.l <= j.stop && j.g.c < j.p) zar(j.k, poz[j.k], j.stop, t);
    }
    for (const k in adat) { const i = hol[k].get(t); if (i != null) utolso[k] = adat[k][i].c; }
    const v = ertek(); csucs = Math.max(csucs, v); eses = Math.min(eses, v / csucs - 1);
  }
  return { hozam: +(Math.max(0, ertek()) / KEZDO - 1).toFixed(5), ...(tk > 1 ? { nulla } : {}), kotes: e.n, nyert: e.nyert, ...(csere ? { csere: e.csere } : {}), legnagyobbEses: +eses.toFixed(5) };
}
async function visszateszt() {
  const adat = {};
  for (const m of PIACOK.filter(x => x.kr)) {
    const j = await json(`${KRAKEN}/OHLC?pair=${m.kr}&interval=60`);
    const kulcs = Object.keys(j.result).find(k => k !== "last");
    adat[m.k] = j.result[kulcs].slice(0, -1).map(r => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4] }));
    await varj(1000);
  }
  const t0 = adat.BTC[60].t, t1 = adat.BTC.at(-1).t, kozep = t0 + (t1 - t0) / 2;
  const fel = (tol, ig) => Object.fromEntries(Object.entries(adat).map(([k, b]) => [k, b.filter(x => x.t >= tol && x.t <= ig)]));
  const elso = fel(0, kozep), masodik = fel(kozep - 60 * 3600e3, t1);
  const tart = (d, k) => +(d[k].at(-1).c / d[k][60].o - 1).toFixed(5);
  const sor = d => ({ kitores: szimulal(d, ["kitores"]), eses: szimulal(d, ["eses"]), egyutt: szimulal(d, ["kitores", "eses"]),
    csere: szimulal(d, ["kitores", "eses"], { csere: true }), ot: szimulal(d, ["kitores", "eses"], { max: 5, suly: 0.19 }),
    tk5: szimulal(d, ["kitores", "eses"], { csere: true, tk: 5 }), tk10: szimulal(d, ["kitores", "eses"], { csere: true, tk: 10 }),
    btcTartas: tart(d, "BTC"), mindTartas: +(Object.keys(d).reduce((s, k) => s + tart(d, k), 0) / Object.keys(d).length).toFixed(5) });
  return { t: Date.now(), tol: t0, ig: t1, egesz: sor(adat), elsoFel: sor(elso), masodikFel: sor(masodik),
    fog: { f2_10: fogTeszt(adat, 2, 10), f5_5: fogTeszt(adat, 5, 5), f10_10: fogTeszt(adat, 10, 10), f4_2: fogTeszt(adat, 4, 2), f10_5: fogTeszt(adat, 10, 5) } };
}

// ---------- KÍSÉRLET (ideiglenes): melyik jelzés jött be? ----------
// Eredmény R-ben (1 R = a stopig kockáztatott pénz), díjak után; óvatosan: ha egy gyertyában a stop és a cél is benne van, stop.
function jelSzabaly(nev, z, g) {
  const at = atr(z), zc = z.map(x => x.c), s50 = sma(zc, 50), s20 = sma(zc, 20); if (!at || !s50) return null;
  const elozo = z.at(-1).h;
  if (nev === "kitores") { const cs = Math.max(...z.slice(-20).map(x => x.h)); const be = Math.max(g.o, cs * 1.0001); return g.h > cs && be > s50 ? { be, tav: 2 * at } : null; }
  if (nev === "eses") { if (g.h <= elozo) return null; const be = Math.max(g.o, elozo * 1.0001), j = jelKeres(z, be).es; return j?.jo ? { be, tav: be - j.stop } : null; }
  if (nev === "huzas") { if (g.h <= elozo) return null; const be = Math.max(g.o, elozo * 1.0001), r = Math.min(rsi(zc), rsi(zc.slice(0, -1)), rsi(zc.slice(0, -2)));
    return s20 > s50 && z.at(-1).c > s50 && r < 45 ? { be, tav: 1.5 * at } : null; }
  return { be: g.o, tav: 2 * at };   // "vak": 12 gyertyánként ok nélkül, viszonyításnak
}
function jelLista(b, nev) {
  const ki = [];
  for (let i = 210; i < b.length - 1; i++) {
    if (nev === "vak" && i % 12) continue;
    const z = b.slice(i - 200, i), j = jelSzabaly(nev, z.slice(-80), b[i]); if (!j || !(j.tav > 0)) continue;
    ki.push({ i, ...j, trend: j.be > sma(z.map(x => x.c), 200) });
  }
  return ki;
}
function kiserletFut(b, jelek, cel, maxGy) {
  const ki = []; let szabad = 0;
  for (const j of jelek) {
    const i = j.i; if (i < szabad) continue;
    const dij = 2 * DIJ * j.be / j.tav; let r = null, n = i + 1;
    if (b[i].l <= j.be - j.tav && b[i].c < j.be) r = -1;
    for (; r === null && n < b.length; n++) {
      if (b[n].l <= j.be - j.tav) r = -1; else if (b[n].h >= j.be + cel * j.tav) r = cel;
      else if (n - i >= maxGy) r = (b[n].c - j.be) / j.tav;
    }
    if (r === null) break;
    ki.push([b[i].t, r - dij]); szabad = n;
  }
  return ki;
}
// Évekre visszamenő 4 órás gyertyák a Binance nyilvános adattárából.
async function kiserlet() {
  const PER = 8, adat = {}, ossz = { ar: {} };
  for (const k of ["BTC", "ETH", "SOL", "XRP", "LTC"]) {
    let b = [], veg = Date.now();
    if (ossz.forras !== "coinbase") try { await json(`https://data-api.binance.vision/api/v3/klines?symbol=${k}USDT&interval=4h&limit=1`); ossz.forras = "binance"; }
    catch (e) { ossz.forras = "coinbase"; ossz.miert = String(e.message); }
    if (ossz.forras === "coinbase") {
      for (let q = 0; q < PER; q++) {
        const j = await json(`https://api.exchange.coinbase.com/products/${k}-USD/candles?granularity=21600&start=${new Date(veg - 300 * 21600e3).toISOString()}&end=${new Date(veg).toISOString()}`);
        b = [...j.map(r => ({ t: r[0] * 1000, l: +r[1], h: +r[2], o: +r[3], c: +r[4] })).reverse(), ...b]; veg = veg - 301 * 21600e3; await varj(150);
      }
      adat[k] = b.slice(0, -1); continue;
    }
    for (let q = 0; q < PER; q++) {
      const j = await json(`https://data-api.binance.vision/api/v3/klines?symbol=${k}USDT&interval=4h&limit=1000&endTime=${veg}`);
      if (!j.length) break;
      b = [...j.map(r => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4] })), ...b]; veg = j[0][0] - 1;
    }
    adat[k] = b.slice(0, -1);
  }
  const ev = t => new Date(t).getUTCFullYear(), evek = [...new Set(adat.BTC.slice(210).map(x => ev(x.t)))];
  for (const e of evek) { const x = adat.BTC.filter(y => ev(y.t) === e); ossz.ar[e] = +(x.at(-1).c / x[0].o - 1).toFixed(2); }
  const at = a => a.length ? +(a.reduce((s, x) => s + x[1], 0) / a.length).toFixed(2) : null;
  for (const irany of ["fel", "le"]) for (const nev of ["kitores", "eses", "huzas", "vak"]) {
    const sorok = Object.values(adat).map(b => irany === "fel" ? b : b.map(x => ({ t: x.t, o: 1 / x.o, h: 1 / x.l, l: 1 / x.h, c: 1 / x.c })));
    const jl = sorok.map(b => jelLista(b, nev));
    for (const sz of ["mind", "trend", "ellen"]) for (const cel of [1.5, 3]) {
      const e = sorok.flatMap((b, i) => kiserletFut(b, jl[i].filter(j => sz === "mind" || j.trend === (sz === "trend")), cel, 48));
      ossz[`${irany} ${nev} ${sz} ${cel}`] = [e.length, Math.round(100 * e.filter(x => x[1] > 0).length / (e.length || 1)) + "%", at(e), "|", ...evek.map(y => at(e.filter(x => ev(x[0]) === y)))].join(" ");
    }
  }
  return ossz;
}

// Ha megváltozott az induló összeg, a meglévő állást arányosan átszámolja: a futási idő, a pozíciók és a százalékok maradnak.
function atmeretez(A) {
  const regi = A.kezdo || 10000, q = KEZDO / regi;
  if (q === 1) { A.kezdo = KEZDO; return false; }
  A.keszpenz *= q;
  for (const p of A.pozik) p.db *= q;
  for (const k of A.kotesek) { k.db *= q; k.pnl *= q; }
  for (const e of Object.values(A.strat || {})) e.pnl *= q;
  A.gorbe = A.gorbe.map(([t, a, b]) => [t, +(a * q).toPrecision(7), +(b * q).toPrecision(7)]);
  if (A.napKezd) A.napKezd *= q;
  delete A.tk; delete A.fog;
  A.kezdo = KEZDO;
  A.naplo.unshift({ t: Date.now(), ag: "fonok", msg: `Átálltunk ${szam(regi, 0)} $-ról ${szam(KEZDO, 0)} $-ra. Minden összeget arányosan átszámoltam, a százalékok nem változtak. A korábbi sorokban még a régi összegek vannak.` });
  return true;
}

// ---------- az asztal őre ----------
export class Asztal {
  constructor(state) { this.tar = state.storage; this.fut = null; }

  async kor(kezi) {
    if (this.fut) return this.fut;                       // ha épp fut egy kör, azt várja meg
    this.fut = (async () => {
      const A = (await this.tar.get("allapot")) || ures();
      if (kezi && A.frissitve && Date.now() - A.frissitve < KEZI_SZUNET_MP * 1000) return A;
      if (A.kezdo !== KEZDO) { await this.tar.put("allapot-mentes", structuredClone(A)); atmeretez(A); }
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
    if (ut === "/teszt") {   // naponta legfeljebb négyszer számolja újra
      let v = await this.tar.get("teszt");
      if (!v || Date.now() - v.t > 6 * 3600e3 || v.v !== TESZT_V) {
        this.teszt = this.teszt || visszateszt().finally(() => { this.teszt = null; });
        v = { ...(await this.teszt), v: TESZT_V }; await this.tar.put("teszt", v);
      }
      return Response.json(v);
    }
    if (ut === "/kiserlet") { this.kis = this.kis || kiserlet(); try { return Response.json(await this.kis); } catch (e) { this.kis = null; return Response.json({ hiba: String(e?.message || e) }); } }
    const A = await this.tar.get("allapot");
    return A ? Response.json(A) : Response.json({ uzenet: "Az első kör még nem futott le." }, { status: 404 });
  }
}

const TESZT_V = 5;   // emeld, ha a szabályok változnak
const FEJ = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
const asztal = env => env.ASZTAL.get(env.ASZTAL.idFromName("fo"));

export default {
  async scheduled(esemeny, env) { await asztal(env).fetch("https://asztal/idozito"); },

  async fetch(keres, env) {
    const ut = new URL(keres.url).pathname;
    let v;
    if (keres.method === "GET" && ut === "/allapot.json") v = await asztal(env).fetch("https://asztal/allapot.json");
    else if (keres.method === "GET" && ut === "/teszt") v = await asztal(env).fetch("https://asztal/teszt");
    else if (keres.method === "GET" && ut === "/kiserlet") v = await asztal(env).fetch("https://asztal/kiserlet");
    else if (keres.method === "POST" && ut === "/kor") v = await asztal(env).fetch("https://asztal/kor", { method: "POST" });
    else if (keres.method === "GET" && ut === "/") return new Response("Az AI kereskedőasztal szervere működik.", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    else return new Response("Nincs ilyen oldal.", { status: 404, headers: FEJ });
    v = new Response(v.body, v);
    for (const [k, e] of Object.entries(FEJ)) v.headers.set(k, e);
    return v;
  }
};
