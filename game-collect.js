// Signal-Liga: Server-Teil (läuft im stündlichen collect-Job nach dem Scan).
// Schreibt nach <OUT_DIR>/game/:
//   index.json            – Übersicht (Phase, Spieltage, Stand)
//   <ID>.json             – eingefrorener Transfermarkt eines Spieltags (MW, Technik, Form, Algo-/Passiv-FC)
//   <ID>_entry.json       – Einstiegskurse Mo 12:00
//   <ID>_result.json      – Abrechnung Sa 20:00 inkl. Team der Woche
//   live.json             – laufende Punkte des aktiven Spieltags (stündlich)
// Abrechnung und Transfermarkt merken sich in "failed" die Assets, deren Kerzen nicht geladen werden konnten.
// Solange dort etwas steht (oder das Feld in alten Dateien fehlt), ergänzt der nächste Lauf die Lücken.
// Marktwerte, Technik und Listings bleiben dabei eingefroren.
// Alle Kurse kommen aus 1h-Kerzen zum exakten Zeitpunkt, deshalb sind verspätete Läufe unkritisch.
const fs = require('fs');
const path = require('path');
const G = require('./game-core.js');
const { post } = require('./screen-core.js');

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; } };
const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o));

// Ø-Netto-Score (Long + Short) je Asset und Berliner Kalendertag aus history.csv
function techDaily(histFile, untilMs) {
  const sums = new Map();
  const lines = fs.readFileSync(histFile, 'utf8').split('\n');
  const from = untilMs - 35 * 86400000;
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i].split(',', 8);
    if (c.length < 8) continue;
    const t = Date.parse(c[0]);
    if (!(t >= from && t <= untilMs)) continue;
    const key = c[2] + '\u0000' + G.berlinDayKey(t);
    const v = parseFloat(c[6]) + parseFloat(c[7]);
    if (!isFinite(v)) continue;
    const s = sums.get(key) || [0, 0];
    s[0] += v; s[1]++;
    sums.set(key, s);
  }
  const out = {};
  [...sums.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).forEach(([k, s]) => {
    const [name] = k.split('\u0000');
    (out[name] = out[name] || []).push(Math.round(s[0] / s[1] * 100) / 100);
  });
  return out;
}

async function fetchCandles(names, startTime, endTime, interval = '1h') {
  const res = {};
  // Tempo unter dem API-Limit halten: Gewicht je Abfrage 20 + 1 je 60 Kerzen, 1200 pro Minute
  const weight = 20 + Math.ceil((endTime - startTime) / (interval === '1d' ? 86400000 : 3600000) / 60);
  const pause = 5 * weight / 1200 * 60000;
  for (let i = 0; i < names.length; i += 5) {
    const batch = names.slice(i, i + 5);
    const got = await Promise.allSettled(batch.map(coin =>
      post({ type: 'candleSnapshot', req: { coin, interval, startTime, endTime } })));
    got.forEach((g, j) => { if (g.status === 'fulfilled' && Array.isArray(g.value)) res[batch[j]] = g.value; });
    if (i + 5 < names.length) await new Promise(r => setTimeout(r, pause));
  }
  const failed = names.filter(n => !res[n]);
  if (failed.length) console.warn(`Signal-Liga: keine Kerzen für ${failed.length}/${names.length} Assets: ${failed.join(', ')}`);
  return res;
}

const incomplete = o => !Array.isArray(o.failed) || o.failed.length > 0;
// Noch offene Assets: beim ersten Mal (oder in alten Dateien ohne "failed") alle, danach nur die fehlgeschlagenen
const openNames = (listings, prev) => prev && Array.isArray(prev.failed) ? prev.failed : [...new Set(listings.map(l => l.name))];

// Scores der letzten 4 Spieltage je Listing; bereits vorhandene Werte bleiben stehen, wenn Kerzen fehlen
function fillForm(listings, candles, formSt) {
  const formPts = formSt.map(s => listingPoints(listings, candles, s));
  listings.forEach(l => {
    const old = l.form || [];
    l.form = formPts.map((p, i) => p[l.id] ?? old[i] ?? null);
    const f = l.form.filter(v => v !== null);
    l.avg = f.length ? Math.round(f.reduce((a, b) => a + b, 0) / f.length) : null;
  });
}

function listingPoints(listings, candles, st) {
  const pts = {};
  listings.forEach(l => {
    const c = candles[l.name];
    if (!c) return;
    const p = G.pointsFor(G.priceAt(c, st.start), G.priceAt(c, st.end), l.dir);
    if (p !== null) pts[l.id] = p;
  });
  return pts;
}

