// AI kereskedőasztal – a nyolc ügynök Cloudflare Workers változata (papírpénz, valódi pénz nem mozog).
// Az időzítő percenként indít egy kört. Az állapotot egy Durable Object őrzi, és ő dolgozik a körökben is.
//   GET  /allapot.json  az asztal állapota (ezt mutatja az asztal.html)
//   GET  /teszt         a két stratégia visszatesztje az elmúlt kb. 30 nap valódi árain
//   GET  /kulcs, /jelzes.json, POST /feliratkozas   telefonos értesítés a jelzésekről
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
const KEZDO = 10000,   // induló virtuális pénz dollárban
   DIJ = 0.0015, KOCKAZAT = 0.02, MAX_POZ = 3, MAX_SULY = 0.25, NAPI_LIMIT = 0.06;
// Esésvétel: visszapattanásra játszik, fix céllal, szoros stoppal, legfeljebb egy napig tartja.
const ESES_RSI = 35, ESES_CEL_R = 1.5, ESES_MAX_ORA = 24, ESES_SZUNET_ORA = 3;
// Csere: ha minden hely tele van, egy erős új jelért eladja a leggyengébb, egy helyben álló pozíciót.
const CSERE_PONT = 65, CSERE_MAX_R = 0.3, CSERE_MIN_ORA = 2, CSERE_SZUNET_ORA = 1, CSERE_NAPI = 4;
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
  delete A.tk; delete A.fog;   // megszűnt kísérletek
  A.egyenleg = egyenleg();
  A.frissitve = Date.now();
  return frissult;
}

// ---------- visszateszt az elmúlt kb. 30 nap óránkénti gyertyáin ----------
// Óvatos feltevések: a stop mindig megelőzi a célt, és a belépés gyertyáján belül is kiüthet.
function szimulal(adat, engedett, { csere = false, max = MAX_POZ, suly = MAX_SULY } = {}) {
  const idok = [...new Set(Object.values(adat).flatMap(b => b.map(x => x.t)))].sort((a, b) => a - b);
  const hol = Object.fromEntries(Object.entries(adat).map(([k, b]) => [k, new Map(b.map((x, i) => [x.t, i]))]));
  let kp = KEZDO, csucs = KEZDO, eses = 0;
  const poz = {}, lehul = {}, utolso = {}, e = { n: 0, nyert: 0, csere: 0 };
  let cserek = [];
  const ertek = () => kp + Object.entries(poz).reduce((s, [k, p]) => s + p.db * (utolso[k] ?? p.be), 0);
  const zar = (k, p, ar, t) => { const ki = ar * (1 - DIJ); kp += p.db * ki; e.n++; if (ki > p.be) e.nyert++; delete poz[k]; lehul[k] = t + (p.strat === "eses" ? ESES_SZUNET_ORA * 3600e3 : 0); };
  for (const t of idok.slice(60)) {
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
      const eg = ertek(), db = Math.min(eg * KOCKAZAT / (j.p - j.stop), eg * suly / j.p), be = j.p * (1 + DIJ);
      if (kp < db * be) continue;
      kp -= db * be; poz[j.k] = { db, be, stop: j.stop, cel: j.cel, csucs: j.p, strat: j.strat, t, r0: be - j.stop };
      utolso[j.k] = j.p;
      if (j.g.l <= j.stop && j.g.c < j.p) zar(j.k, poz[j.k], j.stop, t);
    }
    for (const k in adat) { const i = hol[k].get(t); if (i != null) utolso[k] = adat[k][i].c; }
    const v = ertek(); csucs = Math.max(csucs, v); eses = Math.min(eses, v / csucs - 1);
  }
  return { hozam: +(Math.max(0, ertek()) / KEZDO - 1).toFixed(5), kotes: e.n, nyert: e.nyert, ...(csere ? { csere: e.csere } : {}), legnagyobbEses: +eses.toFixed(5) };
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
    btcTartas: tart(d, "BTC"), mindTartas: +(Object.keys(d).reduce((s, k) => s + tart(d, k), 0) / Object.keys(d).length).toFixed(5) });
  return { t: Date.now(), tol: t0, ig: t1, egesz: sor(adat), elsoFel: sor(elso), masodikFel: sor(masodik) };
}

