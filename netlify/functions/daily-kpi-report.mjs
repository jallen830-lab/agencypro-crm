/**
 * AgencyPro — Daily KPI Report
 * Netlify Scheduled Function — fires daily at 5:00 PM Central (23:00 UTC)
 *
 * Environment variables required:
 *   FIREBASE_PROJECT_ID   → agencypro-crm
 *   FIREBASE_WEB_API_KEY  → AIzaSyBlo5vw62iKEAdqcg3xEY7TwvdPze10VcM
 *   RESEND_API_KEY        → from resend.com (starts with re_)
 *   REPORT_FROM_EMAIL     → reports@alleninsurancetx.com  (verified domain in Resend)
 *   REPORT_TO_EMAIL       → jallen1@farmersagent.com
 */

// ── FIRESTORE REST API ────────────────────────────────────────────────
async function firestoreGet(projectId, apiKey, collection) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${collection}?key=${apiKey}&pageSize=2000`;
  const res  = await fetch(url);
  if (!res.ok) throw new Error(`Firestore ${collection} failed: ${res.status} ${await res.text()}`);
  const data = await res.json();
  return (data.documents || []).map(doc => ({
    id: doc.name.split('/').pop(),
    ...parseDoc(doc.fields || {})
  }));
}
function parseDoc(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = parseVal(v);
  return out;
}
function parseVal(v) {
  if (v.stringValue  !== undefined) return v.stringValue;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.doubleValue  !== undefined) return Number(v.doubleValue);
  if (v.booleanValue !== undefined) return v.booleanValue;
  if (v.nullValue    !== undefined) return null;
  if (v.arrayValue)  return (v.arrayValue.values || []).map(parseVal);
  if (v.mapValue)    return parseDoc(v.mapValue.fields || {});
  return null;
}
async function firestoreGetDoc(projectId, apiKey, path) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/${path}?key=${apiKey}`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const doc = await res.json();
  return parseDoc(doc.fields || {});
}

// ── SOLD-QUOTE TRACKING (mirrors index.html's soldEntries/leadSoldEntries —
// see the "PER-QUOTE OUTCOMES" comment near saveLead there). A quote counts
// toward production the moment IT closes won — dated by its own
// closedDate — not when its whole lead finishes closing, and not by the
// lead's overall status/closedDate. Legacy leads closed before soldQuotes
// existed have no soldQuotes array; those fall back to the old whole-lead
// accounting (quotes filtered by quoteIsSold, dated by the lead's own
// closedDate) so historical reports don't change.
const QUOTE_NONSOLD_STATUSES = ['closed-lost','on-hold','not-sold'];
const quoteIsSold = q => !QUOTE_NONSOLD_STATUSES.includes(q && q.status);
function leadSoldEntries(l) {
  if (Array.isArray(l.soldQuotes)) return l.soldQuotes;
  if (l.status === 'Closed Won') {
    const qs = (l.quotes && l.quotes.length) ? l.quotes.filter(quoteIsSold) : [{ line: l.line, carrier: l.carrier, premium: l.premium || 0 }];
    return qs.map(q => ({ ...q, closedDate: l.closedDate || l.date || '' }));
  }
  return [];
}
function soldEntries(leads) {
  const out = [];
  leads.forEach(l => { leadSoldEntries(l).forEach(q => out.push({ ...q, lead: l })); });
  return out;
}