function buildListings(raw, daily, freezeAt) {
  const assets = [];
  raw.forEach(a => {
    const cat = G.categoryOf(a);
    if (!cat) return;
    assets.push({ name: a.name, dex: a.dex || '', cat, base: G.baseName(a.name),
      liq: G.avgDailyVolume(a.candles || [], freezeAt) + a.oi, oi: a.oi });
  });
  // Gleiches Underlying auf mehreren HIP-3-DEXs: nur das liquideste behalten
  const best = new Map();
  assets.forEach(a => { const k = a.cat + '|' + a.base; if (!best.has(k) || best.get(k).liq < a.liq) best.set(k, a); });
  const valued = G.computeMarketValues([...best.values()]);
  const listings = [];
  valued.forEach(a => {
    const d = daily[a.name] || [];
    ['L', 'S'].forEach(dir => listings.push({
      id: a.name + '|' + dir, name: a.name, label: a.base + (dir === 'L' ? ' ▲' : ' ▼'), base: a.base, dex: a.dex,
      cat: a.cat, dir, mw: a.mw, liq: Math.round(a.liq), tech: G.techFor(d, dir),
      score: d.length ? Math.round(d[d.length - 1] * (dir === 'L' ? 100 : -100)) / 100 : null
    }));
  });
  return listings;
}

// Liquidationsrisiko: Tagesvola und Maximalhebel je Listing. Im Transferfenster (Sa 20:00 – Mo 12:00) einmal je
// neuer Tageskerze (UTC) aktualisiert, ab Mo 12:00 eingefroren. Fehlt der Stand ganz, wird er auch später erstellt.
async function updateRisk(snap, scan, phase, now) {
  const day = new Date(now).toISOString().slice(0, 10);
  const fresh = !snap.risk || (phase === 'pause' && snap.risk.day !== day);
  if (!fresh && !snap.risk.failed.length) return false;
  const names = fresh ? openNames(snap.listings) : snap.risk.failed;
  const candles = await fetchCandles(names, now - (G.GAME.RISK_VOL_DAYS + 2) * 86400000, now, '1d');
  const maxLev = Object.fromEntries(scan.raw.map(a => [a.name, a.maxLeverage]));
  // Listings, die der Scan gerade nicht enthält (unter der Liquiditätsschwelle): Maximalhebel direkt abfragen
  const noLev = snap.listings.filter(l => names.includes(l.name) && !maxLev[l.name] && !l.maxLev);
  for (const dex of new Set(noLev.map(l => l.dex))) {
    try { (await post({ type: 'meta', ...(dex ? { dex } : {}) })).universe.forEach(u => { maxLev[u.name] = u.maxLeverage; }); }
    catch (e) { console.warn(`Signal-Liga: Maximalhebel für ${dex || 'Haupt-DEX'} nicht geladen`); }
  }
  const open = new Set(names);
  snap.listings.forEach(l => {
    if (!open.has(l.name)) return;
    if (maxLev[l.name]) l.maxLev = maxLev[l.name];
    if (candles[l.name]) {
      const v = G.dailyVol(candles[l.name], now);
      l.vol = v === null ? null : Math.round(v * 1e5) / 1e5;
    }
  });
  const levOf = Object.fromEntries(snap.listings.map(l => [l.name, l.maxLev]));
  snap.risk = { asOf: now, day: fresh ? day : snap.risk.day, failed: names.filter(n => !candles[n] || !levOf[n]) };
  return true;
}