// ---------- jelzőcsapat: mit, mennyiért, hova a stop, hova a cél ----------
// Napi gyertyák, a trend irányába: felfelé a 20 napos csúcs, lefelé a 20 napos mélypont áttörésekor szól.
// Stop 2 ATR, cél 3 ATR (1,5-szeres nyereség a kockázathoz képest), legfeljebb 20 napig él.
const JEL = { ablak: 20, stop: 2, cel: 3, max: 20 * 864e5, kesik: 0.25 };
function napSzint(z) {   // z: lezárt napi gyertyák
  if (z.length < 105) return null;
  const zc = z.map(x => x.c), v = z.slice(-JEL.ablak);
  return { csucs: Math.max(...v.map(x => x.h)), mely: Math.min(...v.map(x => x.l)), s50: sma(zc, 50), s100: sma(zc, 100), at: atr(z) };
}
function napJel(S, p) {
  const ir = p > S.csucs && p > S.s50 && p > S.s100 ? 1 : p < S.mely && p < S.s50 && p < S.s100 ? -1 : 0;
  return ir && { ir, be: p, stop: p - ir * JEL.stop * S.at, cel: p + ir * JEL.cel * S.at, tav: Math.abs(p - (ir > 0 ? S.csucs : S.mely)) / S.at, kesobb: (ir > 0 ? S.csucs : S.mely) + ir * 2 * JEL.kesik * S.at };
}
// Gyors jelzés, 4 órás gyertyákon: a trend irányába, amikor egy visszahúzódás után újra megindul az ár.
// Stop 1,5 ATR, a cél ennek másfélszerese, legfeljebb 8 napig él.
const GY4 = { stop: 1.5, cel: 2.25, gyertya: 48, max: 8 * 864e5, kesik: 0.25, egyszerre: 5 };
function gySzint(z) {   // z: lezárt 4 órás gyertyák
  if (z.length < 205) return null;
  const zc = z.map(x => x.c), r = [0, 1, 2].map(n => rsi(zc.slice(0, zc.length - n)));
  return { h: z.at(-1).h, l: z.at(-1).l, c: z.at(-1).c, s20: sma(zc, 20), s50: sma(zc, 50), s200: sma(zc, 200), rMin: Math.min(...r), rMax: Math.max(...r), at: atr(z) };
}
function gyJel(S, p) {
  const ir = p > S.h && S.s20 > S.s50 && S.c > S.s50 && S.rMin < 45 && p > S.s200 ? 1 : p < S.l && S.s20 < S.s50 && S.c < S.s50 && S.rMax > 55 && p < S.s200 ? -1 : 0;
  const alap = ir > 0 ? S.h : S.l;
  return ir && { ir, be: p, stop: p - ir * GY4.stop * S.at, cel: p + ir * GY4.cel * S.at, tav: Math.abs(p - alap) / S.at, kesobb: alap + ir * 2 * GY4.kesik * S.at };
}
const FAJ = {
  nagy: { kezd: 105, szint: napSzint, jel: napJel, fel: S => S.csucs, le: S => S.mely, max: 20 },
  gyors: { kezd: 205, szint: gySzint, jel: gyJel, fel: S => S.h, le: S => S.l, max: GY4.gyertya } };
function jelTeszt(adat, faj = "nagy") {   // ugyanez a szabály a múltbeli árakon, díjakkal
  const e = [], F = FAJ[faj];
  for (const k in adat) {
    const b = adat[k]; let szabad = 0;
    for (let i = F.kezd + 5; i < b.length - 1; i++) {
      if (i < szabad) continue;
      const S = F.szint(b.slice(i - F.kezd, i)), g = b[i], f = F.fel(S), l = F.le(S);
      const j = (g.h > f && F.jel(S, Math.max(g.o, f * 1.0001))) || (g.l < l && F.jel(S, Math.min(g.o, l * 0.9999)));
      if (!j) continue;
      const tav = Math.abs(j.be - j.stop); let r = null, n = i + 1;
      if ((j.ir > 0 ? g.l <= j.stop : g.h >= j.stop) && (g.c - j.be) * j.ir < 0) r = -1;
      for (; r === null && n < b.length; n++) {
        if (j.ir > 0 ? b[n].l <= j.stop : b[n].h >= j.stop) r = -1;
        else if (j.ir > 0 ? b[n].h >= j.cel : b[n].l <= j.cel) r = Math.abs(j.cel - j.be) / tav;
        else if (n - i >= F.max) r = j.ir * (b[n].c - j.be) / tav;
      }
      if (r === null) break;
      e.push({ t: g.t, ir: j.ir, sz: (r * tav / j.be) - 2 * DIJ, r: r - 2 * DIJ * j.be / tav }); szabad = n;
    }
  }
  const t0 = adat.BTC[F.kezd + 5].t, t1 = adat.BTC.at(-1).t, at = (a, f) => a.length ? a.reduce((s, x) => s + f(x), 0) / a.length : 0;
  const o = a => ({ db: a.length, jo: a.filter(x => x.sz > 0).length, atl: +at(a, x => x.sz).toFixed(4), r: +at(a, x => x.r).toFixed(3) });
  const q = [0, 1, 2, 3].map(n => o(e.filter(x => Math.min(3, Math.floor(4 * (x.t - t0) / (t1 - t0 + 1))) === n)));
  return { t: Date.now(), nap: Math.round((t1 - t0) / 864e5), mind: o(e), fel: o(e.filter(x => x.ir > 0)), le: o(e.filter(x => x.ir < 0)), negyed: q };
}
// Ugyanazok a belépők, más-más kiszállással. Az eredmény R-ben: 1 R = amennyit a stopnál buksz. Csak mér, az élő szabályt nem érinti.
// cel: a kiszálló ár R-ben · fel: itt eladja a felét, a maradék stopja a belépőre jön · nulla: ettől a nyereségtől a stop a belépőn · huz: a stop ennyi R-rel követi a legjobb zárót
const KISZ = { "cel0.15": { cel: 0.15 }, "cel0.35": { cel: 0.35 }, "cel0.5": { cel: 0.5 }, "cel0.75": { cel: 0.75 }, "cel1": { cel: 1 }, "cel1.5 (mostani)": { cel: 1.5 }, "cel2": { cel: 2 }, "cel3": { cel: 3 },
  "fele0.5": { cel: 1.5, fel: 0.5 }, "fele1": { cel: 1.5, fel: 1 }, "nulla0.5": { cel: 1.5, nulla: 0.5 }, "nulla1": { cel: 1.5, nulla: 1 }, "huz1": { cel: 99, huz: 1 }, "huz1.5": { cel: 99, huz: 1.5 } };
