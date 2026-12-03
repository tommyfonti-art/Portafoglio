import { firebaseConfig } from './firebase-config.js';
import { riepilogo, calcolaAcquisti, nuovoPmc, simula, valorePos, caricoPos, CLASSI, PERCENTILI } from './calcoli.js';
import { leggiOrdini, leggiBonifici, serieAndamento, controlloQuote, venditeDaOrdini, giorno, dataDa } from './storico.js';

// ---------- Dati di partenza (modificabili tutti dal sito) ----------
function classeDi(id) {
  return ({ mwrd: 'azioni', a500: 'azioni', em710: 'obbligazioni', wgld: 'oro', xeon: 'liquidita', us1: 'dollaro', infl: 'inflazione', qqq5: 'leva' })[id] || 'azioni';
}
// Le quote di ognuno stanno solo nel suo profilo su Firebase, mai nel codice (che è pubblico).
const EMI = { id: 'infl', nome: 'EMI', descr: 'Amundi Euro Gov Inflation-Linked Bond', isin: 'LU1650491282', simbolo: 'EMI.MI', target: 0, quote: 0, pmc: 0, prezzo: 0, ter: 0.09, mu: 3, sigma: 7, classe: 'inflazione', aliquota: 12.5 };
const ISIN_TOMMI = { mwrd: 'IE000BI8OT95', a500: 'LU1681048804', em710: 'LU1287023185', wgld: 'JE00BN2CJ301', xeon: 'LU0290358497', us1: 'LU1407887089', infl: 'LU1650491282' };
// Stime di partenza per tipo di ETF: rendimento annuo composto e volatilità.
const STIME = { azioni: [8, 16], obbligazioni: [3.5, 7], inflazione: [3, 7], oro: [4.5, 15], liquidita: [2, 0.5], dollaro: [2, 8], leva: [10, 80] };

const statoVuoto = () => ({
  versione: 1,
  posizioni: [],
  liquidita: 0,
  storico: [],
  ordini: [],
  bonifici: [],
  foto: [],
  impostazioni: { bollo: 0.2, anni: 30, versamentoMensile: 0, simulazioni: 3000, commissione: 0, inflazione: 2, versamentoCresce: false, ribilanciamento: 'versamenti', percentile: 50, costiExtra: [], aggiornato30: true, toltoQS5L: true },
  ultimaSim: null,
  prezziAggiornati: null
});

let stato = statoVuoto();
let utente = null, db = null, fs = null, authMod = null, auth = null;
let vista = 'riepilogo';
let propostaVersamento = null;
let ultimaSimulazione = null;
let apriPosizione = null;

// ---------- Formattazione ----------
// Con l'occhio chiuso le cifre in euro diventano pallini (le percentuali restano).
const cifreNascoste = () => !!stato.impostazioni?.nascondiCifre;
const euro = (x, dec = 2) => cifreNascoste() ? '•••• €' : (x ?? 0).toLocaleString('it-IT', { style: 'currency', currency: 'EUR', minimumFractionDigits: dec, maximumFractionDigits: dec });
const pct = (x, dec = 1) => ((x ?? 0) * 100).toLocaleString('it-IT', { minimumFractionDigits: dec, maximumFractionDigits: dec }) + '%';
const num = (x, dec = 2) => (x ?? 0).toLocaleString('it-IT', { minimumFractionDigits: dec, maximumFractionDigits: dec });
const segno = x => x > 0.005 ? 'positivo' : x < -0.005 ? 'negativo' : '';
const leggiNum = v => { const n = parseFloat(String(v).replace(/\./g, '').replace(',', '.')); return isNaN(n) ? 0 : n; };
const leggiNumSemplice = v => { const n = parseFloat(String(v).replace(',', '.')); return isNaN(n) ? 0 : n; };
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function avviso(testo, ms = 2600) {
  const a = $('#avviso'); a.textContent = testo; a.classList.remove('nascosto');
  clearTimeout(avviso.t); avviso.t = setTimeout(() => a.classList.add('nascosto'), ms);
}

// ---------- Salvataggio ----------
const CHIAVE_LOCALE = 'portafoglio-stato-v3';
const usaFirebase = !!firebaseConfig.apiKey;

function unisci(dati) {
  const base = statoVuoto();
  const s = { ...base, ...dati, impostazioni: { ...base.impostazioni, ...(dati.impostazioni || {}) } };
  const tommi = s.posizioni.some(p => p.id === 'mwrd');
  if (tommi && !s.posizioni.some(p => p.id === 'infl')) {
    const infl = structuredClone(EMI);
    const dopo = s.posizioni.findIndex(p => p.id === 'us1');
    s.posizioni.splice(dopo >= 0 ? dopo + 1 : s.posizioni.length, 0, infl);
  }
  for (const p of s.posizioni) {
    if (!p.classe) p.classe = p.correlato === false ? 'liquidita' : classeDi(p.id);
    if (p.aliquota == null) p.aliquota = CLASSI[p.classe]?.aliquota ?? 26;
    delete p.correlato;
  }
  if (!s.impostazioni.aggiornato30) { s.impostazioni.anni = 30; s.impostazioni.aggiornato30 = true; }
  if (!Array.isArray(s.impostazioni.costiExtra)) s.impostazioni.costiExtra = [];
  if (!s.impostazioni.toltoQS5L) { s.posizioni = s.posizioni.filter(p => p.id !== 'qqq5'); s.impostazioni.toltoQS5L = true; }
  for (const p of s.posizioni) if (!p.isin && ISIN_TOMMI[p.id]) p.isin = ISIN_TOMMI[p.id];
  const infl = s.posizioni.find(p => p.id === 'infl');
  if (infl && !infl.simbolo) Object.assign(infl, { nome: 'EMI', descr: 'Amundi Euro Gov Inflation-Linked Bond', simbolo: 'EMI.MI', ter: 0.09, sigma: 7 });
  return s;
}

async function carica() {
  if (usaFirebase && utente) {
    const snap = await fs.getDoc(fs.doc(db, 'portafogli', utente.uid));
    if (snap.exists()) stato = unisci(JSON.parse(snap.data().stato));
    else {
      // Primo accesso: profilo nuovo e vuoto.
      stato = statoVuoto();
      await fs.setDoc(fs.doc(db, 'portafogli', utente.uid), { stato: JSON.stringify(stato), aggiornato: new Date().toISOString() });
    }
  } else {
    try { const s = localStorage.getItem(CHIAVE_LOCALE); if (s) stato = unisci(JSON.parse(s)); } catch {}
  }
}

let attesaSalva = null;
function salva() {
  try { localStorage.setItem(CHIAVE_LOCALE, JSON.stringify(stato)); } catch {}
  if (!(usaFirebase && utente)) { segnaSalvato('Salvato su questo dispositivo'); return; }
  segnaSalvato('Salvataggio…');
  window.portafoglioSalvataggio = true; // l'aggiornamento automatico aspetta che finisca
  clearTimeout(attesaSalva);
  attesaSalva = setTimeout(async () => {
    try {
      await fs.setDoc(fs.doc(db, 'portafogli', utente.uid), { stato: JSON.stringify(stato), aggiornato: new Date().toISOString() });
      segnaSalvato('Salvato');
      window.portafoglioSalvataggio = false;
    } catch (e) { segnaSalvato('Errore di salvataggio'); avviso('Non riesco a salvare: ' + e.message); }
  }, 500);
}
const segnaSalvato = t => { $('#stato-salvataggio').textContent = t; };

// ---------- Prezzi ----------
// Richiesta con tempo massimo: se il server non risponde, si passa oltre invece di restare bloccati.
async function chiedi(url, ms = 12000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { cache: 'no-store', signal: ctl.signal }); } finally { clearTimeout(t); }
}

// Indirizzo del ponte su Cloudflare: prezzi presi da Borsa Italiana nel momento in cui premi il tasto.
const PONTE_PREZZI = 'https://prezzi-portafoglio.tommyfonti.workers.dev/';

async function aggiornaPrezzi(bottone) {
  if (bottone) { bottone.disabled = true; bottone.textContent = 'Aggiorno…'; }
  const conIsin = stato.posizioni.filter(p => p.isin && (p.quote > 0 || p.target > 0));
  const trovati = new Set();
  let quando = null;
  // 1) il ponte su Cloudflare: prima tutti insieme, poi chi non ha risposto si richiede uno alla volta
  //    (Borsa Italiana a volte non risponde se arrivano troppe richieste insieme)
  const chiediPonte = async p => {
    try {
      const r = await chiedi(PONTE_PREZZI + '?isin=' + p.isin, 12000);
      const j = r.ok ? await r.json() : null;
      const v = j?.prezzi?.[p.isin.toUpperCase()];
      if (v > 0) { p.prezzo = v; trovati.add(p.id); quando = j.ora || new Date().toISOString(); p.prezzoData = quando; p.prezzoFonte = 'borsa'; }
    } catch {}
  };
  await Promise.all(conIsin.map(chiediPonte));
  for (let giro = 0; giro < 2; giro++) {
    const ancoraDaFare = conIsin.filter(p => !trovati.has(p.id));
    if (!ancoraDaFare.length) break;
    for (const p of ancoraDaFare) { await new Promise(r => setTimeout(r, 800)); await chiediPonte(p); }
  }
  // 2) per quelli che mancano ancora, l'ultimo prezzo salvato su GitHub, ma solo se è più recente di quello che c'è già
  const mancanti = conIsin.filter(p => !trovati.has(p.id));
  if (mancanti.length) {
    try {
      const r = await chiedi('prezzi.json?t=' + Date.now(), 6000);
      const arch = r.ok ? (await r.json()).prezzi || {} : {};
      for (const p of mancanti) {
        const a = arch[(p.simbolo || '').toUpperCase()];
        const piuNuovo = !(p.prezzo > 0) || !p.prezzoData || (a?.data && new Date(a.data) > new Date(p.prezzoData));
        if (a?.prezzo > 0 && piuNuovo) { p.prezzo = a.prezzo; p.prezzoData = a.data || null; p.prezzoFonte = 'archivio'; }
      }
    } catch {}
  }
  // la data in alto è quella dei prezzi presi adesso da Borsa Italiana; quelli vecchi vengono segnati a parte
  if (quando) stato.prezziAggiornati = quando;
  if (quando && !prezziVecchi().length) registraFoto();
  festeggiaTraguardo();
  salva(); disegna();
  const vecchi = prezziVecchi().map(p => p.nome + ' (' + dataCorta(p.prezzoData) + ')');
  if (!quando) avviso('Borsa Italiana non risponde: restano i prezzi di prima. Controlla la connessione e riprova.', 5000);
  else if (vecchi.length) avviso('Prezzo non aggiornato per ' + vecchi.join(', ') + ': Borsa Italiana non ha risposto. Riprova tra poco o scrivilo a mano in Posizioni.', 6000);
  else avviso('Prezzi aggiornati');
}

// Una foto al giorno del valore e del costo: serve al grafico dell'andamento.
function registraFoto() {
  const v = stato.posizioni.reduce((t, p) => t + valorePos(p), 0);
  if (!(v > 0)) return;
  const d = new Date().toLocaleDateString('sv-SE');
  const c = stato.posizioni.reduce((t, p) => t + caricoPos(p), 0);
  const f = { d, v: Math.round(v * 100) / 100, c: Math.round(c * 100) / 100 };
  if (!Array.isArray(stato.foto)) stato.foto = [];
  const i = stato.foto.findIndex(x => x.d === d);
  if (i >= 0) stato.foto[i] = f; else stato.foto.push(f);
  stato.foto.sort((a, b) => a.d.localeCompare(b.d));
}

