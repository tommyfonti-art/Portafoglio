// Andamento nel tempo: si ricostruisce dagli ordini di Directa (data, sigla, acquisto o vendita, quote, prezzo).
// Tra un acquisto e l'altro il prezzo di ogni ETF è ricavato dai prezzi degli ordini: è una stima.
// Dal giorno in cui si preme «Aggiorna prezzi» si usano invece i valori veri, salvati ogni giorno.

export const giorno = s => Math.round(Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 86400000);
export const dataDa = g => new Date(g * 86400000).toISOString().slice(0, 10);

// Legge il file degli ordini: una riga per ordine, «2024-05-15;MWRD;A;4;115.86» (A = acquisto, V = vendita).
// Il prezzo può mancare (ordini «a mercato»): si stima dagli altri ordini della stessa sigla.
export function leggiOrdini(testo) {
  const ordini = [], scartate = [];
  for (const riga of String(testo).split(/\r?\n/)) {
    const r = riga.trim();
    if (!/^\d{4}-\d{2}-\d{2}/.test(r)) continue;
    const [d, sigla, tipo, n, p] = r.split(/[;\t]/).map(x => (x ?? '').trim());
    const q = parseFloat(String(n).replace(',', '.'));
    const pr = p ? parseFloat(p.replace(',', '.')) : null;
    if (!sigla || !/^[AV]$/i.test(tipo) || !(q > 0)) { scartate.push(r); continue; }
    ordini.push({ d: d.slice(0, 10), s: sigla.toUpperCase(), t: tipo.toUpperCase(), n: q, p: pr > 0 ? pr : null });
  }
  ordini.sort((a, b) => a.d.localeCompare(b.d));
  return { ordini, scartate };
}

// Prezzo di una sigla in un giorno, tra i prezzi noti (retta tra un ordine e il successivo).
function prezzoAl(serie, g) {
  if (!serie?.length) return null;
  if (g <= serie[0].g) return serie[0].p;
  const ult = serie[serie.length - 1];
  if (g >= ult.g) return ult.p;
  for (let i = 0; i < serie.length - 1; i++) {
    const a = serie[i], b = serie[i + 1];
    if (g >= a.g && g <= b.g) return b.g === a.g ? b.p : a.p + (b.p - a.p) * (g - a.g) / (b.g - a.g);
  }
  return ult.p;
}

function costruisciPrezzi(ordini, prezziOggi, gOggi) {
  const per = {};
  for (const o of ordini) if (o.p > 0) (per[o.s] ||= []).push({ g: giorno(o.d), p: o.p, o });
  const anomali = new Set(), serie = {};
  for (const [s, v] of Object.entries(per)) {
    v.sort((a, b) => a.g - b.g);
    serie[s] = [];
    v.forEach((x, i) => {
      const vicini = [v[i - 1], v[i + 1]].filter(Boolean).map(y => y.p);
      // un prezzo molto diverso da quelli prima e dopo è quasi certamente un errore di lettura: non si usa
      if (vicini.length && vicini.every(p => Math.abs(x.p / p - 1) > 0.5)) anomali.add(x.o);
      else serie[s].push({ g: x.g, p: x.p });
    });
  }
  for (const [s, p] of Object.entries(prezziOggi || {})) {
    if (p > 0 && serie[s]) { serie[s].push({ g: gOggi, p }); serie[s].sort((a, b) => a.g - b.g); }
  }
  return { serie, anomali };
}

// Serie per il grafico: valore degli ETF e soldi messi (acquisti meno vendite), con la data.
// prezziOggi: { SIGLA: prezzo }, valoreOggi: valore vero di adesso, foto: [{ d, v, c }] salvate a ogni aggiornamento.
// Con i bonifici: «soldi messi» = versati meno tolti, e il valore comprende anche la liquidità su Directa
// (nel passato stimata come versati meno acquisti netti, oggi quella vera).
export function serieAndamento({ ordini = [], foto = [], valoreOggi = 0, prezziOggi = {}, oggi, bonifici = [], liquiditaOggi = 0 }) {
  const r = serieSoloEtf({ ordini, foto, valoreOggi, prezziOggi, oggi });
  if (!bonifici.length || !r.punti.length) return { ...r, conBonifici: false };
  const bon = bonifici.map(b => ({ g: giorno(b.d), e: b.e })).sort((a, b) => a.g - b.g);
  const versati = g => bon.reduce((t, b) => t + (b.g <= g ? b.e : 0), 0);
  const ultimo = r.punti.length - 1;
  r.punti = r.punti.map((p, i) => {
    const ver = versati(p.g);
    const liq = i === ultimo ? liquiditaOggi : Math.max(0, ver - p.m);
    return { ...p, v: p.v + liq, m: ver };
  });
  return { ...r, conBonifici: true };
}

// Legge il file dei bonifici: una riga per bonifico, «2024-05-14;400» (versamento) o «2024-05-23;-195» (prelievo verso la banca).
export function leggiBonifici(testo) {
  const bonifici = [];
  for (const riga of String(testo).split(/\r?\n/)) {
    const r = riga.trim();
    if (!/^\d{4}-\d{2}-\d{2}/.test(r)) continue;
    const [d, imp] = r.split(/[;\t]/);
    const e = parseFloat(String(imp).replace(',', '.'));
    if (e) bonifici.push({ d: d.slice(0, 10), e });
  }
  return bonifici.sort((a, b) => a.d.localeCompare(b.d));
}

