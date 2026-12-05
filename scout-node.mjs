// Scout v3.1 + Buyers v2 (Nov 30 2026: R1/R2 zoning only; est rounding fix) — Marion County, FL. Runs in the built-in browser on https://gis.marionfl.org
// (public ArcGIS REST, Marion County Property Appraiser parcel centroids). Read-only, paced 0.5 s/page.
// Steps: 1) pull vacant residential parcels  2) comps by neighborhood/market area from qualified vacant sales
//        3) buyer list (5+ separate vacant-lot buys in 12 mo)  4) HOT MARKETS ONLY: neighborhood needs 5+ qualified
//        vacant-lot sales in the last 3 months (on or off market = every recorded deed) and median >= $15k  5) score  6) pick.
//        New leads have NO temperature ("tracked"). Hot/warm/cold is set only by Inbox from the owner's reply.
// v3 (Boss, Nov 17): every lot must clear a $5k fee easily and sit in a market that is NOT flooded with lots:
//        neighborhood 90-day median >= $35k, lot estimate >= $35k, price not down > 10% vs the prior 9 months,
//        and investor-held resale lots <= 15 months of demand. No pre-foreclosure / lien list is pulled.
// Output objects: window.__pick (leads), window.__buyers (buyers), window.__comp (comps), window.__held (license-state owners).

const B = 'https://gis.marionfl.org/public/rest/services/General/ParcelCentroids/FeatureServer/0/query';
const q = async p => (await fetch(B + '?' + new URLSearchParams({ f: 'json', ...p }))).json();
const NOW = (() => { const d = new Date(); return d.getFullYear() * 12 + d.getMonth() + 1; })();
const med = a => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// 1) Pull: PC '0' = vacant residential (Marion PA property class), no building value.
async function pull() {
  const W = "PC='0' AND TOT_BLD_VA=0";
  const F = 'OBJECTID,PARCEL,NAME,ADD_1,ADD_2,ADD_3,ADD_4,ZIP,SITUS_1,ACRES,TOT_LND_VA,MO1,YR1,PR_1,VI1,Q1,HX,ZONE1,NABRHD,MRKT_AREA,TOT_TAXES,WELL,SEPTIC';
  const out = []; let off = 0;
  for (;;) {
    const r = await q({ where: W, outFields: F, orderByFields: 'OBJECTID', resultOffset: String(off), resultRecordCount: '2500', returnGeometry: 'false' });
    if (r.error) throw new Error(JSON.stringify(r.error));
    const f = (r.features || []).map(x => x.attributes); out.push(...f); off += f.length;
    if (f.length < 2500) break; await new Promise(s => setTimeout(s, 500));
  }
  return out;
}

// 1b) All lots sold vacant in the last ~2 years (any current use), for demand and price trend.
async function pullSold() {
  const W = "VI1='V' AND PR_1>3000 AND YR1>=" + (new Date().getFullYear() - 2);
  const F = 'OBJECTID,NAME,ACRES,MO1,YR1,PR_1,Q1,NABRHD,MRKT_AREA';
  const out = []; let off = 0;
  for (;;) {
    const r = await q({ where: W, outFields: F, orderByFields: 'OBJECTID', resultOffset: String(off), resultRecordCount: '2500', returnGeometry: 'false' });
    if (r.error) throw new Error(JSON.stringify(r.error));
    const f = (r.features || []).map(x => x.attributes); out.push(...f); off += f.length;
    if (f.length < 2500) break; await new Promise(s => setTimeout(s, 500));
  }
  return out;
}

// Mailing address → state/zip (last line "CITY ST 12345[-6789]"); no match = foreign/unknown ('??').
function mail(p) {
  const L = [p.ADD_1, p.ADD_2, p.ADD_3, p.ADD_4].map(x => (x || '').trim()).filter(Boolean);
  for (let i = L.length - 1; i >= 0; i--) { const m = L[i].match(/^(.*?)[ ,]+([A-Z]{2})\s+(\d{5})(-\d{4})?$/); if (m) return { st: m[2], zip: m[3] }; }
  return { st: '??', zip: '' };
}