// Da oggi acquisti, vendite e bonifici si registrano nell'app: niente più file da modificare.
function aggiungiOrdine(nome, tipo, quote, prezzo) {
  if (!Array.isArray(stato.ordini)) stato.ordini = [];
  stato.ordini.push({ d: new Date().toLocaleDateString('sv-SE'), s: (nome || '').toUpperCase(), t: tipo, n: quote, p: prezzo > 0 ? prezzo : null });
  stato.ordini.sort((x, y) => x.d.localeCompare(y.d));
}
function aggiungiBonifico(d, e) {
  if (!Array.isArray(stato.bonifici)) stato.bonifici = [];
  stato.bonifici.push({ d, e });
  stato.bonifici.sort((x, y) => x.d.localeCompare(y.d));
}

function festeggiaTraguardo() {
  const TR = [20000, 25000, 30000, 40000, 50000, 75000, 100000, 150000, 200000, 250000, 300000, 400000, 500000, 750000, 1000000];
  const v = stato.posizioni.reduce((t, p) => t + valorePos(p), 0) + ((stato.bonifici || []).length ? stato.liquidita || 0 : 0);
  const raggiunto = TR.filter(t => t <= v).pop() || 0;
  const prima = stato.impostazioni.traguardo;
  if (prima == null) { stato.impostazioni.traguardo = raggiunto; return; }
  if (raggiunto > prima) { stato.impostazioni.traguardo = raggiunto; setTimeout(() => avviso('★ Traguardo raggiunto: ' + euro(raggiunto, 0) + '! Complimenti!', 6000), 2800); }
}

// ---------- Viste ----------
const OCCHIO_APERTO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
const OCCHIO_CHIUSO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.5 10.5 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.8 8.5 2 12 2 12s3.6 7 10 7a9.8 9.8 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
function disegna() {
  const oc = $('#occhio-cifre');
  if (oc) { oc.innerHTML = cifreNascoste() ? OCCHIO_CHIUSO : OCCHIO_APERTO; oc.setAttribute('aria-label', cifreNascoste() ? 'Mostra le cifre' : 'Nascondi le cifre');
    oc.onclick = () => { stato.impostazioni.nascondiCifre = !cifreNascoste(); salva(); disegna(); }; }
  const titoli = { riepilogo: 'Riepilogo', versamento: 'Versamento', posizioni: 'Posizioni', simulazione: 'Simulazione', altro: 'Altro' };
  $('#titolo').textContent = titoli[vista];
  document.querySelectorAll('nav button').forEach(b => b.classList.toggle('attivo', b.dataset.vista === vista));
  const c = $('#contenuto');
  c.dataset.vista = vista; // per l'impaginazione su iPad e Mac
  c.innerHTML = ({ riepilogo: vRiepilogo, versamento: vVersamento, posizioni: vPosizioni, simulazione: vSimulazione, altro: vAltro })[vista]();
  ({ riepilogo: aRiepilogo, versamento: aVersamento, posizioni: aPosizioni, simulazione: aSimulazione, altro: aAltro })[vista]?.();
}

function dataPrezzi() {
  if (!stato.prezziAggiornati) return 'Prezzi mai aggiornati';
  const d = new Date(stato.prezziAggiornati);
  let t = 'Prezzi del ' + d.toLocaleDateString('it-IT') + ' alle ' + d.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
  const vecchi = prezziVecchi();
  if (vecchi.length) t += ` · <span style="color:var(--giallo);font-weight:600">non aggiornati: ${vecchi.map(p => esc(p.nome) + ' del ' + dataCorta(p.prezzoData)).join(', ')}</span>`;
  return t;
}
// data breve di un prezzo (es. 20/11), o «data sconosciuta»
function dataCorta(q) {
  const d = q ? new Date(q) : null;
  return d && !isNaN(d) ? d.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' }) : 'data sconosciuta';
}
// ETF con un prezzo più vecchio dell'ultimo aggiornamento (Borsa Italiana non ha risposto, o mai aggiornato):
// un prezzo scritto a mano dopo l'aggiornamento conta come nuovo
function prezziVecchi() {
  const rif = stato.prezziAggiornati ? new Date(stato.prezziAggiornati).getTime() : null;
  if (!rif) return [];
  return stato.posizioni.filter(p => (p.quote > 0 || p.target > 0) && p.prezzo > 0 && (
    p.prezzoFonte === 'archivio' || !p.prezzoData || rif - new Date(p.prezzoData).getTime() > 30 * 60 * 1000));
}