function kiszFut(b, i, j, max, V) {
  const tav = Math.abs(j.be - j.stop), R = p => j.ir * (p - j.be) / tav;
  let st = -1, zart = 0, resz = 1, legjobb = 0;
  for (let n = i; n < b.length; n++) {
    const g = b[n], ro = R(g.o), jo = Math.max(R(g.h), R(g.l)), rossz = Math.min(R(g.h), R(g.l)), rc = R(g.c);
    if (rossz <= st && (n > i || rc < 0)) return zart + resz * (n > i ? Math.min(st, ro) : st);   // egy gyertyán belül a stop az első; résnél a nyitó ár
    if (V.fel && resz === 1 && jo >= V.fel) { zart = V.fel / 2; resz = 0.5; st = 0; }
    if (jo >= V.cel) return zart + resz * V.cel;
    if (n - i >= max) return zart + resz * rc;
    if (V.nulla && jo >= V.nulla) st = Math.max(st, 0);
    if (V.huz) { legjobb = Math.max(legjobb, rc); st = Math.max(st, legjobb - V.huz); }
  }
  return null;
}
function kiszTeszt(adat, faj) {
  const F = FAJ[faj], E = [];
  for (const k in adat) {
    const b = adat[k]; let szabad = 0;
    for (let i = F.kezd + 5; i < b.length - 1; i++) {
      if (i < szabad) continue;
      const S = F.szint(b.slice(i - F.kezd, i)), g = b[i], f = F.fel(S), l = F.le(S);
      const j = (g.h > f && F.jel(S, Math.max(g.o, f * 1.0001))) || (g.l < l && F.jel(S, Math.min(g.o, l * 0.9999)));
      if (!j) continue;
      const tav = Math.abs(j.be - j.stop), dij = 2 * DIJ * j.be / tav, r = {};
      for (const v in KISZ) r[v] = kiszFut(b, i, j, F.max, KISZ[v]);
      if (Object.values(r).some(x => x === null)) break;
      let n = i, legj = 0;   // mennyi ideig foglalt a piac a mostani szabállyal
      for (; n < b.length; n++) { const h = b[n], R = p => j.ir * (p - j.be) / tav, m = Math.max(R(h.h), R(h.l)), w = Math.min(R(h.h), R(h.l)); if ((w <= -1 && (n > i || R(h.c) < 0))) break; legj = Math.max(legj, m); if (m >= 1.5 || n - i >= F.max) break; }
      E.push({ k, t: g.t, ir: j.ir, r, dij, legj, szaz: tav / j.be }); szabad = Math.max(n, i + 1);
    }
  }
  E.sort((a, b) => a.t - b.t);
  const osz = X => { const o = {}; for (const v in KISZ) {
    const y = X.map(e => e.r[v] - e.dij), at = y.reduce((s, x) => s + x, 0) / (y.length || 1), d = X.map(e => e.r[v] - e.r["cel1.5 (mostani)"]), da = d.reduce((s, x) => s + x, 0) / (d.length || 1);
    o[v] = [+(100 * y.filter(x => x > 0).length / (y.length || 1)).toFixed(0), +at.toFixed(3), +da.toFixed(3), +Math.sqrt(d.reduce((s, x) => s + (x - da) ** 2, 0) / Math.max(1, d.length - 1) / (d.length || 1)).toFixed(3)]; } return { db: X.length, o }; };
  const el = (h, X = E) => { const Y = X.filter(e => e.legj >= h); return { elerte: Y.length, cel: Y.filter(e => e.r["cel1.5 (mostani)"] >= 1.5).length, stop: Y.filter(e => e.r["cel1.5 (mostani)"] <= -1).length }; };
  const n4 = Math.ceil(E.length / 4);
  return { mind: osz(E), elado: osz(E.filter(e => e.ir < 0)), arany: osz(E.filter(e => e.k === "XAU")), negyed: [0, 1, 2, 3].map(q => osz(E.slice(q * n4, (q + 1) * n4)).o), stopSzaz: +(E.reduce((s, e) => s + e.szaz, 0) / (E.length || 1)).toFixed(4), utana: { "0": el(0), "0.15": el(0.15), "0.35": el(0.35), "0.5": el(0.5), "1": el(1) } };
}
function jelFrissit(A) {   // percenként: új jelzés, vagy egy élő jelzés vége. Visszaadja, miről kell szólni.
  const J = A.jelz = A.jelz || { tol: Date.now(), elo: [], vege: [], n: 0, jo: 0, ossz: 0 }, t = Date.now(), hir = [];
  J.gy = J.gy || { n: 0, jo: 0, ossz: 0 };
  const nap = x => Math.floor(x / 864e5), negy = x => Math.floor(x / 144e5);
  J.elo = J.elo.filter(j => {
    const p = A.arak?.[j.k]?.ar; if (p == null) return true;
    const ok = (p - j.cel) * j.ir >= 0 ? "cel" : (p - j.stop) * j.ir <= 0 ? "stop" : t - j.t > (j.gyors ? GY4.max : JEL.max) ? "lejart" : null;
    if (!ok) return true;
    const e = j.ir * (p / j.be - 1) - 2 * DIJ, v = { ...j, ok, ki: p, tv: t, e }, O = j.gyors ? J.gy : J;
    J.vege = [v, ...J.vege].slice(0, 60); O.n++; if (e > 0) O.jo++; O.ossz += e; hir.push(v);
    if (j.ir > 0) { const R = J.rx = J.rx || { n: 0, jo: 0, ossz: 0 }; R.n++; if (e > 0) R.jo++; R.ossz += e; }   // ezt Revolut X-en is meg lehetett volna kötni
    return false;
  });
  for (const gyors of [false, true]) for (const m of PIACOK) {
    const S = (gyors ? A.szint4 : A.szint)?.[m.k], p = A.arak?.[m.k]?.ar, idok = gyors ? negy : nap;
    if (!S?.at || p == null || idok(S.t) !== idok(t)) continue;
    if (J.elo.some(j => j.k === m.k && !!j.gyors === gyors) || J.vege.some(j => j.k === m.k && !!j.gyors === gyors && idok(j.tv) === idok(t))) continue;
    if (gyors && J.elo.filter(j => j.gyors).length >= GY4.egyszerre) break;
    const j = (gyors ? gyJel : napJel)(S, p);
    if (!j || j.tav > (gyors ? GY4 : JEL).kesik || J.elo.some(x => x.k === m.k && x.ir !== j.ir)) continue;   // egy piacon ne szóljon egyszerre két irányba
    const uj = { id: m.k + (gyors ? "g" : "") + t.toString(36), k: m.k, nev: m.nev, ir: j.ir, be: p, stop: j.stop, cel: j.cel, kesobb: j.kesobb, t, ...(gyors ? { gyors: true } : {}) };
    J.elo.unshift(uj); hir.push(uj);
  }
  for (const h of hir) A.naplo.unshift({ t, ag: "fonok", k: h.k, msg: h.ok ? `JELZÉS vége: ${h.nev} ${h.ok === "cel" ? "elérte a célt" : h.ok === "stop" ? "elérte a stopot" : "lejárt"}, ${szaz(h.e)}` : `${h.gyors ? "GYORS JELZÉS" : "NAGY JELZÉS"}: ${h.ir > 0 ? "VÉTEL" : "ELADÁS esésre"} ${h.nev}, stop ${arF(PIACOK.find(m => m.k === h.k), h.stop)}, cél ${arF(PIACOK.find(m => m.k === h.k), h.cel)}` });
  if (hir.length) { J.hir = hir[hir.length - 1]; J.hirek = hir; }
  return hir;
}