// ── AGENCY GOALS (mirrors the Scoreboard's Agency Goals card) ─────────
const PL_SPECIALTY_LINES = ['Auto','Home','Umbrella','Specialty','Wind/Hail Buydown','Bundle'];
const isFarmersCarrier = carrier => String(carrier||'').toLowerCase().includes('farmers');
const isPersonalLinesCarrier = carrier => {
  const c = String(carrier||'').toLowerCase();
  return c.includes('farmers') || c.includes('bristol west') || c.includes('bw') || c.includes('foremost');
};
// 2027 targets (agency "Targets → YTD Targets" sheet; only the Jan column is entered,
// so it applies to every folio month). Mirrors AGENCY_TARGET_DEFAULTS in index.html.
const AUTO_HOME_LINES = ['Auto','Home','Bundle'];
const SPEC_UMB_LINES  = ['Umbrella','Specialty'];
const AGENCY_TARGET_DEFAULTS = { autoHomeNB: 30, specUmbNB: 10, businessNB: 3, lifeFFSNB: 3 };
const agencyTarget = (t, field) => {
  const v = t[field];
  return (v === undefined || v === null || v === '') ? AGENCY_TARGET_DEFAULTS[field] : (Number(v) || 0);
};
function calcAgencyGoals(soldFolioEntries, primeTargets) {
  const counts = { autoHome: 0, specUmb: 0, biNB: 0, lifeFFS: 0 };
  soldFolioEntries.forEach(q => {
    const line = q.line || q.lead.line;
    if (line === 'Life') { if (isFarmersCarrier(q.carrier)) counts.lifeFFS++; }
    else if (line === 'Commercial') { if (isFarmersCarrier(q.carrier)) counts.biNB++; }
    else if (AUTO_HOME_LINES.includes(line)) { if (isPersonalLinesCarrier(q.carrier)) counts.autoHome++; }
    else if (SPEC_UMB_LINES.includes(line)) { if (isPersonalLinesCarrier(q.carrier)) counts.specUmb++; }
  });
  const t = primeTargets || {};
  return [
    { label: 'Auto & Home NB',          actual: counts.autoHome, target: agencyTarget(t, 'autoHomeNB') },
    { label: 'Specialty & Umbrella NB', actual: counts.specUmb,  target: agencyTarget(t, 'specUmbNB') },
    { label: 'Business Insurance NB',   actual: counts.biNB,     target: agencyTarget(t, 'businessNB') },
    { label: 'Life & FFS NB',           actual: counts.lifeFFS,  target: agencyTarget(t, 'lifeFFSNB') },
  ];
}

// ── HELPERS ───────────────────────────────────────────────────────────
const fmtDol = n   => '$' + Number(n || 0).toLocaleString('en-US');
const fmtDt  = iso => { if (!iso) return '—'; const [y,m,d] = iso.split('-'); return `${m}/${d}/${y}`; };
const pad    = (s, w, r = false) => { const str = String(s ?? ''); return r ? str.padStart(w) : str.padEnd(w); };
const ln     = (n, ch = '-') => ch.repeat(n);

function getTodayCST() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
}

function getFolioPeriod(today) {
  // Farmers folio close days by month. 2027 has its own calendar (from Farmers' 2027 Folio Close Dates);
  // other years use the default table. Add a 2028 entry when Farmers publishes it.
  const C0 = {1:20,2:18,3:18,4:17,5:19,6:18,7:17,8:19,9:18,10:19,11:17,12:17};
  const C27 = {1:20,2:17,3:18,4:19,5:19,6:18,7:19,8:19,9:20,10:19,11:17,12:17};
  const CD = (yr, mo) => (yr === 2027 ? C27 : C0)[mo];
  const d = new Date(today + 'T00:00:00');
  const m = d.getMonth()+1, day = d.getDate(), y = d.getFullYear();
  let s, e;
  if (day <= CD(y,m)) {
    const pm = m===1?12:m-1, py = m===1?y-1:y;
    s = new Date(py, pm-1, CD(py,pm)+1);
    e = new Date(y, m-1, CD(y,m));
  } else {
    s = new Date(y, m-1, CD(y,m)+1);
    const nm = m===12?1:m+1, ny = m===12?y+1:y;
    e = new Date(ny, nm-1, CD(ny,nm));
  }
  const fmt = dt => dt.toLocaleDateString('en-US',{month:'short',day:'numeric'});
  e.setHours(23,59,59,999);
  return { periodStart:s, periodEnd:e, label:`${fmt(s)} – ${e.toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'})}` };
}