function variazioneGiorno() {
  let ora = 0, prima = 0;
  for (const p of stato.posizioni) if (p.prima > 0 && p.prezzo > 0 && p.quote > 0) { ora += p.quote * p.prezzo; prima += p.quote * p.prima; }
  return prima > 0 ? { euro: ora - prima, pct: ora / prima - 1 } : null;
}
const COLORI_CLASSE = { azioni: '#1F5C46', obbligazioni: '#4C7DB0', inflazione: '#8FB0D6', oro: '#C98A1B', liquidita: '#A3ABA6', dollaro: '#6B5CA5', leva: '#C7372F' };
function schedaEquilibrio(r) {
  if (!(r.totale > 0)) return '';
  const sommaT = r.sommaTarget || 100;
  // per tipo di investimento: peso attuale e obiettivo
  const classi = {};
  for (const p of stato.posizioni) {
    const k = p.classe || 'azioni';
    classi[k] = classi[k] || { ora: 0, obi: 0 };
    classi[k].ora += valorePos(p) / r.totale;
    classi[k].obi += (p.target || 0) / sommaT;
  }
  const liq = stato.liquidita / r.totale;
  // l'ETF più lontano dal suo obiettivo
  let lontano = null;
  for (const p of stato.posizioni) {
    if (!(p.target > 0) && !(p.quote > 0)) continue;
    const d = valorePos(p) / r.totale - (p.target || 0) / sommaT;
    if (!lontano || Math.abs(d) > Math.abs(lontano.d)) lontano = { p, d };
  }
  const inEquilibrio = !lontano || Math.abs(lontano.d) < 0.02;
  const stato1 = inEquilibrio
    ? `<div class="positivo">In equilibrio: ogni ETF è entro 2 punti dal suo obiettivo</div>`
    : `<div class="${lontano.d > 0 ? 'positivo' : 'negativo'}">${esc(lontano.p.nome)} è ${lontano.d > 0 ? 'sopra' : 'sotto'} l'obiettivo di ${pct(Math.abs(lontano.d))}</div>`;
  // ribilanciamento solo con acquisti: con la liquidità che hai, cosa comprare; e cosa non comprare perché ne hai già troppo
  let prossimo = '';
  if (stato.posizioni.every(p => !(p.target > 0) || p.prezzo > 0)) {
    const r2 = calcolaAcquisti(stato, 0, true);
    const tot = r.totale, sT = r.sommaTarget || 100;
    const righe = stato.posizioni.filter(p => p.target > 0 || p.quote > 0).map(p => {
      const q = r2.righe.find(x => x.id === p.id)?.quote || 0;
      const scost = valorePos(p) / tot - (p.target || 0) / sT;
      return { p, q, scost };
    });
    const voce = x => x.q > 0
      ? `<div class="riga"><span class="positivo">Compra ${x.q} ${esc(x.p.nome)}</span><span class="pos3-val">${euro(x.q * x.p.prezzo, 0)}</span></div>`
      : x.scost > 0.0005
        ? `<div class="riga"><span><b>${esc(x.p.nome)}</b> <span class="piccolo" style="color:var(--giallo);font-weight:600">ne hai già troppo (+${pct(x.scost)})</span></span><span class="tenue piccolo">non comprare</span></div>`
        : `<div class="riga"><span><b>${esc(x.p.nome)}</b> <span class="tenue piccolo">${Math.abs(x.scost) < 0.0005 ? 'in pari' : 'sotto di ' + pct(-x.scost)}</span></span><span class="tenue piccolo">${Math.abs(x.scost) < 0.0005 ? '' : 'la liquidità non basta'}</span></div>`;
    // quanti soldi servirebbero per arrivare in pari senza vendere niente
    let totPari = 0;
    for (const p of stato.posizioni) if (p.target > 0) totPari = Math.max(totPari, valorePos(p) / ((p.target) / sT));
    const serve = Math.max(0, totPari - (tot - (stato.liquidita || 0)) - (stato.liquidita || 0));
    prossimo = `<div style="margin-top:14px">
      <h2 style="margin-bottom:4px">Cosa comprare</h2>
      <div class="tenue piccolo">Con la liquidità che hai adesso (${euro(stato.liquidita, 0)}), senza vendere niente</div>
      ${righe.sort((a, b) => (b.q > 0) - (a.q > 0) || a.scost - b.scost).map(voce).join('')}
      <div class="tenue piccolo" style="margin-top:6px">Spesa ${euro((stato.liquidita || 0) - r2.residuo, 0)} · liquidità che resta ${euro(r2.residuo, 0)}${serve > 1 ? ` · per essere tutti in pari senza vendere servirebbero altri ${euro(serve, 0)}` : ''}</div>
    </div>`;
  }
  const perTipo = stato.impostazioni.equilibrioPerTipo === true;
  // elementi del grafico: per ETF oppure per tipo di investimento
  const elementi = perTipo
    ? Object.entries(classi).filter(([, c]) => c.ora > 0.0005 || c.obi > 0).map(([k, c]) => ({ nome: CLASSI[k]?.nome || k, ora: c.ora, obi: c.obi, colore: COLORI_CLASSE[k] || '#888' }))
    : stato.posizioni.filter(p => p.quote > 0 || p.target > 0).map((p, i) => ({ nome: p.nome, ora: valorePos(p) / r.totale, obi: (p.target || 0) / sommaT, colore: COLORI_ETF[i % COLORI_ETF.length] }));
  if (liq > 0.0005) elementi.push({ nome: 'Liquidità sul conto', ora: liq, obi: 0, colore: '#D6D0C2', liq: true });
  return `<div class="scheda">
    <h2>Equilibrio del portafoglio</h2>
    ${stato1}
    <div class="scelta2"><button class="${perTipo ? '' : 'attivo'}" data-eq="etf">Per ETF</button><button class="${perTipo ? 'attivo' : ''}" data-eq="tipo">Per tipo</button></div>
    <div class="ciambella-box">${ciambella(elementi, r.totale)}</div>
    ${elementi.map(x => {
      const d = x.ora - x.obi;
      return `<div class="riga voce-eq"><span class="nome-eq"><i class="pallino" style="background:${x.colore}"></i>${esc(x.nome)}</span>
        <span class="destra"><span class="perc-grande">${pct(x.ora)}</span>
        <span class="piccolo">${x.liq ? '<span class="tenue">non investita</span>' : `<span class="tenue">obiettivo ${pct(x.obi, 0)}</span> · <span class="${Math.abs(d) < 0.0005 ? '' : segno(d * 100)}">dall'obiettivo ${d >= 0 ? '+' : ''}${pct(d)}</span>`}</span></span></div>`;
    }).join('')}
    ${prossimo}
  </div>`;
}
const COLORI_ETF = ['#1F5C46', '#4FA37A', '#4C7DB0', '#C98A1B', '#8E9A94', '#6B5CA5', '#8FB0D6', '#C7372F', '#D98C5F', '#5B8C8C'];
// Grafico a ciambella: ogni fetta è un pezzo del portafoglio, al centro il valore totale.
function ciambella(el, totale) {
  const R = 70, C = 2 * Math.PI * R;
  let giro = 0;
  const fette = el.filter(x => x.ora > 0).map(x => {
    const lungo = x.ora * C;
    const f = `<circle r="${R}" cx="100" cy="100" fill="none" stroke="${x.colore}" stroke-width="30" stroke-dasharray="${Math.max(lungo - 1.5, 0.5)} ${C}" stroke-dashoffset="${-giro}" transform="rotate(-90 100 100)"/>`;
    giro += lungo;
    return f;
  }).join('');
  const etichette = (() => { let g = 0; return el.filter(x => x.ora > 0).map(x => {
    const medio = (g + x.ora / 2) * 2 * Math.PI - Math.PI / 2; g += x.ora;
    if (x.ora < 0.06) return '';
    return `<text x="${100 + R * Math.cos(medio)}" y="${100 + R * Math.sin(medio) + 4}" text-anchor="middle" class="et-fetta">${Math.round(x.ora * 100)}%</text>`;
  }).join(''); })();
  return `<svg viewBox="0 0 200 200" width="220" height="220" role="img" aria-label="Grafico del portafoglio">${fette}${etichette}
    <text x="100" y="94" text-anchor="middle" class="centro-et">Totale</text>
    <text x="100" y="116" text-anchor="middle" class="centro-val">${euro(totale, 0)}</text></svg>`;
}
// Grafico dell'andamento: linea verde = valore degli ETF, linea grigia = soldi messi (acquisti meno vendite).
function schedaAndamento() {
  const oggi = new Date().toLocaleDateString('sv-SE');
  const prezziOggi = {};
  for (const p of stato.posizioni) if (p.prezzo > 0) prezziOggi[(p.nome || '').toUpperCase()] = p.prezzo;
  const valoreOggi = stato.posizioni.reduce((t, p) => t + valorePos(p), 0);
  const r = serieAndamento({ ordini: stato.ordini || [], foto: stato.foto || [], valoreOggi, prezziOggi, oggi, bonifici: stato.bonifici || [], liquiditaOggi: stato.liquidita || 0 });
  if (r.punti.length < 2) return '';
  const per = stato.impostazioni.graficoPeriodo || 'tutto';
  let pt = r.punti;
  if (per === 'anno') { const lim = giorno(oggi) - 365; const f = r.punti.filter(p => p.g >= lim); if (f.length >= 2) pt = f; }
  const W = 340, H = 200, ml = 46, mr = 8, mt = 22, mb = 24;
  // Traguardi: 20, 25, 30, 40, 50 mila, poi 75, 100 mila e così via
  const TRAGUARDI = [20000, 25000, 30000, 40000, 50000, 75000, 100000, 150000, 200000, 250000, 300000, 400000, 500000, 750000, 1000000];
  const valoreAdesso = r.punti[r.punti.length - 1].v;
  const prossimo = TRAGUARDI.find(t => t > valoreAdesso);
  const massimo = Math.max(...pt.map(p => Math.max(p.v, p.m)), 1);
  const alto = prossimo && prossimo <= massimo * 1.3 ? prossimo : massimo;
  const basso = per === 'anno' ? Math.min(...pt.map(p => Math.min(p.v, p.m))) * 0.95 : 0;
  const passo = (() => { const g = (alto - basso) / 4, e = Math.pow(10, Math.floor(Math.log10(g))), f = g / e; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * e; })();
  const y0 = Math.floor(basso / passo) * passo, y1 = Math.ceil(alto / passo) * passo;
  const g0 = pt[0].g, g1 = pt[pt.length - 1].g;
  const X = g => ml + (g - g0) / Math.max(g1 - g0, 1) * (W - ml - mr);
  const Y = v => mt + (1 - (v - y0) / Math.max(y1 - y0, 1)) * (H - mt - mb);
  const linea = k => pt.map((p, i) => (i ? 'L' : 'M') + X(p.g).toFixed(1) + ' ' + Y(p[k]).toFixed(1)).join('');
  const migliaia = v => cifreNascoste() ? '' : v >= 1000 ? num(v / 1000, v % 1000 ? 1 : 0) + ' mila' : num(v, 0);
  let griglia = '';
  for (let v = y0; v <= y1 + 1e-6; v += passo) griglia += `<line x1="${ml}" x2="${W - mr}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" class="gr-linea"/><text x="${ml - 5}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end" class="gr-et">${migliaia(v)}</text>`;
  const mesi = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];
  let asse = '';
  const tick = per === 'anno' ? 3 : 12;
  const d0 = new Date(g0 * 86400000);
  for (let a = d0.getUTCFullYear(), m = d0.getUTCMonth(); ; m++) {
    if (m > 11) { m -= 12; a++; }
    const g = giorno(`${a}-${String(m + 1).padStart(2, '0')}-01`);
    if (g > g1) break;
    if (g < g0 || (tick === 12 ? m !== 0 : m % tick !== 0)) continue;
    asse += `<text x="${X(g).toFixed(1)}" y="${H - 6}" text-anchor="middle" class="gr-et">${tick === 12 ? a : mesi[m] + ' ' + String(a).slice(2)}</text>`;
  }
  const ult = pt[pt.length - 1], gain = ult.v - ult.m;
  // stelle dove il valore ha superato un traguardo per la prima volta
  const stella = (x, y, r1) => { let d = ''; for (let i = 0; i < 10; i++) { const a = -Math.PI / 2 + i * Math.PI / 5, rr = i % 2 ? r1 * 0.45 : r1; d += (i ? 'L' : 'M') + (x + rr * Math.cos(a)).toFixed(1) + ' ' + (y + rr * Math.sin(a)).toFixed(1); } return d + 'Z'; };
  let stelle = '';
  for (const t of TRAGUARDI) {
    const i = pt.findIndex(p => p.v >= t);
    if (i < 0) break;
    const a = pt[i - 1], b = pt[i];
    const g = a && b.v !== a.v ? a.g + (t - a.v) / (b.v - a.v) * (b.g - a.g) : b.g;
    stelle += `<path d="${stella(X(g), Y(t), 8)}" class="gr-stella"/><text x="${Math.min(X(g), W - mr).toFixed(1)}" y="${(Y(t) + (X(g) > W - 40 ? 22 : -12)).toFixed(1)}" text-anchor="${X(g) > W - 40 ? 'end' : 'middle'}" class="gr-et-stella">${cifreNascoste() ? '★' : t / 1000 + ' mila'}</text>`;
  }
  const lineaProssimo = prossimo && prossimo <= alto ? `<line x1="${ml}" x2="${W - mr}" y1="${Y(prossimo).toFixed(1)}" y2="${Y(prossimo).toFixed(1)}" class="gr-traguardo"/><text x="${W - mr}" y="${(Y(prossimo) - 4).toFixed(1)}" text-anchor="end" class="gr-et-stella">${cifreNascoste() ? 'prossimo traguardo' : 'traguardo ' + prossimo / 1000 + ' mila'}</text>` : '';
  const giaRaggiunti = TRAGUARDI.filter(t => t <= valoreAdesso);
  const pezzoTraguardo = prossimo ? (() => { const prima = giaRaggiunti.length ? giaRaggiunti[giaRaggiunti.length - 1] : 0, f = Math.min(1, Math.max(0, (valoreAdesso - prima) / (prossimo - prima)));
    return `<div class="traguardo"><div class="r3"><span>Prossimo traguardo: <b>${euro(prossimo, 0)}</b></span><span class="tenue">mancano ${euro(prossimo - valoreAdesso, 0)}</span></div><div class="barra3"><div style="width:${(f * 100).toFixed(1)}%;background:var(--giallo)"></div></div>${giaRaggiunti.length ? `<div class="tenue piccolo">Traguardi raggiunti: ${cifreNascoste() ? giaRaggiunti.map(() => '★').join(' ') : giaRaggiunti.map(t => '★ ' + t / 1000 + ' mila').join(' · ')}</div>` : ''}</div>`; })() : '';
  const vers = (stato.bonifici || []).reduce((t, b) => t + Math.max(b.e, 0), 0), tolti = -(stato.bonifici || []).reduce((t, b) => t + Math.min(b.e, 0), 0);
  return `<div class="scheda">
    <h2>Andamento nel tempo</h2>
    <svg viewBox="0 0 ${W} ${H}" class="grafico" role="img" aria-label="Valore degli ETF e soldi messi nel tempo">${griglia}${asse}
      <path d="${linea('m')}" fill="none" class="gr-messi"/>
      ${lineaProssimo}
      <path d="${linea('v')}" fill="none" class="gr-valore"/>${stelle}</svg>
    <div class="gr-legenda"><span><i style="background:var(--accento)"></i>${r.conBonifici ? 'Valore (ETF e liquidità)' : 'Valore degli ETF'}</span><span><i style="background:var(--tenue)"></i>Soldi messi di tasca tua</span></div>
    ${pezzoTraguardo}
    <div class="scelta2"><button data-per="tutto" class="${per === 'tutto' ? 'attivo' : ''}">Da sempre</button><button data-per="anno" class="${per === 'anno' ? 'attivo' : ''}">Ultimo anno</button></div>
    ${r.conBonifici ? `
    <div class="riga"><span>Versati su Directa</span><b>${euro(vers, 0)}</b></div>
    <div class="riga"><span>Tolti e tornati in banca</span><b>${euro(tolti, 0)}</b></div>
    <div class="riga"><span>Soldi messi di tasca tua</span><b>${euro(ult.m, 0)}</b></div>
    <div class="riga"><span>Valore oggi (ETF e liquidità)</span><b>${euro(ult.v, 0)}</b></div>
    <div class="riga"><span><b>Guadagno vero</b></span><b class="${segno(gain)}">${gain >= 0 ? '+' : ''}${euro(gain, 0)}</b></div>
    <p class="tenue piccolo">Già tolte le tasse e i costi pagati. La liquidità è quella scritta in alto: tienila uguale a Directa.</p>` : `
    <div class="riga"><span>Soldi messi di tasca tua (acquisti meno vendite)</span><b>${euro(ult.m, 0)}</b></div>
    <div class="riga"><span>Valore degli ETF oggi</span><b>${euro(ult.v, 0)}</b></div>
    <div class="riga"><span>Differenza</span><b class="${segno(gain)}">${gain >= 0 ? '+' : ''}${euro(gain, 0)}</b></div>
    <p class="tenue piccolo">Per il guadagno vero carica i bonifici in Altro.</p>`}
    ${r.stimato ? '<p class="tenue piccolo">Fino a oggi i valori sono una stima: tra un acquisto e l\'altro i prezzi sono ricostruiti dai tuoi ordini. Da ora ogni «Aggiorna prezzi» salva il valore vero del giorno.</p>' : ''}
  </div>`;
}
// Vendite: dagli ordini caricati, più quelle registrate nell'app dopo l'ultimo ordine.
function schedaVendite() {
  const ord = stato.ordini || [];
  const aliq = {}; for (const p of stato.posizioni) aliq[(p.nome || '').toUpperCase()] = p.aliquota;
  const { vendite, zainetto } = venditeDaOrdini(ord, aliq);
  if (!vendite.length) return '';
  const tot = k => vendite.reduce((t, v) => t + v[k], 0);
  const inc = tot('incasso'), gua = tot('guadagno'), tas = tot('tasse');
  const aperta = !!stato.impostazioni.venditeAperte;
  return `<div class="scheda">
    <h2>Vendite</h2>
    <div class="riga"><span>Incassato vendendo</span><b>${euro(inc, 0)}</b></div>
    <div class="riga"><span>Guadagno sulle vendite</span><b class="${segno(gua)}">${gua >= 0 ? '+' : ''}${euro(gua, 0)}</b></div>
    <div class="riga"><span>Tasse pagate (stima)</span><b class="negativo">${euro(tas, 0)}</b></div>
    ${(stato.bonifici || []).length ? (() => { const t = -(stato.bonifici).reduce((s, b) => s + Math.min(b.e, 0), 0); return `<div class="riga"><span>Tolti e tornati in banca</span><b>${euro(t, 0)}</b></div><div class="riga"><span>Rimasti su Directa e ricomprati</span><b>${euro(Math.max(inc - t, 0), 0)}</b></div>`; })() : ''}
    <div class="riga"><span>Guadagno netto incassato</span><b class="${segno(gua - tas)}">${gua - tas >= 0 ? '+' : ''}${euro(gua - tas, 0)}</b></div>
    ${zainetto > 0.5 ? `<div class="riga"><span>Perdite da recuperare (zainetto)</span><b>${euro(zainetto, 0)}</b></div>` : ''}
    <button id="vendite-elenco" class="secondario">${aperta ? 'Nascondi' : 'Mostra'} le ${vendite.length} vendite</button>
    ${aperta ? vendite.slice().reverse().map(v => `<div class="riga" style="display:block">
      <div style="display:flex;justify-content:space-between"><span class="nome">${new Date(v.d).toLocaleDateString('it-IT')} · ${num(v.n, 0)} ${esc(v.s)}</span><b>${euro(v.incasso)}</b></div>
      <div class="tenue piccolo" style="display:flex;justify-content:space-between"><span>a ${num(v.p, 2)} €${v.stimato ? ' (prezzo stimato)' : ''}</span><span><span class="${segno(v.guadagno)}">${v.guadagno >= 0 ? '+' : ''}${euro(v.guadagno)}</span> · tasse ${euro(v.tasse)}</span></div></div>`).join('') : ''}
    <p class="tenue piccolo">Calcolato dai tuoi ordini con il prezzo medio di carico: è una stima. Le tasse vere le trovi nel rendiconto fiscale di Directa. Le perdite degli ETF non si possono scalare dai guadagni degli ETF, solo da quelli di ETC come l'oro.</p>
  </div>`;
}
function etichettaPerc(q) {
  return q === 50 ? 'mediano (1 su 2)' : q < 50 ? `pessimista (${q}° percentile)` : `ottimista (${q}° percentile)`;
}
function schedaAttesa() {
  const u = stato.ultimaSim, q = stato.impostazioni.percentile || 50;
  if (!u) return `<div class="scheda"><h2>Rendimento atteso</h2><p class="tenue piccolo">Fai una simulazione per vedere qui il rendimento atteso.</p><button class="secondario" id="vai-sim">Vai alla simulazione</button></div>`;
  return `<div class="scheda">
    <h2>Rendimento atteso a ${u.anni} anni</h2>
    <select id="sel-perc">${PERCENTILI.map(x => `<option value="${x}" ${x === q ? 'selected' : ''}>Scenario ${etichettaPerc(x)}</option>`).join('')}</select>
    <div class="griglia2" style="margin-top:8px">
      <div class="cifra"><div class="et">Rendimento annuo</div><div class="val ${segno(u.rendimento[q] * 100)}">${pct(u.rendimento[q], 1)}</div></div>
      <div class="cifra"><div class="et">Tolta l'inflazione</div><div class="val ${segno(u.rendimentoReale[q] * 100)}">${pct(u.rendimentoReale[q], 1)}</div></div>
      <div class="cifra"><div class="et">Valore finale netto tasse</div><div class="val">${euro(u.netto[q], 0)}</div></div>
      <div class="cifra"><div class="et">In euro di oggi</div><div class="val">${euro(u.reale[q], 0)}</div></div>
    </div>
    <p class="tenue piccolo">Simulazione del ${new Date(u.data).toLocaleDateString('it-IT')} · versati in totale ${euro(u.versatoTotale, 0)}</p>
  </div>`;
}