function serieSoloEtf({ ordini = [], foto = [], valoreOggi = 0, prezziOggi = {}, oggi }) {
  const gOggi = giorno(oggi);
  const punti = [];
  if (ordini.length) {
    const { serie, anomali } = costruisciPrezzi(ordini, prezziOggi, gOggi);
    const eventi = ordini.map(o => {
      const g = giorno(o.d);
      const p = o.p > 0 && !anomali.has(o) ? o.p : (prezzoAl(serie[o.s], g) ?? 0);
      return { g, s: o.s, dq: o.t === 'A' ? o.n : -o.n, dc: (o.t === 'A' ? 1 : -1) * o.n * p };
    });
    const stato = g => {
      const q = {}; let m = 0;
      for (const e of eventi) { if (e.g > g) break; q[e.s] = (q[e.s] || 0) + e.dq; m += e.dc; }
      return { q, m };
    };
    const valoreAl = (g, q) => Object.entries(q).reduce((t, [s, n]) => t + (Math.abs(n) > 1e-9 ? n * (prezzoAl(serie[s], g) ?? 0) : 0), 0);
    const g0 = eventi[0].g;
    const date = [g0];
    const ini = new Date(g0 * 86400000);
    for (let a = ini.getUTCFullYear(), me = ini.getUTCMonth() + 1; ; me++) {
      if (me > 11) { me = 0; a++; }
      const g = giorno(`${a}-${String(me + 1).padStart(2, '0')}-01`);
      if (g >= gOggi) break;
      date.push(g);
    }
    const primaFoto = foto.length ? giorno(foto[0].d) : Infinity;
    for (const g of date) {
      if (g >= primaFoto) break;
      const { q, m } = stato(g);
      punti.push({ g, v: valoreAl(g, q), m, stima: true });
    }
    for (const f of foto) {
      const g = giorno(f.d);
      if (g >= gOggi) continue;
      punti.push({ g, v: f.v, m: stato(g).m, stima: false });
    }
    punti.push({ g: gOggi, v: valoreOggi, m: stato(gOggi).m, stima: false });
  } else {
    for (const f of foto) if (giorno(f.d) < gOggi) punti.push({ g: giorno(f.d), v: f.v, m: f.c, stima: false });
    if (punti.length) punti.push({ g: gOggi, v: valoreOggi, m: foto[foto.length - 1].c, stima: false });
  }
  return { punti, stimato: punti.some(p => p.stima) };
}

// Confronto tra le quote che risultano dagli ordini e quelle scritte nel portafoglio.
export function controlloQuote(ordini, posizioni) {
  const somma = {};
  for (const o of ordini) somma[o.s] = (somma[o.s] || 0) + (o.t === 'A' ? o.n : -o.n);
  const righe = posizioni.map(p => {
    const dagliOrdini = somma[(p.nome || '').toUpperCase()] || 0;
    delete somma[(p.nome || '').toUpperCase()];
    return { nome: p.nome, ordini: dagliOrdini, portafoglio: p.quote || 0, ok: Math.abs(dagliOrdini - (p.quote || 0)) < 1e-6 };
  });
  for (const [s, n] of Object.entries(somma)) if (Math.abs(n) > 1e-9) righe.push({ nome: s, ordini: n, portafoglio: 0, ok: false });
  return righe;
}

// Vendite fatte: per ognuna incasso, guadagno sul prezzo medio di carico e tasse stimate.
// Regole italiane semplificate: guadagni degli ETF tassati sempre (26%, 12,5% per i titoli di Stato);
// le perdite vanno nello «zainetto» e si possono usare solo contro i guadagni degli ETC (oro, leva), non degli ETF.
const ETC = new Set(['WGLD', 'SGLD', 'QS5L']);
const STATO = new Set(['EM710', 'US1', 'EMI', 'GGOV']);
export function venditeDaOrdini(ordini, aliquote = {}) {
  const { serie, anomali } = costruisciPrezzi(ordini, {}, 0);
  const quote = {}, carico = {}, vendite = [];
  let zainetto = 0;
  for (const o of ordini) {
    const g = giorno(o.d);
    const stimato = !(o.p > 0) || anomali.has(o);
    const p = stimato ? (prezzoAl(serie[o.s], g) ?? 0) : o.p;
    const q = quote[o.s] || 0, c = carico[o.s] || 0;
    if (o.t === 'A') { quote[o.s] = q + o.n; carico[o.s] = c + o.n * p; continue; }
    const pmc = q > 0 ? c / q : p;
    const incasso = o.n * p, guadagno = (p - pmc) * o.n;
    const etc = ETC.has(o.s);
    const aliq = (aliquote[o.s] ?? (STATO.has(o.s) ? 12.5 : 26)) / 100;
    let imponibile = 0;
    if (guadagno < 0) zainetto += -guadagno;
    else if (etc) { const usato = Math.min(zainetto, guadagno); zainetto -= usato; imponibile = guadagno - usato; }
    else imponibile = guadagno;
    vendite.push({ d: o.d, s: o.s, n: o.n, p, stimato, incasso, guadagno, tasse: imponibile * aliq });
    quote[o.s] = q - o.n; carico[o.s] = q - o.n > 1e-9 ? pmc * (q - o.n) : 0;
  }
  return { vendite, zainetto };
}