// A "new lead" is a genuine new prospect — excludes existing-customer file
// conversions and cross-sell production records, both of which set customerType.
const isGenuineLead = l => !l.customerType;

// Every quote ever recorded on a lead — open plus the ones already moved
// off to soldQuotes/lostQuotes once decided — so a quote that closed the
// same day it was entered still shows up in "quotes entered" lists.
const allQuotesOf = l => [...(l.quotes||[]), ...(l.soldQuotes||[]), ...(l.lostQuotes||[])];
// Re-quote lines (added via the lead card's "Re-quote" button) carry their own
// `requoteDate` and count on THAT date; the lead's original quote lines keep
// counting on `quotedDate`. Mirrors baseQuotesOf()/requoteKpiRows() in index.html.
const baseQuotesOf = l => allQuotesOf(l).filter(q => !q.requoteDate);
const requoteRows = leads => {
  const rows = [];
  leads.forEach(l => {
    if (l.customerType === 'crosssell') return;
    const name = `${l.firstName||''} ${l.lastName||''}`.trim();
    allQuotesOf(l).forEach(q => {
      if (q.requoteDate) rows.push({name, agentId: l.agentId, line: q.line||l.line||'Other', premium: q.premium||0, date: q.requoteDate, requote: true});
    });
  });
  return rows;
};
const expandQ   = l => {
  const name = `${l.firstName||''} ${l.lastName||''}`.trim();
  const allQuotes = baseQuotesOf(l);
  if (allQuotes.length) return allQuotes.map(q=>({name,agentId:l.agentId,line:q.line||l.line||'Other',premium:q.premium||0}));
  return [{name,agentId:l.agentId,line:l.line||'Other',premium:l.premium||0}];
};

// Cross-sell opportunities live in their own collection, not leads, and only
// get promoted into leads once Closed Won — so a cross-sell sitting at
// "Quoted" is otherwise invisible to the Quotes counts. index.html's
// saveCrossSell() stamps quotedDate the same way saveLead() does; mirror
// that here so the two stay in sync.
const expandCSQ = cs => ({ name: cs.customerName||'', agentId: cs.agentId, line: cs.line||'Other', premium: cs.premium||0 });

// Anniversary-pipeline quotes. Leads in `anniversaryLeads` that were quoted but
// not sold never reach `leads`, so they'd be missing from every Quotes count.
// Sold ones are skipped: index.html's annivSaveSold writes a Closed Won record
// into `leads` (with quotedDate + every quote line), which is already counted.
// Finished cycles in `history` count too (see annivResurface in index.html).
// Mirrors annivKpiQuoteRows() in index.html — keep the two in sync.
const annivQuoteRows = anniv => {
  const rows = [];
  const push = (l, date, qs) => {
    if (!date) return;
    const name = l.ownerName || '';
    const list = (qs && qs.length) ? qs : [{line: l.quoteLine || 'Home'}];
    list.forEach(q => rows.push({name, agentId: l.agentId, line: q.line || 'Home', premium: q.premium || 0, date}));
  };
  anniv.forEach(l => {
    (l.history || []).forEach(h => push(l, h.quotedDate, h.quotes));
    if (l.stage !== 'Sold') push(l, l.quotedDate, Array.isArray(l.quotes) ? l.quotes : []);
  });
  return rows;
};
const inRange = (iso, s, e) => { const d = new Date(iso + 'T00:00:00'); return d >= s && d <= e; };