function prep(D) {
  D.forEach(p => { const m = mail(p); p._st = m.st; p._zip = m.zip; p._mon = (p.YR1 || 0) * 12 + (p.MO1 || 0);
    p._recentQ = p.Q1 === 'Q' && p.VI1 === 'V' && p._mon >= NOW - 24 && p.PR_1 > 1000; });   // qualified, vacant at sale, last 24 mo
  const g = {}; D.filter(p => p._recentQ).forEach(p => { const k = p.NAME + '|' + p._mon + '|' + p.PR_1; (g[k] = g[k] || []).push(p); });
  Object.values(g).forEach(v => v.forEach(p => { p._ppl = p.PR_1 / v.length; p._bulk = v.length > 1; }));   // split multi-parcel deeds
}

// 2) Comps: single-parcel qualified sales 0.15–1.5 ac, by neighborhood (N…) and market area (M…).
function comps(D) {
  const c = {}; D.filter(p => p._recentQ && !p._bulk && p.ACRES >= 0.15 && p.ACRES <= 1.5)
    .forEach(p => { (c['N' + p.NABRHD] = c['N' + p.NABRHD] || []).push(p); (c['M' + p.MRKT_AREA] = c['M' + p.MRKT_AREA] || []).push(p); });
  const o = {}; for (const [k, v] of Object.entries(c)) o[k] = { n: v.length, med: med(v.map(x => x._ppl)), medAc: med(v.map(x => x.ACRES)), ppa: med(v.map(x => x._ppl / x.ACRES)) };
  return o;
}

// 2b) Market check per neighborhood (v3). Rules live in MKT so the Analyst can tune them (Gate 3).
const MKT = { minSales90: 5, minMed90: 35000, minLotEst: 35000, maxDrop: 0.10, maxMonthsSupply: 15 };
function market(D, S) {
  const mon = x => (x.YR1 || 0) * 12 + (x.MO1 || 0);
  const lots = S.filter(x => x.ACRES >= 0.1 && x.ACRES <= 2);
  const g = {}; lots.forEach(x => { const k = x.NAME + '|' + mon(x) + '|' + x.PR_1; g[k] = (g[k] || 0) + 1; });
  const by = {};
  const B = k => (by[k] = by[k] || { s90: [], prev: [], buys12: 0, inv: 0 });
  lots.forEach(x => {
    const m = mon(x), single = g[x.NAME + '|' + m + '|' + x.PR_1] === 1, b = B(x.NABRHD);
    if (m >= NOW - 12) b.buys12++;                                           // every lot bought (demand)
    if (single && x.Q1 === 'Q' && m >= NOW - 3) b.s90.push(x.PR_1);          // arm's-length, last 3 months
    else if (single && x.Q1 === 'Q' && m >= NOW - 12) b.prev.push(x.PR_1);   // months 4–12, for the trend
  });
  const hold = {}; D.forEach(p => { if (p.ACRES >= 0.1 && p.ACRES <= 2) hold[p.NAME] = (hold[p.NAME] || 0) + 1; });
  D.forEach(p => { if (p.ACRES >= 0.1 && p.ACRES <= 2 && p._mon >= NOW - 24 && hold[p.NAME] >= 2 && p.PR_1 > 3000) B(p.NABRHD).inv++; });  // investor lots waiting to resell
  const o = {};
  for (const [k, b] of Object.entries(by)) {
    const med90 = med(b.s90), medPrev = b.prev.length >= 5 ? med(b.prev) : null;
    const monthsSupply = b.buys12 ? +(b.inv / (b.buys12 / 12)).toFixed(1) : null;
    const fails = [];
    if (b.s90.length < MKT.minSales90) fails.push('under ' + MKT.minSales90 + ' lot sales in 90 days');
    if (!(med90 >= MKT.minMed90)) fails.push('lots sell under $' + MKT.minMed90 / 1000 + 'k (fee too thin)');
    if (medPrev && med90 < medPrev * (1 - MKT.maxDrop)) fails.push('prices down ' + Math.round((1 - med90 / medPrev) * 100) + '%');
    if (monthsSupply === null || monthsSupply > MKT.maxMonthsSupply) fails.push('too many lots for sale (' + monthsSupply + ' months of supply)');
    o[k] = { q90: b.s90.length, med90, medPrev, buys12: b.buys12, flipInv: b.inv, monthsSupply, hot: fails.length === 0, fails };
  }
  return o;
}