// Riquadri del riepilogo: l'ordine si cambia in Altro.
const RIQUADRI = { totale: 'Valore totale e liquidità', andamento: 'Andamento nel tempo', vendite: 'Vendite', equilibrio: 'Equilibrio (grafico a torta)', attesa: 'Rendimento atteso', posizioni: 'Posizioni', costi: 'Costi annui' };
function ordineRiquadri() {
  const salvato = (stato.impostazioni.ordineRiquadri || []).filter(k => RIQUADRI[k]);
  return [...salvato, ...Object.keys(RIQUADRI).filter(k => !salvato.includes(k))];
}
function vRiepilogo() {
  if (!stato.posizioni.length) return `
  <div class="scheda">
    <h2>Benvenuto</h2>
    <p>Questo è il tuo portafoglio, per ora vuoto.</p>
    <p class="tenue piccolo">1. In Posizioni aggiungi i tuoi ETF: sigla, ISIN, quote e prezzo medio di carico (li trovi sulla tua banca o sul tuo intermediario).<br>2. Scrivi qui la liquidità con la matita.<br>3. Premi «Aggiorna prezzi».</p>
    <button class="primario" id="inizia">Aggiungi il primo ETF</button>
  </div>`;
  const r = riepilogo(stato);
  const avvisoTarget = Math.abs(r.sommaTarget - 100) > 0.01
    ? `<div class="scheda negativo piccolo">La somma degli obiettivi è ${num(r.sommaTarget, 1)}%, non 100%. Sistemala in Posizioni.</div>` : '';
  const senzaPrezzo = stato.posizioni.some(p => !(p.prezzo > 0) && (p.target > 0 || p.quote > 0))
    ? `<div class="scheda piccolo" style="color:var(--giallo)">Alcuni ETF non hanno il prezzo. Premi «Aggiorna prezzi» o scrivilo a mano in Posizioni.</div>` : '';
  const blocchi = {
    totale: `  <div class="scheda">
    <div class="tenue piccolo">Valore totale</div>
    <div class="grande">${euro(r.totale)}</div>
    <div class="${segno(r.guadagno)}">${r.guadagno >= 0 ? '+' : ''}${euro(r.guadagno)} (${r.guadagno >= 0 ? '+' : ''}${pct(r.guadagnoPct, 2)}) <span class="tenue piccolo" style="font-weight:400">guadagno totale</span></div>
    <div class="tenue piccolo" style="margin-top:4px">Se vendessi tutto oggi: <b style="color:var(--testo)">${euro(r.nettoOggi, 0)}</b> netti · tasse <span class="negativo">${euro(r.tasseLatenti, 0)}</span></div>
    <div class="griglia2" style="margin-top:12px">
      <div class="cifra"><div class="et">Investito (prezzo di carico)</div><div class="val">${euro(r.carico, 0)}</div></div>
      <div class="cifra" style="position:relative;padding-right:40px"><div class="et">Liquidità non investita</div><div class="val">${euro(stato.liquidita)}</div>
        <button id="liq-piu" class="matita" aria-label="Modifica liquidità"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg></button></div>
    </div>
    <div id="liq-form" class="nascosto" style="margin-top:10px">
      <label>Liquidità sul conto (€)</label>
      <input id="liq-importo" inputmode="decimal" value="${num(stato.liquidita)}">
      <button id="liq-esatto" class="primario">Salva</button>
    </div>
    <button id="agg-prezzi" class="secondario">Aggiorna prezzi</button>
    <div class="tenue piccolo" style="text-align:center;margin-top:6px">${dataPrezzi()}</div>
  </div>
`,
    andamento: schedaAndamento(),
    vendite: schedaVendite(),
    equilibrio: schedaEquilibrio(r),
    attesa: schedaAttesa(),
    posizioni: `  <div class="scheda">
    <h2>Posizioni</h2>
    ${stato.posizioni.filter(p => p.quote > 0 || p.target > 0).map((p, i) => {
      const v = valorePos(p), c = caricoPos(p), g = v - c;
      const peso = r.totale > 0 ? v / r.totale : 0, obi = (p.target || 0) / (r.sommaTarget || 100);
      const scost = peso - obi, col = COLORI_ETF[i % COLORI_ETF.length];
      return `<div class="riga tocca pos3" data-id="${p.id}">
        <div class="pos3-perc">${num(peso * 100, peso < 0.1 ? 1 : 0)}%</div>
        <div class="pos3-corpo">
          <div class="r3"><span class="nome">${esc(p.nome)} <span class="tenue">›</span></span><span><span class="pos3-val">${euro(v, 0)}</span>${c > 0 ? ` <span class="piccolo ${segno(g)}">${g >= 0 ? 'guadagno +' : 'perdita '}${pct(g / c, 1)}</span>` : ''}</span></div>
          <div class="barra3"><div style="width:${Math.min(peso * 100, 100)}%;background:${col}"></div><i style="left:${Math.min(obi * 100, 100)}%"></i></div>
          <div class="r3 tenue piccolo"><span>obiettivo ${num(obi * 100, 0)}% · ${num(p.quote, 0)} quote</span><span class="${Math.abs(scost) < 0.0005 ? '' : segno(scost * 100)}">dall'obiettivo ${scost >= 0 ? '+' : ''}${pct(scost)}</span></div>
        </div>
      </div>`;
    }).join('')}
  </div>
  <p class="tenue piccolo" style="text-align:center">Numero grande e barra: peso attuale · linea gialla: obiettivo<br>«Guadagno» è rispetto a quanto hai pagato · «dall'obiettivo» è la distanza dal peso previsto<br>Tocca un ETF per cambiare obiettivo, quote o venderlo</p>
`,
    costi: `  <div class="scheda">
    <h2>Costi annui</h2>
    <div class="riga"><span>Bollo (${num(stato.impostazioni.bollo, 2)}%)</span><b>${euro(r.bollo)}</b></div>
    <div class="riga"><span>Costi degli ETF (TER)</span><b>${euro(r.ter)}</b></div>
    <div class="riga"><span>Altri costi</span><b>${euro(r.extra)}</b></div>
    <div class="riga"><span><b>Totale</b></span><b>${euro(r.costiAnnui)} <span class="tenue piccolo" style="font-weight:400">${pct(r.costiPct, 2)} del portafoglio</span></b></div>
    <p class="tenue piccolo">Altri costi e bollo si cambiano in Altro.</p>
  </div>`
  };
  return avvisoTarget + senzaPrezzo + ordineRiquadri().map(k => blocchi[k] || '').join('');
}
function aRiepilogo() {
  const ve = $('#vendite-elenco'); if (ve) ve.onclick = () => { stato.impostazioni.venditeAperte = !stato.impostazioni.venditeAperte; salva(); disegna(); };
  document.querySelectorAll('[data-per]').forEach(b => b.onclick = () => { stato.impostazioni.graficoPeriodo = b.dataset.per; salva(); disegna(); });
  document.querySelectorAll('[data-eq]').forEach(b => b.onclick = () => { stato.impostazioni.equilibrioPerTipo = b.dataset.eq === 'tipo'; salva(); disegna(); });
  const ini = $('#inizia'); if (ini) { ini.onclick = () => { vista = 'posizioni'; disegna(); setTimeout(() => $('#nuovo-etf').scrollIntoView({ block: 'start' }), 50); }; return; }
  const sp = $('#sel-perc'); if (sp) sp.onchange = () => { stato.impostazioni.percentile = +sp.value; salva(); disegna(); };
  const vs = $('#vai-sim'); if (vs) vs.onclick = () => { vista = 'simulazione'; disegna(); };
  document.querySelectorAll('.tocca').forEach(r => r.onclick = () => { apriPosizione = r.dataset.id; vista = 'posizioni'; disegna(); });
  $('#agg-prezzi').onclick = e => aggiornaPrezzi(e.target);
  $('#liq-piu').onclick = () => { $('#liq-form').classList.toggle('nascosto'); const i = $('#liq-importo'); i.focus(); i.select(); };
  $('#liq-esatto').onclick = () => {
    const v = $('#liq-importo').value.trim();
    if (v === '') { avviso('Scrivi la liquidità giusta'); return; }
    stato.liquidita = Math.max(0, leggiNum(v));
    salva(); avviso('Liquidità: ' + euro(stato.liquidita)); disegna();
  };
}