// ---------- MetaTrader csapat: a jelzéseket köti meg papíron, vételre és esésre is ----------
// Uniós lakossági tőkeáttétel: kriptó 2-szeres, arany 20-szoros. A kamat becslés, napi 0,05% (arany 0,02%).
const MT = { kock: 0.01, max: 6, fedezet: 0.8, napi: 0.05 };
const mtTok = k => k === "XAU" ? 20 : 2, mtKamat = k => k === "XAU" ? 0.0002 : 0.0005;
function mtFut(A, hir) {
  const t = Date.now(), M = A.mt = A.mt || { kezdo: KEZDO, keszpenz: KEZDO, pozik: [], kotesek: [], naplo: [], gorbe: [[t, KEZDO, KEZDO]], elemzes: null, strat: {}, bench: null, indulas: t, kor: 0, utolsoKor: [], ido: t, kamat: 0, megb: [] };
  const ar = k => A.arak?.[k]?.ar ?? null, eg = () => M.keszpenz + M.pozik.reduce((s, p) => s + p.db * (ar(p.k) ?? p.be), 0);
  const fedezet = () => M.pozik.reduce((s, p) => s + Math.abs(p.db) * (ar(p.k) ?? p.be) / mtTok(p.k), 0);
  const nevE = k => PIACOK.find(m => m.k === k), irany = ir => ir > 0 ? "vétel" : "eladás", U = [], mond = (ag, msg, k) => U.push(k ? { ag, msg, k } : { ag, msg });
  M.kor++;
  const nap = Math.max(0, t - M.ido) / 864e5; M.ido = t;
  for (const p of M.pozik) { const d = Math.abs(p.db) * (ar(p.k) ?? p.be) * mtKamat(p.k) * nap; M.keszpenz -= d; M.kamat += d; }
  const lepes = []; let erint = null;
  for (const p of [...M.pozik]) {   // a jelzéssel együtt zár
    if (A.jelz.elo.some(j => j.id === p.id)) continue;
    const v = A.jelz.vege.find(j => j.id === p.id), most = v?.ki ?? ar(p.k); if (most == null) continue;
    const ki = most * (1 - p.ir * DIJ), pnl = p.db * (ki - p.be), ok = { cel: "cél", stop: "stop", lejart: "lejárt" }[v?.ok] || "lejárt";
    M.keszpenz += p.db * ki; M.pozik = M.pozik.filter(x => x !== p);
    M.kotesek = [{ k: p.k, nev: nevE(p.k).nev, ir: p.ir, be: p.be, ki, db: p.db, pnl, t, strat: p.strat, ok }, ...M.kotesek].slice(0, 50);
    const e = M.strat[p.strat] = M.strat[p.strat] || { n: 0, nyert: 0, pnl: 0 }; e.n++; e.pnl += pnl; if (pnl > 0) e.nyert++;
    erint = p.k; lepes.push(`${p.k} ${irany(p.ir)} zárva (${ok}), ${pnl >= 0 ? "+" : ""}${usd(pnl)}`);
  }
  const ma = budapestNap(t); if (M.nap !== ma) { M.nap = ma; M.napKezd = eg(); }
  const uj = hir.filter(h => !h.ok), S4 = Object.entries(A.szint4 || {}).filter(([, s]) => s.at);
  const fel = S4.filter(([k, s]) => (ar(k) ?? s.c) > s.s200).length;
  mond("gyujto", `BTC ${szam(ar("BTC") ?? 0, 0)} $ · ${S4.length} piac, vételre és esésre is figyelek`, "BTC");
  mond("hir", `Trend a 4 órás grafikonon: ${fel} piac emelkedik, ${S4.length - fel} esik.`);
  // ki áll legközelebb a gyors jelzéshez (minden más feltétel már teljesült)
  const kozel = S4.map(([k, s]) => { const p = ar(k); if (p == null || A.jelz.elo.some(j => j.k === k)) return null;
    const ir = s.s20 > s.s50 && s.c > s.s50 && s.rMin < 45 && s.h > s.s200 ? 1 : s.s20 < s.s50 && s.c < s.s50 && s.rMax > 55 && s.l < s.s200 ? -1 : 0;
    return ir && { k, ir, szint: ir > 0 ? s.h : s.l, tav: Math.abs((ir > 0 ? s.h : s.l) / p - 1) }; }).filter(Boolean).sort((a, b) => a.tav - b.tav)[0];
  if (uj.length) mond("szken", `Jelzés: ${uj.map(h => `${h.nev} ${irany(h.ir)}`).join(", ")}`, uj[0].k);
  else if (kozel) mond("szken", `${nevE(kozel.k).nev} közel van: ${irany(kozel.ir)} ${arF(nevE(kozel.k), kozel.szint)} ${kozel.ir > 0 ? "fölött" : "alatt"}.`, kozel.k);
  else mond("szken", M.pozik.length ? `Nincs új jelzés. ${M.pozik.length} pozíció fut, azokat nézem.` : "Nincs jelzés. Várom, hogy a trend irányába induljon valami.", M.pozik[0]?.k);
  const leg = M.pozik.map(p => [p, p.ir * ((ar(p.k) ?? p.be) / p.be - 1)]).sort((a, b) => a[1] - b[1])[0];
  if (uj.length) mond("kotek", uj[0].ir > 0 ? `${uj[0].k} vétel? Rendben, de stop nélkül egy lépést se.` : `${uj[0].k} esésre? Ha felugrik, gyorsan fáj. Stop kötelező.`, uj[0].k);
  else mond("kotek", leg ? leg[1] < 0 ? `${NEVELO(leg[0].k)} ${leg[0].k} ellenünk megy (${szaz(leg[1])}). Feljegyeztem.` : "Minden pozíció pluszban. Ez se tart örökké." : "Nincs vádlott, nincs tárgyalás.", leg?.[0].k);
  let meret = null, kock = null;
  for (const h of uj) {
    const e = eg(), tav = Math.abs(h.be - h.stop), ert = Math.min(e * MT.kock / (tav / h.be), e * 0.5), db = h.ir * ert / h.be, napi = e / M.napKezd - 1, wd = new Date(t).getUTCDay();
    meret = [`${h.k} ${irany(h.ir)}: ${usd(ert)} értékben, ehhez ${usd(ert / mtTok(h.k))} fedezet kell, kockázat ${usd(ert * tav / h.be)}`, h.k];
    const nem = h.k === "XAU" && (wd === 0 || wd === 6) ? "hétvégén az arany nem kereskedhető" : M.pozik.length >= MT.max ? `már ${MT.max} pozíció fut` : fedezet() + ert / mtTok(h.k) > e * MT.fedezet ? "kevés a szabad fedezet" : napi <= -MT.napi ? "ma már 5%-ot buktunk, mára elég" : null;
    kock = [nem ? `NEM, ${h.k} kimarad: ${nem}.` : `Mehet, ${h.k} beleveszhet a számla 1%-ába, többe nem.`, h.k];
    const m = nevE(h.k);
    M.elemzes = { t, piac: m.nev, igen: !nem, ar: h.be, strat: h.gyors ? "gyors" : "nagy", pont: h.ir > 0 ? "Vétel" : "Eladás", ok: nem ? nem[0].toUpperCase() + nem.slice(1) + "." : `Stop ${arF(m, h.stop)}, cél ${arF(m, h.cel)}.` };
    if (nem) continue;
    const be = h.be * (1 + h.ir * DIJ);
    M.keszpenz -= db * be; M.pozik.push({ id: h.id, k: h.k, ir: h.ir, db, be, stop: h.stop, cel: h.cel, t, strat: h.gyors ? "gyors" : "nagy" });
    erint = h.k; lepes.push(`${h.ir > 0 ? "Vétel" : "Eladás esésre"}: ${h.k} ${arF(m, h.be)}-n`);
  }
  const e = eg();
  mond("meret", ...(meret || ["Nincs mit kiszámolnom."]));
  mond("kock", ...(kock || [`Rendben. Mai eredmény ${szaz(e / M.napKezd - 1)}, fedezetben ${usd(fedezet())}.`]));
  mond("vegre", lepes.length ? lepes.join(" · ") : M.pozik.length ? "Nincs teendő, a stopok és célok élnek." : "Üres a kezem, várok.", erint || M.pozik[0]?.k);
  mond("fonok", `Egyenleg ${usd(e)} (${szaz(e / KEZDO - 1)}), ${M.pozik.length} nyitott pozíció.`);
  if (!M.bench && ar("BTC")) M.bench = { t, btc: ar("BTC") };
  if (lepes.length || t - M.gorbe.at(-1)[0] > 10 * 60e3) {
    M.gorbe.push([t, +e.toPrecision(7), +(M.bench ? KEZDO * ar("BTC") / M.bench.btc : KEZDO).toPrecision(7)]);
    if (M.gorbe.length > 2000) M.gorbe = M.gorbe.filter((_, i) => i === 0 || i >= 1000 || i % 2 === 0);
  }
  if (lepes.length || uj.length || t - (M.naplo[0]?.t || 0) > 14 * 60e3) M.naplo = [...U.slice().reverse().map(u => ({ t, ...u })), ...M.naplo].slice(0, 160);
  M.utolsoKor = U; M.egyenleg = e; M.fedezet = fedezet();
}