// 3) Buyers: owners with ≥3 qualified single-lot buys in 24 mo; tier 1 builders, 2 investors, 4 nationals (last).
const NAT = /\b(D ?R HORTON|LENNAR|HOVNANIAN|CLAYTON|MILLROSE|PULTE|TAYLOR MORRISON|MERITAGE|KB HOME|DREAM FINDERS|LGI|WJHFL|ATLAS OCALA|FAB PROPERTIES|BBG|CAH-WCFL)\b/;
function buyers(D, hold) {
  const by = {}; D.filter(p => p.VI1 === 'V' && p.PR_1 > 3000 && p._mon >= NOW - 12 && p.ACRES >= 0.15 && p.ACRES <= 5).forEach(p => { const k = (p.NAME || '').trim(); (by[k] = by[k] || []).push(p); });
  return Object.entries(by).filter(([, v]) => new Set(v.map(x => x._mon + '|' + x.PR_1)).size >= 5).map(([k, v]) => {
    const mon = Math.max(...v.map(x => x._mon)); const builder = /\b(HOMES?|BUILDERS?|CONSTRUCTION|CONTRACTING|DEVELOPMENT|DEVELOPING|BUILDING)\b/.test(k);
    const tier = NAT.test(k) ? 4 : (builder ? 1 : 2); const recency = Math.max(0, 24 - (NOW - mon));
    return { company: k, tier, n: v.length, medPL: med(v.map(x => x._ppl)), maxPL: Math.max(...v.map(x => x._ppl)), medAc: med(v.map(x => x.ACRES)), lastMon: mon, holds: hold[k],
      score: Math.round(recency * 1.25 + Math.min(v.length, 40) * 0.75 + (tier === 1 ? 15 : tier === 2 ? 5 : -20)) };
  }).filter(b => b.medPL >= 12000 && b.medPL <= 150000).sort((a, b) => b.score - a.score);
}