function vVersamento() {
  const imp = stato.impostazioni;
  let tabella = '';
  if (propostaVersamento) {
    const { righe, versamento, usaLiq } = propostaVersamento;
    const spesa = righe.reduce((s, r) => s + r.quote * (stato.posizioni.find(p => p.id === r.id).prezzo || 0), 0);
    const disponibile = versamento + (usaLiq ? stato.liquidita : 0);
    const residuo = disponibile - spesa;
    // pesi dopo l'acquisto
    const totDopo = stato.posizioni.reduce((s, p) => s + valorePos(p), 0) + spesa + residuo + (usaLiq ? 0 : stato.liquidita);
    tabella = `
    <div class="scheda">
      <h2>Cosa comprare</h2>
      <table><tr><th>ETF</th><th>Prezzo</th><th>Quote</th><th>Spesa</th><th>Peso dopo</th></tr>
      ${righe.map(r => {
        const p = stato.posizioni.find(x => x.id === r.id);
        const pesoDopo = totDopo > 0 ? (valorePos(p) + r.quote * p.prezzo) / totDopo : 0;
        return `<tr><td><b>${esc(p.nome)}</b></td><td>${num(p.prezzo)}</td>
          <td><input class="quote-in" inputmode="numeric" data-id="${r.id}" value="${r.quote}"></td>
          <td>${euro(r.quote * p.prezzo)}</td><td>${pct(pesoDopo)} <span class="tenue">/ ${num(p.target, 0)}%</span></td></tr>`;
      }).join('')}
      </table>
      <div class="riga"><span>Totale da spendere</span><b>${euro(spesa)}</b></div>
      <div class="riga"><span>Resta in liquidità</span><b class="${residuo < -0.005 ? 'negativo' : ''}">${euro(residuo)}</b></div>
      ${residuo < -0.005 ? '<div class="negativo piccolo">Stai spendendo più di quanto hai messo.</div>' : ''}
      <p class="tenue piccolo">Puoi cambiare il numero di quote a mano. Quando hai comprato su Directa, conferma: aggiorno quote, prezzo di carico e registro.</p>
      <button id="conferma" class="primario" ${residuo < -0.005 ? 'disabled' : ''}>Ho comprato, conferma</button>
      <button id="annulla" class="secondario">Annulla</button>
    </div>`;
  }
  return `
  <div class="scheda">
    <h2>Nuovo versamento</h2>
    <label>Soldi in più da investire, oltre alla liquidità (€)</label>
    <input id="vers-importo" inputmode="decimal" value="${propostaVersamento ? num(propostaVersamento.versamento) : num(0)}">
    <label style="display:flex;align-items:center;gap:8px;font-size:14px;color:var(--testo)"><input id="vers-liq" type="checkbox" style="width:auto;margin:0" ${(propostaVersamento ? propostaVersamento.usaLiq : stato.liquidita > 0) ? 'checked' : ''}> Usa anche la liquidità non investita (${euro(stato.liquidita)})</label>
    <label>Commissione per ogni acquisto (€)</label>
    <input id="vers-comm" inputmode="decimal" value="${num(imp.commissione)}">
    <button id="calcola" class="primario">Calcola le quote</button>
    <div class="tenue piccolo" style="text-align:center;margin-top:6px">${dataPrezzi()} · <a href="#" id="vers-agg" style="color:var(--blu)">aggiorna</a></div>
  </div>
  ${tabella}`;
}
function aVersamento() {
  $('#vers-agg').onclick = e => { e.preventDefault(); aggiornaPrezzi(); };
  $('#calcola').onclick = () => {
    const versamento = leggiNum($('#vers-importo').value);
    const usaLiq = $('#vers-liq').checked;
    stato.impostazioni.commissione = leggiNumSemplice($('#vers-comm').value);
    if (stato.posizioni.some(p => p.target > 0 && !(p.prezzo > 0))) { avviso('Mancano dei prezzi: aggiornali prima.'); return; }
    const r = calcolaAcquisti(stato, versamento, usaLiq);
    propostaVersamento = { versamento, usaLiq, righe: r.righe };
    salva(); disegna();
  };
  document.querySelectorAll('.quote-in').forEach(inp => inp.onchange = () => {
    const r = propostaVersamento.righe.find(x => x.id === inp.dataset.id);
    r.quote = Math.max(0, Math.round(leggiNumSemplice(inp.value)));
    disegna();
  });
  const conf = $('#conferma');
  if (conf) conf.onclick = () => {
    const { righe, versamento, usaLiq } = propostaVersamento;
    const comm = stato.impostazioni.commissione || 0;
    let spesa = 0;
    const acquisti = [];
    for (const r of righe) {
      if (!r.quote) continue;
      const p = stato.posizioni.find(x => x.id === r.id);
      p.pmc = nuovoPmc(p.quote, p.pmc, r.quote, p.prezzo, comm);
      p.quote += r.quote;
      spesa += r.quote * p.prezzo + comm;
      acquisti.push({ id: p.id, nome: p.nome, quote: r.quote, prezzo: p.prezzo });
      aggiungiOrdine(p.nome, 'A', r.quote, p.prezzo);
    }
    if (versamento > 0) aggiungiBonifico(new Date().toLocaleDateString('sv-SE'), versamento);
    const disponibile = versamento + (usaLiq ? stato.liquidita : 0);
    stato.liquidita = (usaLiq ? 0 : stato.liquidita) + (disponibile - spesa);
    if (stato.liquidita < 0.005 && stato.liquidita > -0.005) stato.liquidita = 0;
    stato.storico.unshift({ data: new Date().toISOString(), versamento, spesa, commissioni: comm * acquisti.length, acquisti, valoreDopo: riepilogo(stato).totale });
    propostaVersamento = null;
    salva(); avviso('Acquisti registrati'); vista = 'riepilogo'; disegna();
  };
  const ann = $('#annulla'); if (ann) ann.onclick = () => { propostaVersamento = null; disegna(); };
}