// ---------- átmenne-e egy prop firm próbán? ----------
// Az FTMO kétlépcsős próbája: 1. lépcső +10%, 2. lépcső +5%; egy nap legfeljebb −5%, összesen legfeljebb −10%, lépcsőnként legalább 4 kereskedési nap.
// Csak méri a csapatot, a kötéseibe nem szól bele. Bukás vagy siker után új próba indul az akkori egyenlegről.
const PROP = { cel: [0.10, 0.05], napi: 0.05, ossz: 0.10, napok: 4 };
function propMer(T, eg, arFn) {
  const t = Date.now(), ma = budapestNap(t), szla = eg - T.pozik.reduce((s, p) => s + p.db * ((arFn(p.k) ?? p.be) - p.be), 0);   // egyenleg a nyitott eredmény nélkül
  const uj = (faz, mult, kezdet) => ({ faz, t, kezdet: kezdet || t, alap: eg, nap: ma, napE: eg, napok: [], legNap: 0, legOssz: 0, mult });
  const P = T.prop = T.prop || uj(1, []);
  if (P.nap !== ma) { P.nap = ma; P.napE = szla; }
  for (const p of T.pozik) { const d = p.t >= P.t ? budapestNap(p.t) : null; if (d && !P.napok.includes(d)) P.napok.push(d); }
  P.most = eg / P.alap - 1; P.zart = szla / P.alap - 1; P.mai = (eg - P.napE) / P.alap;
  P.legNap = Math.min(P.legNap, P.mai); P.legOssz = Math.min(P.legOssz, P.most);
  const bukas = P.mai <= -PROP.napi ? "napi 5%" : P.most <= -PROP.ossz ? "összesen 10%" : null;
  const kesz = !bukas && P.zart >= PROP.cel[P.faz - 1] && P.napok.length >= PROP.napok;
  if (bukas || (kesz && P.faz === 2)) T.prop = uj(1, [{ ok: !bukas, miert: bukas, faz: P.faz, t: P.kezdet, tv: t }, ...P.mult].slice(0, 20));
  else if (kesz) T.prop = uj(2, P.mult, P.kezdet);
}

