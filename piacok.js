// Piacfigyelő a Kereskedőpult apphoz (pult/). Külön Durable Object példányban fut ("pult"), az AI asztal állapotához nem nyúl.
// Szabály: 1 órás gyertyákon az 50-es átlag adja a trendet; visszahúzódás az átlaghoz; 15 perces jelgyertya. Csak figyel és szól, nem köt.
const YH = "https://query1.finance.yahoo.com/v8/finance", FEJ = { "User-Agent": "Mozilla/5.0 (compatible; befektetesi-seged)" };
const TERV = "https://ma1h3us.github.io/befektetesi-seged/pult/terv.json";
// [nálunk, a Yahoonál]; mas: az ár nem ugyanaz, mint a MetaTraderben (határidős vagy tőzsdei árfolyam), csak a mozgása hasonló
const CSOP = [
  { range: "5d", l: [["EURUSD", "EURUSD=X"], ["GBPUSD", "GBPUSD=X"], ["USDJPY", "JPY=X"], ["USDCHF", "CHF=X"], ["USDCAD", "CAD=X"], ["AUDUSD", "AUDUSD=X"], ["NZDUSD", "NZDUSD=X"], ["EURGBP", "EURGBP=X"], ["EURJPY", "EURJPY=X"], ["GBPJPY", "GBPJPY=X"], ["AUDJPY", "AUDJPY=X"], ["EURCHF", "EURCHF=X"]] },
  { range: "1mo", mas: true, l: [["XAUUSD", "GC=F"], ["XAGUSD", "SI=F"], ["SPOTCRUDE", "CL=F"], ["US500", "ES=F"], ["NAS100", "NQ=F"], ["US30", "YM=F"], ["JPN225", "NKD=F"], ["GER40", "^GDAXI"], ["UK100", "^FTSE"]] },
  { range: "5d", l: [["BTCUSD", "BTC-USD"], ["ETHUSD", "ETH-USD"]] }];
const YNEV = Object.fromEntries(CSOP.flatMap(c => c.l));
const DEVK = k => /^(US500|NAS100|US30|SPOTCRUDE)$/.test(k) ? ["USD"] : k === "GER40" ? ["EUR"] : k === "UK100" ? ["GBP"] : k === "JPN225" ? ["JPY"] : [k.slice(0, 3), k.slice(3)];
const ABLAK = [[540, 690], [900, 1050]], SZUNET = 30;   // 9:00–11:30 és 15:00–17:30; hír előtt és után ennyi perc szünet

export function bpIdo(t) {   // budapesti nap, perc és a hét napja
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Budapest", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" }).formatToParts(t).map(x => [x.type, x.value]));
  return { nap: `${p.year}-${p.month}-${p.day}`, m: +p.hour * 60 + +p.minute, het: ["Sat", "Sun"].includes(p.weekday) };
}
const perc = s => { const m = /^(\d{1,2}):(\d{2})/.exec(s || ""); return m ? +m[1] * 60 + +m[2] : null; };
async function yj(ut) { const r = await fetch(YH + ut, { headers: FEJ, signal: AbortSignal.timeout(12000) }); if (!r.ok) throw new Error(`árfolyamhiba ${r.status}`); return r.json(); }
const kerek = x => +x.toPrecision(7);

// Egy piac állása az órás zárókból. ts: másodperc, c: záró; az utolsó pont a mostani ár.
export function allas(k, ts, c, most, mas) {
  const z = ts.map((t, i) => [t * 1000, c[i]]).filter(x => x[1] > 0); if (z.length < 52) return null;
  const [tu, p] = z.at(-1), b = z.filter(x => x[0] % 3600e3 === 0); if (b.length < 51) return null;
  if (tu - b.at(-1)[0] < 3600e3) b[b.length - 1] = [b.at(-1)[0], p];   // a most futó gyertya
  const C = b.map(x => x[1]), n = C.length, sma = i => { let s = 0; for (let j = i - 49; j <= i; j++) s += C[j]; return s / 50; };
  const ma = sma(n - 1), ma0 = sma(Math.max(49, n - 11)); let e = 0; for (let i = n - 49; i < n; i++) e += Math.abs(C[i] - C[i - 1]) / 49;
  if (!(e > 0)) return null;
  const trend = p > ma && ma >= ma0 ? "emelkedo" : p < ma && ma <= ma0 ? "eso" : "nincs", ir = trend === "emelkedo" ? 1 : trend === "eso" ? -1 : 0;
  const zarva = most - tu > 2 * 3600e3, zart = b.filter(x => x[0] + 3600e3 <= most).at(-1);
  let vissza = false;
  if (ir) { const d = i => ir * (C[i] - sma(i)) / e, v = []; for (let i = Math.max(49, n - 24); i < n; i++) v.push(d(i)); vissza = Math.min(...v.slice(-4)) <= 1 && Math.min(...v.slice(-4)) >= -1.5 && Math.max(...v.slice(0, -1)) >= 2.5; }
  return { k, ar: p, atlag: kerek(ma), trend, tav: +((p - ma) / e).toFixed(1), vissza: vissza && !zarva, jel: null, zaro: zart?.[1] ?? null, arT: tu, ...(zarva ? { zarva: true } : {}), ...(mas ? { mas: true } : {}) };
}
// 15 perces jelgyertya: a legutóbb lezárt gyertya az előző alja alatt (short) vagy csúcsa felett (vétel) zárt.
export function jelgyertya(G, ir, most) {
  const z = G.filter(g => g.t + 900e3 <= most); if (z.length < 6) return null;
  const a = z.at(-1), b = z.at(-2); if (most - (a.t + 900e3) > 1800e3 || a.t - b.t > 1800e3) return null;
  if (!(ir > 0 ? a.c > b.h : a.c < b.l)) return null;
  const u = z.slice(-12), r = z.slice(-14).reduce((s, g) => s + g.h - g.l, 0) / Math.min(14, z.length), sz = ir > 0 ? Math.min(...u.map(g => g.l)) - 0.25 * r : Math.max(...u.map(g => g.h)) + 0.25 * r;
  return ir * (a.c - sz) > 0 ? { t: a.t + 900e3, ir, be: kerek(a.c), stop: kerek(sz) } : null;
}
const hirSzunet = (terv, k, I) => terv?.datum === I.nap && (terv.hirek || []).some(h => h.fontos && perc(h.ido) != null && Math.abs(I.m - perc(h.ido)) < SZUNET && (!h.devizak?.length || DEVK(k).some(d => h.devizak.includes(d))));