function vPosizioni() {
  const r = riepilogo(stato);
  return `
  <div class="scheda piccolo ${Math.abs(r.sommaTarget - 100) > 0.01 ? 'negativo' : 'tenue'}">Somma degli obiettivi: <b>${num(r.sommaTarget, 1)}%</b></div>
  ${stato.posizioni.map(p => `
  <details data-id="${p.id}">
    <summary><span>${esc(p.nome)} <span class="tenue piccolo">· ${num(p.target, 1)}% · ${num(p.quote, 0)} quote</span>${prezziVecchi().includes(p) ? ` <span class="piccolo" style="color:var(--giallo);font-weight:600">· prezzo del ${dataCorta(p.prezzoData)}</span>` : ''}</span></summary>
    <div class="modifica">
      <div><label>Sigla</label><input data-c="nome" value="${esc(p.nome)}"></div>
      <div><label>Simbolo per i prezzi</label><input data-c="simbolo" value="${esc(p.simbolo)}" autocapitalize="characters"></div>
      <div class="intera"><label>Nome</label><input data-c="descr" value="${esc(p.descr)}"></div>
      <div class="intera"><label>Codice ISIN</label><input data-c="isin" value="${esc(p.isin)}" autocapitalize="characters"></div>
      <div><label>Obiettivo %</label><input data-c="target" data-n="1" inputmode="decimal" value="${num(p.target, 1)}"></div>
      <div><label>Quote possedute</label><input data-c="quote" data-n="1" inputmode="decimal" value="${num(p.quote, 0)}"></div>
      <div><label>Prezzo medio di carico €</label><input data-c="pmc" data-n="1" inputmode="decimal" value="${num(p.pmc, 4)}"></div>
      <div><label>Prezzo attuale €</label><input data-c="prezzo" data-n="1" inputmode="decimal" value="${num(p.prezzo, 4)}"></div>
      <div><label>TER annuo %</label><input data-c="ter" data-n="1" inputmode="decimal" value="${num(p.ter, 2)}"></div>
      <div><label>Rendimento annuo composto %</label><input data-c="mu" data-n="1" inputmode="decimal" value="${num(p.mu, 1)}"></div>
      <div><label>Volatilità annua %</label><input data-c="sigma" data-n="1" inputmode="decimal" value="${num(p.sigma, 1)}"></div>
      <div><label>Tipo</label><select data-c="classe">${Object.entries(CLASSI).map(([k, c]) => `<option value="${k}" ${p.classe === k ? 'selected' : ''}>${c.nome}</option>`).join('')}</select></div>
      <div><label>Tasse sul guadagno %</label><input data-c="aliquota" data-n="1" inputmode="decimal" value="${num(p.aliquota ?? 26, 1)}"></div>
    </div>
    <button class="secondario apri-vendi">Vendi</button>
    <div class="vendi nascosto">
      <div class="modifica">
        <div><label>Quote da vendere</label><input class="v-quote" inputmode="numeric" value="${num(p.quote, 0)}"></div>
        <div><label>Prezzo di vendita €</label><input class="v-prezzo" inputmode="decimal" value="${num(p.prezzo, 4)}"></div>
        <div><label>Commissione €</label><input class="v-comm" inputmode="decimal" value="${num(stato.impostazioni.commissione)}"></div>
        <div><label>Tasse stimate €</label><input class="v-tasse" inputmode="decimal"></div>
        <div class="intera"><label>Incassati sul conto €</label><input class="v-netto" inputmode="decimal"></div>
      </div>
      <p class="piccolo v-info"></p>
      <button class="primario v-ok">Ho venduto, conferma</button>
    </div>
    <button class="pericolo elimina">Elimina questo ETF</button>
  </details>`).join('')}
  <div class="scheda">
    <label>Liquidità non investita (€)</label>
    <input id="liq" inputmode="decimal" value="${num(stato.liquidita)}">
  </div>
  <div class="scheda" id="nuovo-etf">
    <h2>Aggiungi un ETF</h2>
    <div class="modifica">
      <div><label>Sigla di Borsa</label><input id="n-sigla" placeholder="SWDA" autocapitalize="characters"></div>
      <div><label>Codice ISIN</label><input id="n-isin" placeholder="IE00B4L5Y983" autocapitalize="characters"></div>
      <div class="intera"><label>Nome</label><input id="n-nome" placeholder="iShares Core MSCI World"></div>
      <div><label>Tipo</label><select id="n-tipo">${Object.entries(CLASSI).map(([k, c]) => `<option value="${k}">${c.nome}</option>`).join('')}</select></div>
      <div><label>Obiettivo %</label><input id="n-target" inputmode="decimal" placeholder="0"></div>
      <div><label>Quote possedute</label><input id="n-quote" inputmode="decimal" placeholder="0"></div>
      <div><label>Prezzo medio di carico €</label><input id="n-pmc" inputmode="decimal" placeholder="0"></div>
      <div><label>TER annuo %</label><input id="n-ter" inputmode="decimal" placeholder="0,20"></div>
    </div>
    <p class="errore" id="n-errore"></p>
    <button id="aggiungi" class="primario">Aggiungi</button>
    <p class="tenue piccolo">Sigla e ISIN li trovi su Directa o su Borsa Italiana. Il prezzo arriva da solo entro una ventina di minuti; intanto puoi scriverlo a mano.</p>
  </div>`;
}
function aPosizioni() {
  if (apriPosizione) {
    const d = document.querySelector(`details[data-id="${apriPosizione}"]`);
    apriPosizione = null;
    if (d) { d.open = true; setTimeout(() => d.scrollIntoView({ block: 'start', behavior: 'smooth' }), 50); }
  } else window.scrollTo(0, 0);
  document.querySelectorAll('details').forEach(d => {
    const p = stato.posizioni.find(x => x.id === d.dataset.id);
    d.querySelectorAll('[data-c]').forEach(inp => inp.onchange = () => {
      const c = inp.dataset.c;
      if (c === 'classe') { p.classe = inp.value; p.aliquota = CLASSI[p.classe].aliquota; d.querySelector('[data-c=aliquota]').value = num(p.aliquota, 1); }
      else if (inp.dataset.n) p[c] = c === 'quote' ? leggiNum(inp.value) : leggiNumSemplice(inp.value.replace(/\.(?=\d{3}(\D|$))/g, ''));
      if (c === 'prezzo') { p.prezzoData = new Date().toISOString(); p.prezzoFonte = 'mano'; } // scritto a mano adesso: è un prezzo nuovo
      else p[c] = c === 'isin' || c === 'simbolo' ? inp.value.trim().toUpperCase() : inp.value.trim();
      salva();
      d.querySelector('summary span').innerHTML = `${esc(p.nome)} <span class="tenue piccolo">· ${num(p.target, 1)}% · ${num(p.quote, 0)} quote</span>`;
      const somma = stato.posizioni.reduce((s, x) => s + (x.target || 0), 0);
      const sc = document.querySelector('.scheda.piccolo');
      sc.innerHTML = `Somma degli obiettivi: <b>${num(somma, 1)}%</b>`;
      sc.className = 'scheda piccolo ' + (Math.abs(somma - 100) > 0.01 ? 'negativo' : 'tenue');
    });
    const vd = d.querySelector('.vendi');
    const ricalcola = (daNetto = false) => {
      const q = Math.min(p.quote, Math.max(0, leggiNum(vd.querySelector('.v-quote').value)));
      const pr = leggiNumSemplice(vd.querySelector('.v-prezzo').value);
      const comm = leggiNumSemplice(vd.querySelector('.v-comm').value);
      const guadagno = q * (pr - p.pmc) - comm;
      if (!daNetto) {
        const tasse = guadagno > 0 ? guadagno * 0.26 : 0;
        vd.querySelector('.v-tasse').value = num(tasse);
        vd.querySelector('.v-netto').value = num(q * pr - comm - tasse);
      }
      const info = vd.querySelector('.v-info');
      info.className = 'piccolo v-info ' + segno(guadagno);
      info.textContent = (guadagno >= 0 ? 'Guadagno realizzato ' : 'Perdita realizzata ') + euro(guadagno) + ' prima delle tasse';
      return { q, pr, comm, guadagno };
    };
    d.querySelector('.apri-vendi').onclick = () => { vd.classList.toggle('nascosto'); ricalcola(); };
    vd.querySelectorAll('.v-quote,.v-prezzo,.v-comm').forEach(i => i.oninput = () => ricalcola());
    vd.querySelector('.v-tasse').oninput = () => {
      const { q, pr, comm } = ricalcola(true);
      vd.querySelector('.v-netto').value = num(q * pr - comm - leggiNumSemplice(vd.querySelector('.v-tasse').value));
    };
    vd.querySelector('.v-ok').onclick = () => {
      const { q, pr, comm, guadagno } = ricalcola(true);
      if (!(q > 0)) { avviso('Scrivi quante quote hai venduto'); return; }
      const netto = leggiNum(vd.querySelector('.v-netto').value);
      const tasse = leggiNumSemplice(vd.querySelector('.v-tasse').value);
      p.quote -= q;
      if (p.quote <= 0) { p.quote = 0; p.pmc = 0; }
      stato.liquidita += netto;
      aggiungiOrdine(p.nome, 'V', q, pr);
      stato.storico.unshift({ tipo: 'vendita', data: new Date().toISOString(), nome: p.nome, quote: q, prezzo: pr, commissione: comm, tasse, netto, guadagno, valoreDopo: riepilogo(stato).totale });
      salva(); avviso('Vendita registrata: ' + euro(netto) + ' in liquidità', 3500); disegna();
    };
    d.querySelector('.elimina').onclick = () => {
      if (!confirm('Eliminare ' + p.nome + '?')) return;
      stato.posizioni = stato.posizioni.filter(x => x !== p); salva(); disegna();
    };
  });
  $('#liq').onchange = e => { stato.liquidita = leggiNum(e.target.value); salva(); };
  $('#aggiungi').onclick = () => {
    const sigla = $('#n-sigla').value.trim().toUpperCase().replace(/\.MI$/, '');
    const isin = $('#n-isin').value.trim().toUpperCase();
    const err = t => { $('#n-errore').textContent = t; };
    if (!sigla) return err('Scrivi la sigla di Borsa');
    if (!/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(isin)) return err('Il codice ISIN ha 12 caratteri, per esempio IE00B4L5Y983');
    if (stato.posizioni.some(p => p.nome.toUpperCase() === sigla)) return err('Questo ETF c\'è già');
    const classe = $('#n-tipo').value, [mu, sigma] = STIME[classe];
    const id = 'p' + Date.now();
    stato.posizioni.push({ id, nome: sigla, descr: $('#n-nome').value.trim(), isin, simbolo: sigla + '.MI', target: leggiNumSemplice($('#n-target').value), quote: leggiNum($('#n-quote').value), pmc: leggiNumSemplice($('#n-pmc').value), prezzo: 0, ter: leggiNumSemplice($('#n-ter').value), mu, sigma, classe, aliquota: CLASSI[classe].aliquota });
    salva(); apriPosizione = id; disegna();
    avviso(sigla + ' aggiunto');
  };

}

function vSimulazione() {
  const imp = stato.impostazioni;
  const s = ultimaSimulazione;
  let risultato = '';
  if (s) {
    const min = Math.min(...s.finali), lim = s.netto[95];
    const classi = 30, passo = (lim - min) / classi || 1, conte = Array(classi).fill(0);
    for (const v of s.finali) if (v <= lim) conte[Math.max(0, Math.min(classi - 1, Math.floor((v - min) / passo)))]++;
    const top = Math.max(...conte);
    const riga = (nome, ogg, fmt, cls = () => '') => `<tr><td>${nome}</td>${[10, 25, 50, 75, 90].map(q => `<td class="${cls(ogg[q])}">${fmt(ogg[q])}</td>`).join('')}</tr>`;
    risultato = `
    <div class="scheda">
      <h2>Fra ${s.anni} anni</h2>
      <div class="tenue piccolo">Valore mediano netto tasse</div>
      <div class="grande">${euro(s.netto[50], 0)}</div>
      <div class="tenue piccolo">In euro di oggi ${euro(s.reale[50], 0)} · versati ${euro(s.versatoTotale, 0)}</div>
      <div class="istogramma">${conte.map(c => `<div style="height:${(c / top) * 100}%"></div>`).join('')}</div>
      <div class="banda"><span>${euro(min, 0)}</span><span>${euro(lim, 0)}+</span></div>
    </div>
    <div class="scheda" style="overflow-x:auto">
      <h2>Scenari</h2>
      <table><tr><th></th><th>10°</th><th>25°</th><th>50°</th><th>75°</th><th>90°</th></tr>
      ${riga('Rendimento annuo', s.rendimento, x => pct(x, 1), x => segno(x * 100))}
      ${riga('Tolta l\'inflazione', s.rendimentoReale, x => pct(x, 1), x => segno(x * 100))}
      ${riga('Valore lordo', s.lordo, x => num(x / 1000, 0) + 'k')}
      ${riga('Netto tasse', s.netto, x => num(x / 1000, 0) + 'k')}
      ${riga('Euro di oggi', s.reale, x => num(x / 1000, 0) + 'k')}
      ${riga('Ribasso massimo', s.ribasso, x => '−' + pct(x, 0), () => 'negativo')}
      </table>
      <p class="tenue piccolo">10° = va peggio in 1 caso su 10 · 50° = mediano · 90° = va meglio solo in 1 caso su 10.</p>
    </div>
    <div class="scheda">
      <h2>Per ogni ETF (mediana)</h2>
      <table><tr><th>ETF</th><th>Rendimento annuo</th><th>Ribasso massimo</th></tr>
      ${s.asset.map(a => `<tr><td><b>${esc(a.nome)}</b></td><td class="${segno(a.rendimento * 100)}">${pct(a.rendimento)}</td><td class="negativo">−${pct(a.ribasso)}</td></tr>`).join('')}
      </table>
      <p class="tenue piccolo">Rendimenti al netto di TER e bollo, prima delle tasse.</p>
    </div>`;
  }
  return `
  <div class="scheda">
    <h2>Impostazioni simulazione</h2>
    <div class="modifica">
      <div><label>Anni</label><input id="s-anni" inputmode="numeric" value="${imp.anni}"></div>
      <div><label>Versamento mensile €</label><input id="s-vers" inputmode="decimal" value="${num(imp.versamentoMensile, 0)}"></div>
      <div><label>Inflazione annua %</label><input id="s-infl" inputmode="decimal" value="${num(imp.inflazione, 1)}"></div>
      <div><label>Numero simulazioni</label><input id="s-num" inputmode="numeric" value="${imp.simulazioni}"></div>
      <div class="intera"><label>Ribilanciamento</label><select id="s-rib">
        <option value="versamenti" ${imp.ribilanciamento !== 'anno' ? 'selected' : ''}>Solo con i versamenti (non vendo mai)</option>
        <option value="anno" ${imp.ribilanciamento === 'anno' ? 'selected' : ''}>Una volta l'anno vendendo (pago le tasse)</option></select></div>
    </div>
    <label style="display:flex;align-items:center;gap:8px;font-size:14px;color:var(--testo)"><input id="s-cresce" type="checkbox" style="width:auto;margin:0" ${imp.versamentoCresce ? 'checked' : ''}> Il versamento cresce ogni anno con l'inflazione</label>
    <p class="tenue piccolo">Stime per ogni ETF (rendimento composto, volatilità, tipo, tasse) in Posizioni. Il modello tiene conto di TER, bollo, costi extra, crolli che arrivano insieme, tasse e inflazione.</p>
    <button id="simula" class="primario">Avvia la simulazione</button>
  </div>
  ${risultato}`;
}
function aSimulazione() {
  $('#simula').onclick = e => {
    const imp = stato.impostazioni;
    imp.anni = Math.max(1, Math.min(60, Math.round(leggiNumSemplice($('#s-anni').value))));
    imp.versamentoMensile = leggiNum($('#s-vers').value);
    imp.inflazione = Math.max(0, Math.min(15, leggiNumSemplice($('#s-infl').value)));
    imp.simulazioni = Math.max(200, Math.min(20000, Math.round(leggiNum($('#s-num').value))));
    imp.ribilanciamento = $('#s-rib').value;
    imp.versamentoCresce = $('#s-cresce').checked;
    e.target.disabled = true; e.target.textContent = 'Calcolo…';
    setTimeout(() => {
      ultimaSimulazione = simula(stato, { ...imp, seme: Date.now() & 0xffff });
      const { finali, ...riassunto } = ultimaSimulazione;
      stato.ultimaSim = { ...riassunto, data: new Date().toISOString() };
      salva(); disegna();
    }, 30);
  };
}