// ---------- értesítés a telefonra (Web Push, tartalom nélkül; a szöveget az app kéri le) ----------
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const PUSH_HOST = /^https:\/\/([a-z0-9-]+\.)*(push\.apple\.com|fcm\.googleapis\.com|push\.services\.mozilla\.com|notify\.windows\.com)\//;
async function kulcsPar(tar) {
  let v = await tar.get("vapid");
  if (!v) {
    const p = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    v = { nyilv: b64(await crypto.subtle.exportKey("raw", p.publicKey)), titkos: await crypto.subtle.exportKey("jwk", p.privateKey) };
    await tar.put("vapid", v);
  }
  return v;
}
async function kuld(tar, vegpontok) {
  const v = await kulcsPar(tar), kulcs = await crypto.subtle.importKey("jwk", v.titkos, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const sz = x => b64(new TextEncoder().encode(JSON.stringify(x))), ki = {};
  await Promise.all(vegpontok.map(async u => {
    try {
      const alap = sz({ typ: "JWT", alg: "ES256" }) + "." + sz({ aud: new URL(u).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: "https://ma1h3us.github.io/befektetesi-seged/" });
      const al = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kulcs, new TextEncoder().encode(alap));
      const r = await fetch(u, { method: "POST", headers: { Authorization: `vapid t=${alap}.${b64(al)}, k=${v.nyilv}`, TTL: "21600", Urgency: "high" }, signal: AbortSignal.timeout(8000) });
      ki[u] = r.status;
    } catch { ki[u] = 0; }
  }));
  return ki;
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
      let hir = [];
      try { hir = await this.jelzesek(A); } catch (e) { A.jelHiba = String(e?.message || e); }
      try { if (A.jelz && !A.hibas) { mtFut(A, hir); delete A.mtHiba; } } catch (e) { A.mtHiba = String(e?.message || e); }
      try {
        const arFn = k => A.arak?.[k]?.ar ?? null;
        if (!A.hibas) { propMer(A, A.egyenleg, arFn); if (A.mt) propMer(A.mt, A.mt.egyenleg, arFn); delete A.propHiba; }
      } catch (e) { A.propHiba = String(e?.message || e); }
      await this.tar.put("allapot", A);
      const ora = +new Date().toLocaleString("en-GB", { timeZone: "Europe/Budapest", hour: "2-digit", hour12: false });
      if (hir.some(h => !h.gyors || (ora >= 7 && ora < 23))) { try { await this.ertesit(); } catch {} }   // a gyors jelzés éjjel nem ébreszt
      return A;
    })();
    try { return await this.fut; } finally { this.fut = null; }
  }

  // Napi gyertyák naponta, 4 órásak 4 óránként, percenként legfeljebb egy letöltés; közben a percenkénti árakkal figyel.
  async jelzesek(A) {
    const most = Date.now(); let toltott = false;
    for (const [mezo, tar, perc, hossz, szint, faj, eredm] of [["szint", "nap:", 1440, 864e5, napSzint, "nagy", "jelteszt"], ["szint4", "negy:", 240, 144e5, gySzint, "gyors", "jelteszt4"]]) {
      const idok = x => Math.floor(x / hossz), L = A[mezo] = A[mezo] || {};
      const m = PIACOK.find(x => x.kr && idok(L[x.k]?.t || 0) !== idok(most) && most - (L[x.k]?.proba || 0) > 600e3);
      if (m && !toltott && most % hossz > 60e3) {
        toltott = true; L[m.k] = { ...L[m.k], proba: most };
        try {
          const j = await json(`${KRAKEN}/OHLC?pair=${m.kr}&interval=${perc}`), kulcs = Object.keys(j.result).find(k => k !== "last");
          const z = j.result[kulcs].map(r => ({ t: r[0] * 1000, o: +r[1], h: +r[2], l: +r[3], c: +r[4] })).filter(x => idok(x.t) < idok(most));
          await this.tar.put(tar + m.k, z);
          L[m.k] = { ...szint(z), t: most };
        } catch {}
      } else if (!m && !toltott && (!A[eredm] || most - A[eredm].t > 864e5 || A[eredm].v !== JEL_V)) {
        toltott = true; const adat = {};
        for (const x of PIACOK.filter(y => y.kr)) { const z = await this.tar.get(tar + x.k); if (z?.length > 250) adat[x.k] = z; }
        if (adat.BTC) A[eredm] = { ...jelTeszt(adat, faj), v: JEL_V };
      }
    }
    return jelFrissit(A);
  }

  async ertesit() {
    const cimek = (await this.tar.get("push")) || []; if (!cimek.length) return {};
    const ki = await kuld(this.tar, cimek), marad = cimek.filter(u => ki[u] !== 404 && ki[u] !== 410);
    if (marad.length !== cimek.length) await this.tar.put("push", marad);
    return ki;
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
    if (ut === "/kiszallas") {   // a kiszállási szabályok összevetése, legfeljebb 6 óránként számolja újra
      let v = await this.tar.get("kiszallas");
      if (!v || Date.now() - v.t > 6 * 3600e3 || v.v !== 1) {
        v = { t: Date.now(), v: 1 };
        for (const [faj, tar] of [["nagy", "nap:"], ["gyors", "negy:"]]) {
          const adat = {};
          for (const x of PIACOK.filter(y => y.kr)) { const z = await this.tar.get(tar + x.k); if (z?.length > 250) adat[x.k] = z; }
          v[faj] = kiszTeszt(adat, faj);
        }
        await this.tar.put("kiszallas", v);
      }
      return Response.json(v);
    }
    if (ut === "/kulcs") return Response.json({ kulcs: (await kulcsPar(this.tar)).nyilv });
    if (ut === "/jelzes.json") { const A = await this.tar.get("allapot"); return Response.json({ proba: (await this.tar.get("probaT")) || 0, hir: A?.jelz?.hir || null, hirek: A?.jelz?.hirek || [] }); }
    if (ut === "/feliratkozas") {   // { vegpont, ki? }: csak a nagy push-szolgáltatók címeit fogadja el
      const { vegpont, ki } = await keres.json().catch(() => ({}));
      if (typeof vegpont !== "string" || vegpont.length > 1000 || !PUSH_HOST.test(vegpont)) return Response.json({ hiba: "rossz cím" }, { status: 400 });
      let c = ((await this.tar.get("push")) || []).filter(u => u !== vegpont);
      if (!ki) c = [...c, vegpont].slice(-10);
      await this.tar.put("push", c);
      if (ki) return Response.json({ ok: true });
      await this.tar.put("probaT", Date.now());
      return Response.json({ ok: true, allapot: (await kuld(this.tar, [vegpont]))[vegpont] });   // rögtön küld egy próbát
    }
    const A = await this.tar.get("allapot");
    return A ? Response.json(A) : Response.json({ uzenet: "Az első kör még nem futott le." }, { status: 404 });
  }
}