// 4) Score sellers (Scout playbook v1, Marion weights). Output 0–100.
const ENT = /\b(LLC|L L C|INC|CORP|CORPORATION|CO|COMPANY|LP|LTD|LLP|PARTNERS|PARTNERSHIP|HOLDINGS|INVESTMENTS?|PROPERTIES|GROUP|VENTURES|FUND|CAPITAL|ENTERPRISES?|BANK|REALTY|ASSOCIATES|PA|PLLC|INTERNATIONAL)\b/;
const EXCL = /\b(ASSOCIATION|ASSN|HOA|POA|OWNERS ASSOC|PROPERTY OWNERS|MUNICIPAL|UTILIT|DISTRICT|COUNTY|CITY OF|STATE OF|FLORIDA DEPT|BOARD OF|UNITED STATES|SECRETARY OF|VETERANS|CHURCH|MINISTR|SCHOOL|CEMETERY|CONSERVANCY|LAND TRUST|TIITF|TRUSTEES OF THE INTERNAL|DEVELOPMENT DISTRICT|CDD|UNKNOWN|MARION OAKS)\b/;
const BLD = /\b(HOMES?|BUILDERS?|BUILDING|CONSTRUCTION|CONTRACTING|COMMUNITIES|DEVELOPMENT|DEVELOPERS?|DEVELOPING|LAND|LOTS?)\b/;
const EST = /\b(EST OF|ESTATE OF|ESTATE|HEIRS|DECEASED|DECD|DEC'D)\b/;
const LIC = new Set(['IL', 'PA', 'SC', 'IA', 'VA', 'NE', 'CT']);   // held for Boss (rulebook §4.3)
const inCounty = z => /^344/.test(z) || ['32113','32133','32134','32179','32182','32183','32192','32195','32617','32686'].includes(z);
const AREA_BONUS = { 5: 15, 8: 10, 7: 10, 6: 5, 10: 5 };   // 5 Marion Oaks, 8 Ocala infill, 7 SW/Dunnellon, 6 SSS, 10 SE/Lake Weir

function score(D, C, buyerSet, hold, H) {
  const out = [], held = [];
  for (const p of D) {
    const o = (p.NAME || '').trim();
    if (!o || EXCL.test(o) || buyerSet.has(o) || (BLD.test(o) && ENT.test(o))) continue;
    if ((p.HX || '').trim() === 'Y') continue;                 // homestead
    if (!/^R[12]$/.test((p.ZONE1 || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, ''))) continue;   // v3.1 (Boss, Nov 30): R1 / R2 zoning only
    if (!(p.ACRES >= 0.15 && p.ACRES <= 5)) continue;
    if ((p.YR1 || 0) >= new Date().getFullYear() - 1) continue;   // bought in last ~2 yrs
    const hm = H[p.NABRHD]; if (!hm || !hm.hot) continue;      // v2: hot markets only
    const nb = C['N' + p.NABRHD], ma = C['M' + p.MRKT_AREA];
    const comp = (nb && nb.n >= 8) ? nb : ((ma && ma.n >= 20) ? ma : null); if (!comp) continue;
    let est = comp.med * Math.min(1.25, Math.max(0.85, Math.sqrt(p.ACRES / comp.medAc)));   // v3: conservative — builders pay per lot, not per acre
    est = Math.round(est / 500) * 500;
    if (est < MKT.minLotEst) continue;                          // v3: $5k fee must be easy
    const st = p._st, foreign = st === '??', oos = !foreign && st !== 'FL', absentee = !oos && !foreign && !inCounty(p._zip);
    const hy = p.YR1 ? new Date().getFullYear() - p.YR1 : null; let s = 20; const r = [];
    if (oos || foreign) { s += 25; r.push(foreign ? 'foreign owner' : 'out-of-state (' + st + ')'); } else if (absentee) { s += 10; r.push('absentee in FL'); }
    if (!ENT.test(o)) { s += 10; r.push('individual'); }
    if (hold[o] === 1) { s += 10; r.push('owns 1 lot'); }
    if (hy === null) { s += 5; r.push('no sale on record'); } else if (hy >= 15) { s += 15; r.push('held ' + hy + ' yrs'); } else if (hy >= 10) { s += 10; r.push('held ' + hy + ' yrs'); }
    const estate = EST.test(o) || EST.test(p.ADD_1 || ''); if (estate) { s += 10; r.push('estate/heirs'); }
    if (p.ACRES >= 0.2 && p.ACRES <= 0.6) { s += 10; r.push('builder-size lot'); } else if (p.ACRES > 0.6 && p.ACRES <= 1.0) { s += 5; r.push('large lot'); }
    const b = AREA_BONUS[p.MRKT_AREA] || 0; if (b) { s += b; r.push('active builder area'); }
    s += Math.min(10, Math.floor(hm.q90 / 2)); r.push('hot market: ' + hm.q90 + ' lot sales in 90 days');
    s = Math.min(100, Math.round(s * 100 / 105));
    const rec = { p, s, r, est, comp, estate, st, hm };
    if (LIC.has(st)) { held.push(rec); continue; }
    if (s >= 60) out.push(rec);
  }
  return { out: out.sort((a, b) => b.s - a.s || b.est - a.est), held };
}

// 5) Pick with area caps so one subdivision doesn't flood outreach.
function pick(out, n = 100, cap = { 5: 45, 8: 20, 7: 15 }) {
  const cnt = {}, res = []; for (const x of out) { const c = cap[x.p.MRKT_AREA] || 8; cnt[x.p.MRKT_AREA] = (cnt[x.p.MRKT_AREA] || 0) + 1; if (cnt[x.p.MRKT_AREA] <= c) res.push(x); if (res.length >= n) break; } return res;
}

async function run(n = 100) {
  const D = await pull(); prep(D); const SOLD = await pullSold();
  const hold = {}; D.forEach(p => { const k = (p.NAME || '').trim(); hold[k] = (hold[k] || 0) + 1; });
  const C = comps(D); const BY = buyers(D, hold);
  const rb = {}; D.filter(p => p._recentQ).forEach(p => { const k = (p.NAME || '').trim(); rb[k] = (rb[k] || 0) + 1; });
  const buyerSet = new Set(Object.keys(hold).filter(k => hold[k] >= 15 || (rb[k] || 0) >= 3));
  const H = market(D, SOLD); const { out, held } = score(D, C, buyerSet, hold, H);
  const W = { __mc: D, __comp: C, __hot: H, __buyers: BY, __held: held, __out: out, __pick: pick(out, n) }; globalThis.W = W;
  return { parcels: D.length, candidates: out.length, held: held.length, picked: W.__pick.length, buyers: BY.length };
}

// ---- Node runner (cloud agent) ----
// usage: node scout-node.mjs <existingIdsFile.json> <outDir> [n=30]
import fs from 'node:fs';
const [,, existingFile, outDir='out', nArg='30'] = process.argv;
const existing = new Set(existingFile && fs.existsSync(existingFile) ? JSON.parse(fs.readFileSync(existingFile,'utf8')) : []);
const nm = {5:'Marion Oaks',6:'Silver Springs Shores',7:'SW Marion / Dunnellon',8:'Ocala infill',9:'SW Marion (south)',10:'SE Marion / Lake Weir'};
const summary = await run(100);
const W = globalThis.W, now = new Date().toISOString();
fs.mkdirSync(outDir + '/L', { recursive: true });
const N = Number(nArg); const fresh = pick(W.__out.filter(x => !existing.has('FL_Marion_' + x.p.PARCEL)), N, { 5: Math.ceil(N*0.45), 8: Math.ceil(N*0.2), 7: Math.ceil(N*0.15) });
const writes = fresh.map((x, i) => {
  const p = x.p, L = [p.ADD_1,p.ADD_2,p.ADD_3,p.ADD_4].map(v=>(v||'').trim()).filter(Boolean);
  const co = (L[0] && !/\d/.test(L[0]) && !/PO BOX/.test(L[0])) ? L.shift() : '';
  const data = { owner: (p.NAME||'').trim() + (co ? ' & ' + co.replace(/\s+ET AL$/,'').trim() : ''), phone:'', email:'', parked:false,
    market: { sales90: x.hm.q90, med90: x.hm.med90, medPrev: x.hm.medPrev, buys12: x.hm.buys12, monthsSupply: x.hm.monthsSupply, hot: true, asOf: now.slice(0,10) },
    mailAddr: L.join(', '), situs: (p.SITUS_1||'').trim() || ('Parcel ' + p.PARCEL + ', ' + (nm[p.MRKT_AREA]||'Marion County')), apn: p.PARCEL, county:'Marion', state:'FL',
    zoning: ((p.ZONE1||'').trim() ? (p.ZONE1||'').trim() + ' · ' : '') + 'Vacant residential (DOR 00)', acres: p.ACRES, assessed: p.TOT_LND_VA,
    yearsOwned: p.YR1 ? new Date().getFullYear() - p.YR1 : null, offer:null, stage:'new', score:x.s, outOfState: x.st!=='FL', ownerState: x.st==='??'?'FOREIGN':x.st,
    taxDelinquent:false, traced:false, optOut:false, touches:[], source:'Marion PA parcels (gis.marionfl.org) · Scout v3', area: nm[p.MRKT_AREA]||('Market area '+p.MRKT_AREA), nbhd:p.NABRHD,
    lastSale: p.YR1 ? p.YR1+'-'+String(p.MO1).padStart(2,'0') : '', lastSalePrice: p.PR_1||0, annualTax: p.TOT_TAXES, estValue: x.est, compMedian: x.comp.med, compN: x.comp.n,
    reasons: x.r, estate: x.estate, scoutVersion:'v3', created: now, updated: now,
    notes: 'Scout v3: ' + x.r.join(' · ') + '. Rough est $' + x.est.toLocaleString() + ' (area comps median $' + Math.round(x.comp.med).toLocaleString() + ', n=' + x.comp.n + '). Not yet valued.' };
  const f = `${outDir}/L/${i}.json`; fs.writeFileSync(f, JSON.stringify(data));
  return { op:'set', collection:'leads', doc_id:'FL_Marion_' + p.PARCEL, file_path: fs.realpathSync(f) };
});
fs.writeFileSync(outDir + '/writes.json', JSON.stringify(writes));
console.log(JSON.stringify({ ...summary, newLeads: writes.length }));