function vAltro() {
  const imp = stato.impostazioni;
  return `
  <div class="scheda">
    <h2>Registro movimenti</h2>
    ${stato.storico.length ? stato.storico.map((v, i) => `
      <div class="riga" style="display:block">
        <div style="display:flex;justify-content:space-between">
          <div><div class="nome">${new Date(v.data).toLocaleDateString('it-IT')} · ${v.tipo === 'vendita' ? 'Vendita' : v.tipo === 'deposito' ? 'Soldi sul conto' : v.tipo === 'prelievo' ? 'Soldi tolti' : 'Acquisti'}</div>
          <div class="sotto">${v.tipo === 'vendita' ? `${num(v.quote, 0)} ${esc(v.nome)} a ${num(v.prezzo)} · <span class="${segno(v.guadagno)}">${v.guadagno >= 0 ? '+' : ''}${euro(v.guadagno)}</span>${v.tasse ? ' · tasse ' + euro(v.tasse) : ''}`
            : v.tipo === 'deposito' ? 'Aggiunti alla liquidità' : v.tipo === 'prelievo' ? 'Tolti dalla liquidità'
            : (v.acquisti.map(a => `${a.quote} ${esc(a.nome)} a ${num(a.prezzo)}`).join(' · ') || 'nessun acquisto')}</div></div>
          <div class="destra"><div class="nome ${v.tipo === 'vendita' || v.tipo === 'deposito' ? 'positivo' : v.tipo === 'prelievo' ? 'negativo' : ''}">${v.tipo === 'vendita' ? '+' + euro(v.netto) : v.tipo === 'deposito' ? '+' + euro(v.importo) : v.tipo === 'prelievo' ? '−' + euro(v.importo) : euro(v.spesa ?? v.versamento)}</div><div class="sotto">valore dopo ${euro(v.valoreDopo, 0)}</div></div>
        </div>
        <a href="#" data-i="${i}" class="elimina-vers piccolo" style="color:var(--tenue)">elimina dal registro</a>
      </div>`).join('') : '<p class="tenue piccolo">Nessun movimento registrato.</p>'}
    <p class="tenue piccolo">Eliminare una riga dal registro non cambia quote e prezzi di carico.</p>
  </div>
  <div class="scheda">
    <h2>Costi</h2>
    <label>Imposta di bollo annua %</label>
    <input id="i-bollo" inputmode="decimal" value="${num(imp.bollo, 2)}">
    <h2 style="margin-top:16px">Altri costi</h2>
    ${imp.costiExtra.map((c, i) => `<div class="modifica costo" data-i="${i}" style="grid-template-columns:2fr 1fr 1fr auto;align-items:end">
      <div><label>Voce</label><input data-k="nome" value="${esc(c.nome)}"></div>
      <div><label>Euro</label><input data-k="importo" inputmode="decimal" value="${num(c.importo)}"></div>
      <div><label>Ogni</label><select data-k="frequenza"><option value="mese" ${c.frequenza === 'mese' ? 'selected' : ''}>mese</option><option value="anno" ${c.frequenza !== 'mese' ? 'selected' : ''}>anno</option></select></div>
      <button class="togli-costo" aria-label="Togli" style="background:none;border:0;color:var(--rosso);font-size:22px;padding:10px 4px">×</button>
    </div>`).join('') || '<p class="tenue piccolo">Nessun altro costo. Per esempio il bonifico mensile verso Directa.</p>'}
    <button id="agg-costo" class="secondario">Aggiungi un costo</button>
    <p class="tenue piccolo">Totale altri costi: ${euro(imp.costiExtra.reduce((s, c) => s + (c.importo || 0) * (c.frequenza === 'mese' ? 12 : 1), 0))} l'anno. Entrano nei costi annui e nella simulazione.</p>
  </div>
  <div class="scheda">
    <h2>Ordine dei riquadri nel riepilogo</h2>
    ${ordineRiquadri().map((k, i, l) => `<div class="riga riq"><span>${RIQUADRI[k]}</span><span class="frecce"><button class="riq-su" data-i="${i}" aria-label="Sposta su" ${i === 0 ? 'disabled' : ''}>↑</button><button class="riq-giu" data-i="${i}" aria-label="Sposta giù" ${i === l.length - 1 ? 'disabled' : ''}>↓</button></span></div>`).join('')}
    <a href="#" id="riq-reset" class="piccolo" style="color:var(--tenue)">rimetti l'ordine di partenza</a>
  </div>
  <div class="scheda">
    <h2>Storico degli ordini</h2>
    ${schedaOrdini()}
    <button id="importa-ordini" class="secondario">Carica gli ordini da file</button>
    <input id="file-ordini" type="file" accept=".csv,.txt,text/csv,text/plain" class="nascosto">
    <p class="tenue piccolo">Serve per il grafico dell'andamento. Il file ha una riga per ordine: data, sigla, A o V (acquisto o vendita), quote, prezzo.</p>
  </div>
  <div class="scheda">
    <h2>Bonifici</h2>
    ${(stato.bonifici || []).length ? (() => { const b = stato.bonifici, v = b.reduce((t, x) => t + Math.max(x.e, 0), 0), t = -b.reduce((s, x) => s + Math.min(x.e, 0), 0);
      return `<p class="piccolo">${b.length} bonifici, dal ${new Date(b[0].d).toLocaleDateString('it-IT')} al ${new Date(b[b.length - 1].d).toLocaleDateString('it-IT')}.</p>
      <div class="riga"><span>Versati su Directa</span><b>${euro(v, 0)}</b></div><div class="riga"><span>Tolti verso la banca</span><b>${euro(t, 0)}</b></div><div class="riga"><span>Soldi tuoi dentro</span><b>${euro(v - t, 0)}</b></div>
      <a href="#" id="togli-bonifici" class="piccolo" style="color:var(--tenue)">togli i bonifici</a>`; })() : '<p class="tenue piccolo">Nessun bonifico caricato.</p>'}
    <h2 style="margin-top:14px">Aggiungi bonifico</h2>
    <div class="modifica" style="grid-template-columns:1fr 1fr">
      <div><label>Data</label><input id="b-data" type="date" value="${new Date().toLocaleDateString('sv-SE')}"></div>
      <div><label>Euro</label><input id="b-importo" inputmode="decimal" placeholder="600"></div>
    </div>
    <div class="scelta2"><button id="b-versati" class="attivo">Versati su Directa</button><button id="b-tolti">Tolti verso la banca</button></div>
    <button id="b-salva" class="primario">Salva bonifico</button>
    ${(stato.bonifici || []).length ? `<div class="tenue piccolo" style="margin-top:10px">Ultimi bonifici</div>` + stato.bonifici.slice(-5).reverse().map(b => `<div class="riga"><span>${new Date(b.d).toLocaleDateString('it-IT')}</span><span><b class="${b.e > 0 ? 'positivo' : 'negativo'}">${b.e > 0 ? '+' : '−'}${euro(Math.abs(b.e), 0)}</b> <a href="#" class="b-togli piccolo" data-d="${b.d}" data-e="${b.e}" style="color:var(--tenue)">togli</a></span></div>`).join('') : ''}
    <button id="importa-bonifici" class="secondario">Carica i bonifici da file</button>
    <input id="file-bonifici" type="file" accept=".csv,.txt,text/csv,text/plain" class="nascosto">
    <p class="tenue piccolo">Servono per il guadagno vero. Il versamento fatto dalla pagina Versamento viene già segnato da solo: qui aggiungi solo gli altri bonifici. La liquidità si aggiorna da sola.</p>
  </div>
  <div class="scheda">
    <h2>Copia di sicurezza</h2>
    <button id="esporta" class="secondario">Scarica i dati</button>
    <button id="importa" class="secondario">Carica dati da file</button>
    <input id="file-imp" type="file" accept=".json,application/json" class="nascosto">
  </div>
  <div class="scheda">
    <h2>Profilo</h2>
    <p class="tenue piccolo">${usaFirebase ? (utente ? 'Collegato come ' + esc(utente.email) : '') : 'Modalità locale: i dati restano su questo dispositivo. Collega Firebase per averli ovunque.'}</p>
    ${usaFirebase && utente ? '<button id="esci" class="secondario">Esci</button>' : ''}
    <button id="azzera" class="pericolo">Cancella tutti i dati</button>
  </div>`;
}
function schedaOrdini() {
  const o = stato.ordini || [];
  if (!o.length) return '<p class="tenue piccolo">Nessun ordine caricato.</p>';
  const righe = controlloQuote(o, stato.posizioni);
  const brutte = righe.filter(x => !x.ok);
  return `<p class="piccolo">${o.length} ordini, dal ${new Date(o[0].d).toLocaleDateString('it-IT')} al ${new Date(o[o.length - 1].d).toLocaleDateString('it-IT')}.</p>
    <div class="tenue piccolo" style="margin-bottom:6px">Controllo: quote che risultano dagli ordini e quote nel portafoglio</div>
    ${righe.map(x => `<div class="riga"><span>${esc(x.nome)}</span><span class="${x.ok ? 'positivo' : 'negativo'}">${num(x.ordini, 0)} dagli ordini · ${num(x.portafoglio, 0)} nel portafoglio ${x.ok ? '✓' : '✗'}</span></div>`).join('')}
    ${brutte.length ? '<p class="negativo piccolo">Dove non coincidono, di solito mancano ordini più vecchi di quelli caricati. Il grafico usa comunque i valori veri di oggi.</p>' : ''}
    <a href="#" id="togli-ordini" class="piccolo" style="color:var(--tenue)">togli lo storico degli ordini</a>`;
}
function aAltro() {
  const sposta = (i, d) => { const o = ordineRiquadri(); [o[i], o[i + d]] = [o[i + d], o[i]]; stato.impostazioni.ordineRiquadri = o; salva(); disegna(); };
  document.querySelectorAll('.riq-su').forEach(b => b.onclick = () => sposta(+b.dataset.i, -1));
  document.querySelectorAll('.riq-giu').forEach(b => b.onclick = () => sposta(+b.dataset.i, 1));
  $('#riq-reset').onclick = e => { e.preventDefault(); delete stato.impostazioni.ordineRiquadri; salva(); disegna(); };
  let tolti = false;
  $('#b-versati').onclick = () => { tolti = false; $('#b-versati').classList.add('attivo'); $('#b-tolti').classList.remove('attivo'); };
  $('#b-tolti').onclick = () => { tolti = true; $('#b-tolti').classList.add('attivo'); $('#b-versati').classList.remove('attivo'); };
  $('#b-salva').onclick = () => {
    const d = $('#b-data').value, imp = leggiNum($('#b-importo').value);
    if (!d || !(imp > 0)) { avviso('Scrivi data e importo'); return; }
    const e = tolti ? -imp : imp;
    aggiungiBonifico(d, e);
    stato.liquidita = Math.max(0, (stato.liquidita || 0) + e);
    salva(); avviso((tolti ? 'Tolti ' : 'Versati ') + euro(imp) + ' · liquidità ' + euro(stato.liquidita), 3500); disegna();
  };
  document.querySelectorAll('.b-togli').forEach(x => x.onclick = ev => {
    ev.preventDefault();
    if (!confirm('Togliere questo bonifico? La liquidità torna come prima.')) return;
    const i = stato.bonifici.findIndex(b => b.d === x.dataset.d && b.e === +x.dataset.e);
    if (i >= 0) { stato.liquidita = Math.max(0, (stato.liquidita || 0) - stato.bonifici[i].e); stato.bonifici.splice(i, 1); }
    salva(); disegna();
  });
  $('#importa-bonifici').onclick = () => $('#file-bonifici').click();
  $('#file-bonifici').onchange = async e => {
    try {
      const b = leggiBonifici(await e.target.files[0].text());
      if (!b.length) { avviso('Nel file non trovo bonifici'); return; }
      stato.bonifici = b; salva(); disegna(); avviso(`Caricati ${b.length} bonifici`);
    } catch { avviso('File non valido'); }
  };
  const tb = $('#togli-bonifici'); if (tb) tb.onclick = e => { e.preventDefault(); if (!confirm('Togliere i bonifici?')) return; stato.bonifici = []; salva(); disegna(); };
  $('#importa-ordini').onclick = () => $('#file-ordini').click();
  $('#file-ordini').onchange = async e => {
    try {
      const { ordini, scartate } = leggiOrdini(await e.target.files[0].text());
      if (!ordini.length) { avviso('Nel file non trovo ordini'); return; }
      stato.ordini = ordini; salva(); disegna();
      avviso(`Caricati ${ordini.length} ordini` + (scartate.length ? `, ${scartate.length} righe non lette` : ''), 4000);
    } catch { avviso('File non valido'); }
  };
  const to = $('#togli-ordini'); if (to) to.onclick = e => { e.preventDefault(); if (!confirm('Togliere lo storico degli ordini?')) return; stato.ordini = []; salva(); disegna(); };
  document.querySelectorAll('.elimina-vers').forEach(a => a.onclick = e => {
    e.preventDefault();
    if (!confirm('Eliminare questa riga dal registro?')) return;
    stato.storico.splice(+a.dataset.i, 1); salva(); disegna();
  });
  $('#i-bollo').onchange = e => { stato.impostazioni.bollo = leggiNumSemplice(e.target.value); salva(); };
  document.querySelectorAll('.costo').forEach(r => {
    const c = stato.impostazioni.costiExtra[+r.dataset.i];
    r.querySelectorAll('[data-k]').forEach(inp => inp.onchange = () => {
      const k = inp.dataset.k;
      c[k] = k === 'importo' ? leggiNumSemplice(inp.value) : inp.value.trim();
      salva(); disegna();
    });
    r.querySelector('.togli-costo').onclick = () => { stato.impostazioni.costiExtra.splice(+r.dataset.i, 1); salva(); disegna(); };
  });
  $('#agg-costo').onclick = () => { stato.impostazioni.costiExtra.push({ nome: 'Bonifico', importo: 0, frequenza: 'mese' }); salva(); disegna(); };
  $('#esporta').onclick = () => {
    const b = new Blob([JSON.stringify(stato, null, 2)], { type: 'application/json' });
    const a = document.createElement('a'); a.href = URL.createObjectURL(b);
    a.download = 'portafoglio-' + new Date().toISOString().slice(0, 10) + '.json'; a.click();
  };
  $('#importa').onclick = () => $('#file-imp').click();
  $('#file-imp').onchange = async e => {
    try { stato = unisci(JSON.parse(await e.target.files[0].text())); salva(); avviso('Dati caricati'); disegna(); }
    catch { avviso('File non valido'); }
  };
  const esci = $('#esci'); if (esci) esci.onclick = () => authMod.signOut(auth);
  $('#azzera').onclick = () => {
    if (!confirm('Cancellare tutto il portafoglio? Non si può annullare.')) return;
    stato = statoVuoto(); salva(); disegna();
  };
}