// ── MAIN ──────────────────────────────────────────────────────────────
export default async function handler() {
  console.log('[daily-kpi-report] Starting...');

  const projectId  = process.env.FIREBASE_PROJECT_ID;
  const apiKey     = process.env.FIREBASE_WEB_API_KEY;
  const resendKey  = process.env.RESEND_API_KEY;
  const fromEmail  = process.env.REPORT_FROM_EMAIL || 'reports@alleninsurancetx.com';
  const toEmail    = process.env.REPORT_TO_EMAIL   || 'jallen1@farmersagent.com';

  if (!projectId || !apiKey)  throw new Error('Missing Firebase env vars');
  if (!resendKey)             throw new Error('Missing RESEND_API_KEY');

  const [leads, producers, crosssells, settings, anniversary] = await Promise.all([
    firestoreGet(projectId, apiKey, 'leads'),
    firestoreGet(projectId, apiKey, 'producers'),
    firestoreGet(projectId, apiKey, 'crosssells'),
    firestoreGetDoc(projectId, apiKey, 'settings/agency'),
    firestoreGet(projectId, apiKey, 'anniversaryLeads').catch(e => { console.warn('[kpi] anniversaryLeads unavailable — quotes will exclude them:', e.message); return []; }),
  ]);
  const annivRows = annivQuoteRows(anniversary).concat(requoteRows(leads)); // anniversary quotes + re-quotes (both dated by `date`)
  const csQuoted = crosssells.filter(cs => cs.quotedDate);

  const getProd = id => producers.find(p=>p.id===id)?.name || 'Unassigned';
  const today   = getTodayCST();
  const folio   = getFolioPeriod(today);

  // ── SOLD QUOTES — new-business only, each dated by its own closedDate
  // (a quote counts the moment IT closes, not when its whole lead does) ──
  const nbLeads    = leads.filter(l => !(l.customerType==='existing'&&!l.crossSellRef));
  const allSold    = soldEntries(nbLeads);

  // ── TODAY ──
  const tqLeads = leads.filter(l => l.quotedDate === today);
  const tqRows  = tqLeads.flatMap(expandQ)
    .concat(csQuoted.filter(cs => cs.quotedDate === today).map(expandCSQ))
    .concat(annivRows.filter(q => q.date === today));
  const tSold   = allSold.filter(q => q.closedDate === today);
  const tPol    = tSold.length;
  const tPrem   = tSold.reduce((s,q)=>s+Number(q.premium||0),0);
  const tNewLeads = leads.filter(l => isGenuineLead(l) && l.date === today);

  // ── FOLIO ──
  const fqLeads = leads.filter(l => {
    // Cross-sell "production record" leads (customerType:'crosssell') never
    // went through the leads Quoted stage — their real quote event lives on
    // the crosssells doc itself (see csQuoted below). Counting them here too
    // would double-count.
    if (l.customerType==='crosssell') return false;
    if (l.quotedDate) { const qd=new Date(l.quotedDate+'T00:00:00'); return qd>=folio.periodStart&&qd<=folio.periodEnd; }
    if (['Quoted','Closed Won','Quote Not Closed','Closed Lost'].includes(l.status)) {
      const ld=new Date((l.date||'')+'T00:00:00'); return ld>=folio.periodStart&&ld<=folio.periodEnd;
    }
    return false;
  });
  const fqRows  = fqLeads.flatMap(expandQ)
    .concat(csQuoted.filter(cs => {
      const qd = new Date(cs.quotedDate+'T00:00:00');
      return qd>=folio.periodStart&&qd<=folio.periodEnd;
    }).map(expandCSQ))
    .concat(annivRows.filter(q => inRange(q.date, folio.periodStart, folio.periodEnd)));
  const fSold   = allSold.filter(q => {
    if (!q.closedDate) return false;
    const d = new Date(q.closedDate+'T00:00:00');
    return d>=folio.periodStart&&d<=folio.periodEnd;
  });
  const fPol  = fSold.length;
  const fPrem = fSold.reduce((s,q)=>s+Number(q.premium||0),0);
  const fNewLeads = leads.filter(l => {
    if (!isGenuineLead(l) || !l.date) return false;
    const d = new Date(l.date+'T00:00:00');
    return d>=folio.periodStart&&d<=folio.periodEnd;
  });

  // ── AGENCY GOALS ──
  const agencyGoals = calcAgencyGoals(fSold, settings?.primeTargets);

  // ── PRODUCER STATS ──
  const prod = {};
  const ens  = n => { if(!prod[n]) prod[n]={qT:0,polT:0,premT:0,qF:0,polF:0,premF:0}; };
  tqRows.forEach(q  =>{const n=getProd(q.agentId);ens(n);prod[n].qT++;});
  tSold.forEach(q   =>{const n=getProd(q.lead.agentId);ens(n);prod[n].polT+=1;prod[n].premT+=Number(q.premium||0);});
  fqRows.forEach(q  =>{const n=getProd(q.agentId);ens(n);prod[n].qF++;});
  fSold.forEach(q   =>{const n=getProd(q.lead.agentId);ens(n);prod[n].polF+=1;prod[n].premF+=Number(q.premium||0);});

  // ── PLAIN TEXT ──
  let txt = `ALLEN INSURANCE AGENCY\nDaily KPI Report — ${fmtDt(today)}\nFolio: ${folio.label}\n${'='.repeat(60)}\n\n`;
  txt += `TODAY\n${ln(60)}\nNew Leads: ${String(tNewLeads.length).padStart(6)}\nQuotes:    ${String(tqRows.length).padStart(6)}\nPolicies:  ${String(tPol).padStart(6)}\nPremium:   ${fmtDol(tPrem).padStart(10)}\n\n`;
  txt += `FOLIO TO DATE\n${ln(60)}\nNew Leads: ${String(fNewLeads.length).padStart(6)}\nQuotes:    ${String(fqRows.length).padStart(6)}\nPolicies:  ${String(fPol).padStart(6)}\nPremium:   ${fmtDol(fPrem).padStart(10)}\n\n`;
  txt += `AGENCY GOALS — THIS FOLIO (Farmers/BW/Foremost)\n${ln(60)}\n`;
  agencyGoals.forEach(g=>{
    const pct = g.target>0 ? Math.round((g.actual/g.target)*100) : 0;
    txt += pad(g.label, 26) + pad(`${g.actual} / ${g.target}`, 10) + `${pct}%\n`;
  });
  txt += '\n';
  txt += `PRODUCER BREAKDOWN\n${ln(60)}\n`;
  const col=[18,7,8,10,7,8,10];
  txt += pad('Producer',col[0])+pad('Q-Day',col[1],true)+pad('Pol-Day',col[2],true)+pad('Prem-Day',col[3],true)+pad('Q-Folio',col[4],true)+pad('P-Folio',col[5],true)+pad('$-Folio',col[6],true)+'\n'+ln(60)+'\n';
  Object.entries(prod).sort().forEach(([n,d])=>{
    txt+=pad(n.slice(0,17),col[0])+pad(d.qT,col[1],true)+pad(d.polT,col[2],true)+pad(fmtDol(d.premT),col[3],true)+pad(d.qF,col[4],true)+pad(d.polF,col[5],true)+pad(fmtDol(d.premF),col[6],true)+'\n';
  });
  txt+=ln(60)+'\n'+pad('TOTAL',col[0])+pad(tqRows.length,col[1],true)+pad(tPol,col[2],true)+pad(fmtDol(tPrem),col[3],true)+pad(fqRows.length,col[4],true)+pad(fPol,col[5],true)+pad(fmtDol(fPrem),col[6],true)+'\n\n';
  txt+=`NEW LEADS TODAY (${tNewLeads.length})\n${ln(60)}\n`;
  if(tNewLeads.length){txt+=pad('Customer',24)+pad('Source',16)+'Producer\n'+ln(60)+'\n';tNewLeads.forEach(l=>{txt+=pad(`${l.firstName||''} ${l.lastName||''}`.trim().slice(0,23),24)+pad((l.source||'—').slice(0,15),16)+getProd(l.agentId)+'\n';});}else{txt+='No new leads entered today.\n';}
  txt+=`\nQUOTES TODAY (${tqRows.length})\n${ln(60)}\n`;
  if(tqRows.length){txt+=pad('Customer',24)+pad('Line',16)+'Producer\n'+ln(60)+'\n';tqRows.forEach(q=>{txt+=pad(q.name.slice(0,23),24)+pad(((q.line||'—')+(q.requote?' (re-quote)':'')).slice(0,15),16)+getProd(q.agentId)+'\n';});}else{txt+='No quotes today.\n';}
  txt+=`\nPOLICIES SOLD TODAY (${tPol})\n${ln(60)}\n`;
  if(tSold.length){txt+=pad('Customer',22)+pad('Line',12)+pad('Premium',10)+'Producer\n'+ln(60)+'\n';tSold.forEach(q=>{txt+=pad(`${q.lead.firstName||''} ${q.lead.lastName||''}`.trim().slice(0,21),22)+pad((q.line||'—').slice(0,11),12)+pad(fmtDol(q.premium||0),10)+getProd(q.lead.agentId)+'\n';});}else{txt+='No policies sold today.\n';}
  txt+=`\n${'='.repeat(60)}\nSent by AgencyPro CRM — Allen Insurance Agency, Colleyville TX\n`;

  // ── HTML ──
  const pRows = Object.entries(prod).sort().map(([n,d])=>`<tr>
    <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-weight:600">${n}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:center">${d.qT}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:center">${d.polT}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:center">${fmtDol(d.premT)}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:center;color:#0ea5a0">${d.qF}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:center;color:#0ea5a0">${d.polF}</td>
    <td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:center;color:#0ea5a0">${fmtDol(d.premF)}</td>
  </tr>`).join('')||'<tr><td colspan="7" style="padding:12px;color:#94a3b8;text-align:center;font-style:italic">No activity today</td></tr>';

  const lRows = tNewLeads.length
    ? tNewLeads.map(l=>`<tr><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${l.firstName||''} ${l.lastName||''}</td><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${l.source||'—'}</td><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${getProd(l.agentId)}</td></tr>`).join('')
    : '<tr><td colspan="3" style="padding:12px;color:#94a3b8;text-align:center;font-style:italic">No new leads entered today</td></tr>';

  const qRows = tqRows.length
    ? tqRows.map(q=>`<tr><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${q.name}</td><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${q.line}${q.requote?' <span style="font-size:10px;font-weight:700;color:#7c3aed">(re-quote)</span>':''}</td><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${getProd(q.agentId)}</td></tr>`).join('')
    : '<tr><td colspan="3" style="padding:12px;color:#94a3b8;text-align:center;font-style:italic">No quotes today</td></tr>';

  const cRows = tSold.length
    ? tSold.map(q=>`<tr><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${q.lead.firstName||''} ${q.lead.lastName||''}</td><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${q.line||q.lead.line||'—'}</td><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0;font-weight:600;color:#22c55e">${fmtDol(q.premium||0)}</td><td style="padding:6px 12px;border-bottom:1px solid #e2e8f0">${getProd(q.lead.agentId)}</td></tr>`).join('')
    : '<tr><td colspan="4" style="padding:12px;color:#94a3b8;text-align:center;font-style:italic">No policies sold today</td></tr>';

  const html = `<!DOCTYPE html><html><body style="font-family:'Helvetica Neue',Arial,sans-serif;color:#1e293b;margin:0;padding:0;background:#f1f5f9">
<div style="max-width:680px;margin:0 auto;padding:24px 16px">
  <div style="background:linear-gradient(135deg,#1B3A5C,#2d5a8e);border-radius:12px;padding:28px 32px;margin-bottom:20px">
    <div style="color:#C47A2A;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1.5px;margin-bottom:6px">Allen Insurance Agency</div>
    <div style="color:#fff;font-size:26px;font-weight:800;margin-bottom:4px">Daily KPI Report</div>
    <div style="color:#94a3b8;font-size:13px">${fmtDt(today)} &nbsp;·&nbsp; Folio: ${folio.label}</div>
  </div>
  <div style="display:flex;gap:12px;margin-bottom:20px">
    <div style="flex:1;background:#fff;border-radius:10px;padding:18px;border-top:4px solid #8b5cf6">
      <div style="font-size:11px;color:#64748b;font-weight:600;text-transform:uppercase">New Leads</div>
      <div style="font-size:36px;font-weight:900;color:#8b5cf6;line-height:1.1;margin:6px 0 2px">${tNewLeads.length}</div>
      <div style="font-size:11px;color:#94a3b8">entered today</div>
    </div>
    <div style="flex:1;background:#fff;border-radius:10px;padding:18px;border-top:4px solid #0ea5a0">
      <div style="font-size:11px;color:#64748b;font-weight:600;text-transform:uppercase">Quotes Today</div>
      <div style="font-size:36px;font-weight:900;color:#0ea5a0;line-height:1.1;margin:6px 0 2px">${tqRows.length}</div>
      <div style="font-size:11px;color:#94a3b8">individual lines</div>
    </div>
    <div style="flex:1;background:#fff;border-radius:10px;padding:18px;border-top:4px solid #22c55e">
      <div style="font-size:11px;color:#64748b;font-weight:600;text-transform:uppercase">Policies Sold</div>
      <div style="font-size:36px;font-weight:900;color:#22c55e;line-height:1.1;margin:6px 0 2px">${tPol}</div>
      <div style="font-size:11px;color:#94a3b8">closed won today</div>
    </div>
    <div style="flex:1;background:#fff;border-radius:10px;padding:18px;border-top:4px solid #C47A2A">
      <div style="font-size:11px;color:#64748b;font-weight:600;text-transform:uppercase">Premium Sold</div>
      <div style="font-size:28px;font-weight:900;color:#C47A2A;line-height:1.1;margin:6px 0 2px">${fmtDol(tPrem)}</div>
      <div style="font-size:11px;color:#94a3b8">new business today</div>
    </div>
  </div>
  <div style="background:#fff;border-radius:10px;margin-bottom:16px;overflow:hidden">
    <div style="background:#1B3A5C;padding:14px 20px"><span style="color:#fff;font-size:14px;font-weight:700">🎯 Agency Goals — This Folio</span></div>
    <div style="padding:16px;display:flex;gap:10px">
      ${agencyGoals.map(g=>{
        const pct = g.target>0 ? Math.min(100,Math.round((g.actual/g.target)*100)) : 0;
        return `<div style="flex:1;background:#f8fafc;border-radius:8px;padding:10px 12px">
          <div style="font-size:10px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:.3px;margin-bottom:4px">${g.label}</div>
          <div style="font-size:17px;font-weight:800;color:#1e293b;margin-bottom:6px">${g.actual} <span style="font-size:12px;font-weight:400;color:#94a3b8">/ ${g.target}</span></div>
          <div style="background:#e2e8f0;border-radius:3px;height:6px;overflow:hidden">
            <div style="height:6px;border-radius:3px;background:#0ea5a0;width:${pct}%"></div>
          </div>
        </div>`;
      }).join('')}
    </div>
  </div>
  <div style="background:#fff;border-radius:10px;margin-bottom:16px;overflow:hidden">
    <div style="background:#1B3A5C;padding:14px 20px;display:flex;justify-content:space-between;align-items:center">
      <span style="color:#fff;font-size:14px;font-weight:700">Producer Breakdown</span>
      <span style="color:#94a3b8;font-size:11px">Today &nbsp;·&nbsp; Folio to date</span>
    </div>
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="background:#f8fafc">
        <th style="padding:9px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Producer</th>
        <th style="padding:9px 12px;text-align:center;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Quotes<br><span style="font-weight:400;color:#94a3b8">Today</span></th>
        <th style="padding:9px 12px;text-align:center;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Policies<br><span style="font-weight:400;color:#94a3b8">Today</span></th>
        <th style="padding:9px 12px;text-align:center;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Premium<br><span style="font-weight:400;color:#94a3b8">Today</span></th>
        <th style="padding:9px 12px;text-align:center;color:#0ea5a0;font-size:11px;border-bottom:1px solid #e2e8f0">Quotes<br><span style="font-weight:400">Folio</span></th>
        <th style="padding:9px 12px;text-align:center;color:#0ea5a0;font-size:11px;border-bottom:1px solid #e2e8f0">Policies<br><span style="font-weight:400">Folio</span></th>
        <th style="padding:9px 12px;text-align:center;color:#0ea5a0;font-size:11px;border-bottom:1px solid #e2e8f0">Premium<br><span style="font-weight:400">Folio</span></th>
      </tr></thead>
      <tbody>${pRows}</tbody>
      <tfoot><tr style="background:#f8fafc;font-weight:700;font-size:12px">
        <td style="padding:10px 12px;border-top:2px solid #e2e8f0">Total</td>
        <td style="padding:10px 12px;text-align:center;border-top:2px solid #e2e8f0">${tqRows.length}</td>
        <td style="padding:10px 12px;text-align:center;border-top:2px solid #e2e8f0">${tPol}</td>
        <td style="padding:10px 12px;text-align:center;border-top:2px solid #e2e8f0">${fmtDol(tPrem)}</td>
        <td style="padding:10px 12px;text-align:center;border-top:2px solid #e2e8f0;color:#0ea5a0">${fqRows.length}</td>
        <td style="padding:10px 12px;text-align:center;border-top:2px solid #e2e8f0;color:#0ea5a0">${fPol}</td>
        <td style="padding:10px 12px;text-align:center;border-top:2px solid #e2e8f0;color:#0ea5a0">${fmtDol(fPrem)}</td>
      </tr></tfoot>
    </table>
  </div>
  <div style="background:#fff;border-radius:10px;margin-bottom:16px;overflow:hidden">
    <div style="background:#1B3A5C;padding:14px 20px"><span style="color:#fff;font-size:14px;font-weight:700">New Leads Entered Today</span></div>
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="background:#f8fafc">
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Customer</th>
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Source</th>
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Producer</th>
      </tr></thead>
      <tbody>${lRows}</tbody>
    </table>
  </div>
  <div style="background:#fff;border-radius:10px;margin-bottom:16px;overflow:hidden">
    <div style="background:#1B3A5C;padding:14px 20px"><span style="color:#fff;font-size:14px;font-weight:700">Quotes Entered Today</span></div>
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="background:#f8fafc">
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Customer</th>
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Line</th>
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Producer</th>
      </tr></thead>
      <tbody>${qRows}</tbody>
    </table>
  </div>
  <div style="background:#fff;border-radius:10px;margin-bottom:20px;overflow:hidden">
    <div style="background:#1B3A5C;padding:14px 20px"><span style="color:#fff;font-size:14px;font-weight:700">Policies Sold Today</span></div>
    <table style="width:100%;border-collapse:collapse;font-size:12px">
      <thead><tr style="background:#f8fafc">
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Customer</th>
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Line</th>
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Premium</th>
        <th style="padding:8px 12px;text-align:left;color:#64748b;font-size:11px;border-bottom:1px solid #e2e8f0">Producer</th>
      </tr></thead>
      <tbody>${cRows}</tbody>
    </table>
  </div>
  <div style="text-align:center;color:#94a3b8;font-size:11px;padding:8px 0 16px">
    Sent automatically at 5:00 PM Central &nbsp;·&nbsp; AgencyPro CRM &nbsp;·&nbsp; Allen Insurance Agency &nbsp;·&nbsp; Colleyville, TX
  </div>
</div></body></html>`;

  // ── SEND VIA RESEND ──
  const sendRes = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${resendKey}`,
    },
    body: JSON.stringify({
      from:    `AgencyPro CRM <${fromEmail}>`,
      to:      [toEmail],
      subject: `AgencyPro Daily KPI Report — ${fmtDt(today)}`,
      text:    txt,
      html,
    }),
  });

  const sendData = await sendRes.json();
  if (!sendRes.ok) throw new Error(`Resend error: ${JSON.stringify(sendData)}`);

  console.log(`[daily-kpi-report] Sent to ${toEmail} — id: ${sendData.id}`);
  return new Response('OK', { status: 200 });
}