async function updateGame(out, scan, histFile, now = Date.now()) {
  const dir = path.join(out, 'game');
  fs.mkdirSync(dir, { recursive: true });
  const st = G.gameState(now);
  const file = id => path.join(dir, id + '.json');
  const index = readJson(path.join(dir, 'index.json')) || { spieltage: [] };

  // 1) Transfermarkt für den aktiven Spieltag einfrieren (in der Pause; beim ersten Lauf auch nachträglich)
  let snap = readJson(file(st.active.id));
  const needSnap = !snap;
  const needForm = !needSnap && incomplete(snap);
  // Abzurechnende Spieltage: neu beendete und solche mit lückenhafter Abrechnung
  const toSettle = fs.readdirSync(dir).map(f => (f.match(/^(\d{4}-W\d{2})\.json$/) || [])[1]).filter(Boolean).sort()
    .map(id => ({ snap: readJson(file(id)), old: readJson(file(id + '_result')) }))
    .filter(x => x.snap && now >= x.snap.end && (!x.old || incomplete(x.old)));
  if (needSnap || needForm || toSettle.length) {
    const formSt = [4, 3, 2, 1].map(k => G.shiftSpieltag(st.active, -k));
    const oldest = { start: Math.min(formSt[0].start, ...toSettle.map(x => x.snap.start)) };
    const names = [...new Set([
      ...(needSnap ? scan.raw.map(a => a.name) : []),
      ...(needForm ? openNames(snap.listings, snap) : []),
      ...toSettle.flatMap(x => openNames(x.snap.listings, x.old))
    ])];
    console.log(`Signal-Liga: lade 1h-Kerzen seit ${new Date(oldest.start).toISOString()} für ${names.length} Assets…`);
    const candles = await fetchCandles(names, oldest.start - 2 * 3600000, now);

    for (const { snap: s, old } of toSettle) {
      const points = { ...(old ? old.points : {}), ...listingPoints(s.listings, candles, s) };
      const items = s.listings.map(l => ({ id: l.id, cat: l.cat, mw: l.mw, value: points[l.id] }));
      const tdw = G.bestTeam(items);
      writeJson(file(s.id + '_result'), {
        id: s.id, settledAt: old ? old.settledAt : now, ...(old ? { repairedAt: now } : {}), points, teamOfWeek: tdw,
        algoPoints: G.teamPoints(s.algo, points), passivPoints: G.teamPoints(s.passiv, points),
        failed: openNames(s.listings, old).filter(n => !candles[n])
      });
      console.log(`Signal-Liga: ${s.id} ${old ? 'nachberechnet' : 'abgerechnet'}, ${Object.keys(points).length}/${s.listings.length} Listings, Team der Woche ${tdw ? tdw.total : '–'} Punkte.`);
    }

    if (needForm) {
      fillForm(snap.listings, candles, formSt);
      snap.failed = openNames(snap.listings, snap).filter(n => !candles[n]);
      writeJson(file(st.active.id), snap);
      console.log(`Signal-Liga: Wochenscores ${st.active.id} ergänzt (${snap.listings.filter(l => l.avg !== null).length}/${snap.listings.length} Listings).`);
    }

    if (needSnap) {
      const daily = techDaily(histFile, now);
      const listings = buildListings(scan.raw, daily, now);
      fillForm(listings, candles, formSt);
      const algo = G.bestTeam(listings.map(l => ({ id: l.id, cat: l.cat, mw: l.mw,
        value: l.score === null ? null : Math.round(l.score * 100) })));
      const passivPicks = listings.filter(l => l.dir === 'L').sort((a, b) => b.mw - a.mw).slice(0, 10).map(l => l.id);
      snap = {
        id: st.active.id, kw: st.active.kw, start: st.active.start, end: st.active.end, frozenAt: now,
        late: now > st.active.start, formIds: formSt.map(s => s.id), listings,
        algo: algo && { picks: algo.picks, formation: algo.formation },
        passiv: { picks: passivPicks },
        failed: openNames(listings).filter(n => !candles[n])
      };
      writeJson(file(st.active.id), snap);
      console.log(`Signal-Liga: Transfermarkt ${st.active.id} eingefroren (${listings.length} Listings).`);
    }
  }

  // 2) Einstiegskurse Mo 12:00 und laufende Punkte
  if (st.phase === 'live' && snap) {
    const entryF = file(st.active.id + '_entry');
    let entry = readJson(entryF);
    if (!entry) {
      const prices = {};
      scan.raw.forEach(a => { const p = G.priceAt(a.candles || [], st.active.start); if (p) prices[a.name] = p; });
      entry = { id: st.active.id, at: st.active.start, prices };
      writeJson(entryF, entry);
    }
    // Listings, die der Scan gerade nicht enthält (z. B. unter der Liquiditätsschwelle), einzeln nachladen
    const open = [...new Set(snap.listings.map(l => l.name))].filter(n => !entry.prices[n]);
    if (open.length) {
      const c = await fetchCandles(open, st.active.start - 24 * 3600000, Math.min(now, st.active.start + 3600000));
      open.forEach(n => { const p = c[n] && G.priceAt(c[n], st.active.start); if (p) entry.prices[n] = p; });
      writeJson(entryF, entry);
    }
    const mark = Object.fromEntries(scan.raw.map(a => [a.name, a.markPx]));
    const points = {};
    snap.listings.forEach(l => {
      const p = G.pointsFor(entry.prices[l.name], mark[l.name], l.dir);
      if (p !== null) points[l.id] = p;
    });
    writeJson(path.join(dir, 'live.json'), { id: st.active.id, asOf: now, points });
  }

  // 3) Liquidationsrisiko; ein Fehler hier darf Einstieg, Punkte und Übersicht nicht blockieren
  try {
    if (snap && await updateRisk(snap, scan, st.phase, now)) {
      writeJson(file(st.active.id), snap);
      console.log(`Signal-Liga: Liquidationsrisiko ${st.active.id} aktualisiert (${snap.risk.failed.length} Assets offen).`);
    }
  } catch (e) { console.error('Signal-Liga: Liquidationsrisiko übersprungen:', e); }

  // 4) Übersicht
  const ids = new Set(index.spieltage);
  fs.readdirSync(dir).forEach(f => { const m = f.match(/^(\d{4}-W\d{2})\.json$/); if (m) ids.add(m[1]); });
  writeJson(path.join(dir, 'index.json'), {
    updated: now, phase: st.phase, active: st.active.id, last: st.last.id,
    spieltage: [...ids].sort(),
    results: fs.readdirSync(dir).map(f => (f.match(/^(\d{4}-W\d{2})_result\.json$/) || [])[1]).filter(Boolean).sort()
  });
}

module.exports = { updateGame, updateRisk, techDaily, buildListings };