async function pasztaz(o, V) {
  const most = Date.now(), I = bpIdo(most), L = [], hibak = [];
  if (most - (V.tervT || 0) > 15 * 60e3) { V.tervT = most; try { const r = await fetch(`${TERV}?t=${Math.floor(most / 6e4)}`, { signal: AbortSignal.timeout(8000) }); if (r.ok) V.terv = await r.json(); } catch {} }
  await Promise.all(CSOP.map(async cs => {
    try {
      const j = await yj(`/spark?symbols=${cs.l.map(x => encodeURIComponent(x[1])).join(",")}&range=${cs.range}&interval=60m`);
      for (const [k, y] of cs.l) { const a = j[y]?.close ? allas(k, j[y].timestamp, j[y].close, most, cs.mas) : null; if (a) L.push(a); else hibak.push(k); }
    } catch (e) { hibak.push(...cs.l.map(x => x[0])); V.hibaSzoveg = String(e?.message || e); }
  }));
  for (const k of hibak) { const r = V.lista?.find(x => x.k === k); if (r) L.push({ ...r, vissza: false, jel: null, regi: true }); }   // ami most nem jött meg, annak a régi ára marad
  const uj = [];
  await Promise.all(L.filter(x => x.vissza).sort((a, b) => Math.abs(a.tav) - Math.abs(b.tav)).slice(0, 10).map(async x => {
    try {
      const r = (await yj(`/chart/${encodeURIComponent(YNEV[x.k])}?range=${x.mas ? "1mo" : "5d"}&interval=15m`)).chart.result[0], q = r.indicators.quote[0];
      const G = r.timestamp.map((t, i) => ({ t: t * 1000, h: q.high[i], l: q.low[i], c: q.close[i] })).filter(g => g.t % 900e3 === 0 && g.h > 0 && g.l > 0 && g.c > 0).slice(-40);
      x.jel = jelgyertya(G, x.trend === "emelkedo" ? 1 : -1, most);
      if (x.jel && !I.het && ABLAK.some(a => I.m >= a[0] && I.m < a[1]) && !V.terv?.zarva && !hirSzunet(V.terv, x.k, I) && most - (V.utolso[x.k] || 0) > 2 * 3600e3) { V.utolso[x.k] = most; uj.push({ k: x.k, ...x.jel, mas: !!x.mas }); }
    } catch {}
  }));
  V.lista = L.sort((a, b) => Math.abs(a.tav) - Math.abs(b.tav)); V.t = most; V.hibak = hibak;
  if (uj.length) { V.hirek = uj; V.hirT = most; }
  await o.tar.put("piacok", V);
  if (uj.length) try { await o.ertesit(); } catch {}
}
// idozitett: hétköznap 7 és 22 óra között 5 percenként, máskor óránként; kérésre is frissít, ha az adat 7 percnél régebbi
export async function piacok(o, idozitett) {
  const most = Date.now(), I = bpIdo(most), V = (await o.tar.get("piacok")) || { t: 0, hirek: [], hirT: 0, utolso: {} };
  const kell = idozitett ? (!I.het && I.m >= 420 && I.m < 1320 ? I.m % 5 === 1 : I.m % 60 === 1) : most - V.t > 7 * 60e3 && most - (o.pfT || 0) > 60e3;
  if (kell && !o.pf) { o.pfT = most; o.pf = pasztaz(o, V).finally(() => { o.pf = null; }); }
  if (o.pf) await o.pf.catch(() => {});
  if (idozitett) return { ok: true };
  const U = (await o.tar.get("piacok")) || V;
  return { t: U.t, lista: U.lista || [], hibak: U.hibak || [], hirek: U.hirek || [], hirT: U.hirT || 0, terv: U.terv || null, proba: (await o.tar.get("probaT")) || 0 };
}