// ---------- Avvio ----------
document.querySelectorAll('nav button').forEach(b => b.onclick = () => { vista = b.dataset.vista; window.scrollTo(0, 0); disegna(); });

// Aggiornamento prezzi da solo: all'apertura e quando si torna sull'app, se l'ultimo è di più di 10 minuti fa.
let aggiornoDaSolo = false;
async function aggiornaDaSolo() {
  if (aggiornoDaSolo || !stato.posizioni.some(p => p.isin && p.quote > 0)) return;
  const ultimo = stato.prezziAggiornati ? new Date(stato.prezziAggiornati).getTime() : 0;
  if (Date.now() - ultimo < 10 * 60 * 1000) return;
  aggiornoDaSolo = true;
  try { await aggiornaPrezzi($('#agg-prezzi')); } finally { aggiornoDaSolo = false; }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && !$('#app').classList.contains('nascosto')) aggiornaDaSolo(); });
function mostraApp() { setTimeout(aggiornaDaSolo, 300); if (stato.impostazioni.traguardo == null && stato.posizioni.length) festeggiaTraguardo(); $('#accesso').classList.add('nascosto'); $('#app').classList.remove('nascosto'); disegna(); }

async function avvia() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  if (!usaFirebase) { await carica(); segnaSalvato('Modalità locale'); mostraApp(); return; }
  const v = '10.14.1';
  let app;
  try {
    app = await import(`https://www.gstatic.com/firebasejs/${v}/firebase-app.js`);
    authMod = await import(`https://www.gstatic.com/firebasejs/${v}/firebase-auth.js`);
    fs = await import(`https://www.gstatic.com/firebasejs/${v}/firebase-firestore.js`);
  } catch (e) {
    $('#accesso').classList.remove('nascosto');
    $('#acc-errore').textContent = 'Non riesco a collegarmi al server. Controlla la connessione e riapri l\'app.';
    return;
  }
  const fa = app.initializeApp(firebaseConfig);
  auth = authMod.getAuth(fa); db = fs.getFirestore(fa);
  const errore = t => { $('#acc-errore').textContent = t; };
  const traduci = c => ({ 'auth/invalid-credential': 'Indirizzo o parola d\'ordine sbagliati', 'auth/weak-password': 'Parola d\'ordine troppo corta (almeno 6 caratteri)', 'auth/email-already-in-use': 'Esiste già un profilo con questo indirizzo', 'auth/invalid-email': 'Indirizzo non valido', 'auth/user-not-found': 'Nessun profilo con questo indirizzo', 'auth/missing-password': 'Scrivi la parola d\'ordine', 'auth/too-many-requests': 'Troppi tentativi, riprova tra poco' }[c] || 'Errore: ' + c);
  // Due modi della stessa schermata: «accedi» e «crea un profilo nuovo»
  let creo = false;
  const modo = c => {
    creo = c; errore('');
    $('#acc-sotto').textContent = c ? 'Scegli la mail e la parola d\'ordine del nuovo profilo' : 'Accedi per vedere i tuoi dati';
    $('#acc-pw2-box').classList.toggle('nascosto', !c);
    $('#acc-pw').setAttribute('autocomplete', c ? 'new-password' : 'current-password');
    $('#acc-entra').textContent = c ? 'Crea il profilo' : 'Accedi';
    $('#acc-crea').textContent = c ? 'Ho già un profilo: accedi' : 'Crea un nuovo profilo';
    $('#acc-reset').classList.toggle('nascosto', c);
    $('#acc-mail').focus();
  };
  $('#acc-crea').onclick = () => modo(!creo);
  $('#acc-form').onsubmit = e => {
    e.preventDefault(); $('#acc-errore').style.color = '';
    const mail = $('#acc-mail').value.trim(), pw = $('#acc-pw').value;
    if (!mail) return errore('Scrivi il tuo indirizzo di posta');
    if (!pw) return errore('Scrivi la parola d\'ordine');
    if (creo) {
      if (pw.length < 6) return errore('La parola d\'ordine deve avere almeno 6 caratteri');
      if (pw !== $('#acc-pw2').value) return errore('Le due parole d\'ordine non sono uguali');
      // profilo creato: arriva una mail di conferma (in italiano) all'indirizzo scelto
      auth.languageCode = 'it';
      authMod.createUserWithEmailAndPassword(auth, mail, pw)
        .then(c => authMod.sendEmailVerification(c.user).then(() => avviso('Profilo creato. Ti ho mandato una mail di conferma.', 4500)).catch(() => {}))
        .catch(e => errore(traduci(e.code)));
    } else authMod.signInWithEmailAndPassword(auth, mail, pw).catch(e => errore(traduci(e.code)));
  };
  $('#acc-reset').onclick = () => {
    const mail = $('#acc-mail').value.trim();
    if (!mail) { errore('Scrivi prima il tuo indirizzo di posta'); return; }
    authMod.sendPasswordResetEmail(auth, mail).then(() => { $('#acc-errore').style.color = 'var(--verde)'; errore('Ti ho mandato una mail per sceglierne una nuova'); }).catch(e => errore(traduci(e.code)));
  };
  authMod.onAuthStateChanged(auth, async u => {
    utente = u;
    if (!u) { $('#app').classList.add('nascosto'); $('#accesso').classList.remove('nascosto'); return; }
    try { await carica(); } catch (e) { avviso('Non riesco a leggere i dati: ' + e.message, 5000); }
    segnaSalvato('Salvato');
    mostraApp();
  });
}
avvia();
// Blocca il pizzico per ingrandire anche su Safari (che ignora le impostazioni della pagina).
document.addEventListener('gesturestart', e => e.preventDefault());
let ultimoTocco = 0;
document.addEventListener('touchend', e => { const ora = Date.now(); if (ora - ultimoTocco < 300) e.preventDefault(); ultimoTocco = ora; }, { passive: false });

// Occhio per vedere la parola d'ordine mentre la scrivi
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-occhio]'); if (!b) return;
  e.preventDefault(); const p = b.parentNode.querySelector('input'); const vedo = p.type === 'password';
  p.type = vedo ? 'text' : 'password';
  b.innerHTML = vedo ? '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A9.9 9.9 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.7 8.4 2 12 2 12s3.6 7 10 7c1.8 0 3.4-.5 4.7-1.3"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>' : '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  b.setAttribute('aria-label', vedo ? "Nascondi la parola d'ordine" : "Mostra la parola d'ordine");
});