const JEL_V = 2;
const TESZT_V = 6;   // emeld, ha a szabályok változnak
const FEJ = { "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store" };
const asztal = env => env.ASZTAL.get(env.ASZTAL.idFromName("fo"));

export default {
  async scheduled(esemeny, env) { await asztal(env).fetch("https://asztal/idozito"); },

  async fetch(keres, env) {
    const ut = new URL(keres.url).pathname;
    let v;
    if (keres.method === "GET" && ut === "/proba-forras") {   // ideiglenes
      const U = {
        krx: "https://api.kraken.com/0/public/OHLC?pair=AAPLxUSD&interval=1440&asset_class=tokenized_asset",
        krt: "https://api.kraken.com/0/public/Ticker?pair=AAPLxUSD,NVDAxUSD&asset_class=tokenized_asset",
        krp: "https://api.kraken.com/0/public/AssetPairs?aclass_base=tokenized_asset",
        yh: "https://query1.finance.yahoo.com/v8/finance/chart/AAPL?range=2y&interval=1d",
        yh2: "https://query2.finance.yahoo.com/v8/finance/spark?symbols=AAPL,MSFT,SPY&range=1y&interval=1d",
        nq: "https://api.nasdaq.com/api/quote/AAPL/historical?assetclass=stocks&fromdate=2025-12-01&todate=2026-12-29&limit=300",
        nqs: "https://api.nasdaq.com/api/quote/AAPL/summary?assetclass=stocks",
        nqr: "https://api.nasdaq.com/api/analyst/AAPL/ratings",
        stq: "https://stooq.com/q/d/l/?s=aapl.us&i=d",
        sec: "https://data.sec.gov/api/xbrl/companyconcept/CIK0000320193/us-gaap/NetIncomeLoss.json",
        yrss: "https://feeds.finance.yahoo.com/rss/2.0/headline?s=AAPL&region=US&lang=en-US",
        grss: "https://news.google.com/rss/search?q=AAPL+stock+when:3d&hl=en-US&gl=US&ceid=US:en" };
      const ki = {};
      await Promise.all(Object.entries(U).map(async ([k, u]) => { try { const r = await fetch(u, { headers: { "User-Agent": k === "sec" ? "befektetesi-seged Ma1h3us@users.noreply.github.com" : "Mozilla/5.0 (compatible; befektetesi-seged)", Accept: "*/*" }, signal: AbortSignal.timeout(12000) }); const t = await r.text(); ki[k] = [r.status, t.length, t.slice(0, k === "krp" ? 700 : 350), t.slice(-250)]; } catch (e) { ki[k] = String(e); } }));
      return Response.json(ki, { headers: FEJ });
    }
    if (keres.method === "GET" && ut === "/allapot.json") v = await asztal(env).fetch("https://asztal/allapot.json");
    else if (keres.method === "GET" && ut === "/teszt") v = await asztal(env).fetch("https://asztal/teszt");
    else if (keres.method === "GET" && (ut === "/kulcs" || ut === "/kiszallas" || ut === "/jelzes.json")) v = await asztal(env).fetch("https://asztal" + ut);
    else if (keres.method === "POST" && ut === "/feliratkozas") v = await asztal(env).fetch("https://asztal/feliratkozas", { method: "POST", body: (await keres.text()).slice(0, 2000) });
    else if (keres.method === "POST" && ut === "/kor") v = await asztal(env).fetch("https://asztal/kor", { method: "POST" });
    else if (keres.method === "GET" && ut === "/") return new Response("Az AI kereskedőasztal szervere működik.", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    else return new Response("Nincs ilyen oldal.", { status: 404, headers: FEJ });
    v = new Response(v.body, v);
    for (const [k, e] of Object.entries(FEJ)) v.headers.set(k, e);
    return v;
  }
};
