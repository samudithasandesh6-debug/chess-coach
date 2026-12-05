// app.js - UI, storage, Stockfish wrapper, import, batch analysis.
import { Chess } from './vendor/chess.js';
import * as C from './core.js';
import { LESSONS, LESSON_BY_ID, CAT_LESSONS, PHASE_LESSONS } from './lessons.js';
const { esc } = C;
const $ = s => document.querySelector(s);

/* ================= settings (stored on this phone only) ================= */
const BUILD = '4';
const DEF = { names: '', depth: 12, hash: 16, workerUrl: '', token: '', arrowN: 3, theme: 'light' };
const set = Object.assign({}, DEF, JSON.parse(localStorage.getItem('cc_set') || '{}'));
const saveSet = () => localStorage.setItem('cc_set', JSON.stringify(set));

/* ================= IndexedDB ================= */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('chesscoach', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('games', { keyPath: 'id' }); };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('games', mode); const rq = fn(t.objectStore('games'));
      t.oncomplete = () => res(rq ? rq.result : undefined); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error || new Error('db abort'));
    });
  },
  all() { return this.tx('readonly', s => s.getAll()); },
  put(g) { return this.tx('readwrite', s => s.put(g)); },
  del(id) { return this.tx('readwrite', s => s.delete(id)); },
  clear() { return this.tx('readwrite', s => s.clear()); },
};

/* ================= Stockfish (WASM, in a Web Worker) ================= */
class Engine {
  constructor() { this.w = null; this.ready = false; this.status = 'not loaded'; this.idName = ''; this.err = null; this.ls = new Set(); this.queue = Promise.resolve(); this.initP = null; }
  send(c) { this.w.postMessage(c); }
  cmd(c, until, ms) {
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.ls.delete(f); rej(new Error('Engine did not answer "' + until + '"')); }, ms || 30000);
      const f = line => { if (line.startsWith(until)) { clearTimeout(t); this.ls.delete(f); res(line); } };
      this.ls.add(f); this.send(c);
    });
  }
  init() {
    if (this.initP) return this.initP;
    this.initP = (async () => {
      this.status = 'loading…'; this.err = null; ui.engine();
      const man = await (await fetch('engine/manifest.json')).json();
      const w = new Worker('engine/' + man.js); this.w = w;
      w.onmessage = e => { const line = typeof e.data === 'string' ? e.data : String(e.data); if (line.startsWith('id name')) this.idName = line.slice(8); this.ls.forEach(f => f(line)); };
      w.onerror = e => { this.err = e.message || 'worker error'; this.status = 'error: ' + this.err; ui.engine(); };
      await this.cmd('uci', 'uciok', 60000);
      this.send('setoption name Hash value ' + (+set.hash || 16));
      await this.cmd('isready', 'readyok', 30000);
      this.ready = true; this.status = 'ready'; ui.engine();
    })().catch(e => { this.initP = null; this.status = 'error: ' + e.message; this.err = e.message; ui.engine(); throw e; });
    return this.initP;
  }
  run(fen, opt) { const p = this.queue.then(() => this._run(fen, opt)); this.queue = p.catch(() => { }); return p; }
  async _run(fen, { depth = 12, multipv = 3, onInfo, cancel } = {}) {
    if (cancel && cancel()) return [];
    await this.init();
    if (cancel && cancel()) return [];
    return new Promise(res => {
      const best = {}; const stm = fen.split(' ')[1] === 'w' ? 1 : -1;
      const sorted = () => Object.keys(best).sort((a, b) => a - b).map(k => best[k]);
      const on = line => {
        if (line.startsWith('info') && line.includes(' pv ') && !/bound/.test(line)) {
          const m = / depth (\d+)/.exec(line), s = / score (cp|mate) (-?\d+)/.exec(line), mp = / multipv (\d+)/.exec(line), pv = / pv (.+)$/.exec(line);
          if (m && s && pv) {
            const k = mp ? +mp[1] : 1; const L = { depth: +m[1], cp: null, mate: null, pv: pv[1].trim().split(/\s+/) };
            if (s[1] === 'cp') L.cp = stm * +s[2]; else L.mate = stm * +s[2];
            best[k] = L; if (onInfo) onInfo(sorted());
          }
        } else if (line.startsWith('bestmove')) { this.ls.delete(on); res(sorted()); }
      };
      this.ls.add(on);
      this.send('setoption name MultiPV value ' + multipv); this.send('position fen ' + fen); this.send('go depth ' + depth);
    });
  }
  stop() { if (this.w && this.ready) this.send('stop'); }
  async newGame() { await this.init(); this.send('ucinewgame'); await this.cmd('isready', 'readyok'); }
}
const ENG = new Engine();

/* ================= state ================= */
const S = { games: [], gmap: {}, view: 'home', cur: null, ply: 0, flip: false, explore: null, exSans: [], exLast: null, sel: null, live: null, job: null, ver: 0, profVer: -1, profile: null, aiBusy: false, aiErr: '', imp: '', tab: 'notation', arrows: true, auto: false, liveTok: 0 };
const FREE = { id: 'free', headers: { White: 'White', Black: 'Black' }, sans: [], clocks: null, startFen: null, myColor: null, analysis: null, ai: {} };
const title = g => esc(g.headers.White || '?') + ' vs ' + esc(g.headers.Black || '?');
const profile = () => { if (S.profVer !== S.ver) { S.profile = C.buildProfile(S.games); S.profVer = S.ver; } return S.profile; };
const fullAnalysed = g => g.analysis && g.analysis.plies.length > 0 && g.analysis.plies.every(Boolean);
const pct = x => Math.round(x * 100) + '%';
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 3500); }

/* ================= glyphs / board helpers ================= */
const GL = { k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟' };
function placement(fen) {
  const map = {};
  fen.split(' ')[0].split('/').forEach((row, ri) => { let f = 0; for (const ch of row) { if (/\d/.test(ch)) f += +ch; else { map['abcdefgh'[f] + (8 - ri)] = ch; f++; } } });
  return map;
}
function curFen() { const d = C.derive(S.cur); return S.explore ? S.explore.fen() : d.fens[Math.min(S.ply, d.fens.length - 1)]; }
function storedA() { const g = S.cur; return g.analysis && !S.explore ? g.analysis.plies[S.ply] : null; }

/* ================= views ================= */
const VIEWS = {}; const POST = {};

VIEWS.home = () => {
  const P = profile(), n = S.games.length, an = S.games.filter(fullAnalysed).length, pend = n - an;
  let next;
  if (!n) next = 'Import your first game (PGN, file, or Lichess/Chess.com username).';
  else if (pend) next = pend + ' game' + (pend > 1 ? 's are' : ' is') + ' not fully analysed yet. Open <a href="#library">Games</a> and tap "Analyze all pending".';
  else if (!S.games.some(g => g.myColor)) next = 'Set your player name(s) in Settings so the app knows which side is you.';
  else next = 'Everything is analysed. Open the Weakness report and the Lessons it recommends.';
  let top = '';
  if (P.games) {
    const cats = Object.entries(P.cat).sort((a, b) => (b[1].serious * 2 + b[1].n) - (a[1].serious * 2 + a[1].n)).filter(c => c[1].n);
    if (cats.length) top = `<div class="card"><h3>Your most frequent weakness so far</h3><p><b>${esc(C.CAT[cats[0][0]])}</b> - ${cats[0][1].n} times (${cats[0][1].serious} serious) in ${P.games} analysed games.</p><a class="btn" href="#report">Open full report</a></div>`;
  }
  return `
  <div class="grid2">
    <div class="stat"><b>${n}</b><span>games</span></div><div class="stat"><b>${an}</b><span>analysed</span></div>
    <div class="stat"><b>${P.acpl == null ? '-' : Math.round(P.acpl)}</b><span>avg cp loss</span></div><div class="stat"><b>${P.errRate == null ? '-' : pct(P.errRate)}</b><span>moves 5%+ off</span></div>
  </div>
  <div class="card"><h3>Next step</h3><p>${next}</p></div>
  ${top}
  <div class="card"><h3>Quick actions</h3><div class="row"><a class="btn pri" href="#import">Import game</a><button class="btn" data-act="free">Free analysis board</button></div></div>
  <div class="card"><h3>Engine</h3><p id="engstat">${esc(ENG.status)}${ENG.idName ? ' · ' + esc(ENG.idName) : ''}</p><button class="btn" data-act="prep">Load engine now (caches it for offline)</button></div>
  <div class="card sm mut"><b>What is real here:</b> every number comes from Stockfish running on this phone. The weakness profile is plain statistics recomputed from your analysed games each time. It is not machine learning.</div>`;
};

VIEWS.import = () => `
  <div class="card"><h3>Paste PGN</h3>
    <textarea id="pgn" rows="7" placeholder="Paste one or many games in PGN format"></textarea>
    <div class="row"><button class="btn pri" data-act="imp-paste">Import pasted PGN</button></div></div>
  <div class="card"><h3>From a file</h3><p class="mut sm">Pick a .pgn or .txt file from your phone.</p>
    <input type="file" id="pgnfile" accept=".pgn,.txt,text/plain,application/x-chess-pgn" multiple></div>
  <div class="card"><h3>From Lichess / Chess.com</h3>
    <input id="uname" type="text" placeholder="username" value="${esc((set.names || '').split(',')[0].trim())}" autocapitalize="off" autocomplete="off">
    <div class="row"><select id="ucount"><option>10</option><option selected>25</option><option>50</option><option>100</option></select>
    <button class="btn" data-act="imp-li">Lichess</button><button class="btn" data-act="imp-cc">Chess.com</button></div>
    <p class="mut sm">Needs internet. Both public APIs are written to spec but not yet tested against the live servers - tell me if one fails and what message you see.</p></div>
  <div class="card ${S.imp ? '' : 'hide'}" id="impres">${S.imp}</div>`;

VIEWS.library = () => {
  if (!S.games.length) return '<div class="card">No games yet. <a href="#import">Import some</a>.</div>';
  const list = [...S.games].sort((a, b) => b.importedAt - a.importedAt);
  const pend = S.games.filter(g => !fullAnalysed(g)).length;
  return `<div class="row between"><b>${S.games.length} games</b>${pend ? `<button class="btn pri" data-act="an-all">Analyze all pending (${pend})</button>` : ''}</div>` + list.map(g => {
    const d = C.derive(g); const mine = d.moves.filter(m => m.cls && (!g.myColor || m.color === g.myColor));
    const tot = g.sans.length + 1, done = g.analysis ? g.analysis.plies.filter(Boolean).length : 0;
    const acpl = mine.length ? Math.round(mine.reduce((s, m) => s + m.cpl, 0) / mine.length) : null;
    const st = fullAnalysed(g) ? `<span class="chip ok">analysed · ${acpl == null ? '' : acpl + ' cp loss'}</span>` : done ? `<span class="chip warn">partial ${Math.round(100 * done / tot)}%</span>` : '<span class="chip">not analysed</span>';
    return `<div class="card row between"><a class="grow" href="#board/${g.id}"><b>${title(g)}</b><div class="mut sm">${esc((g.headers.Date || '').replace(/\?/g, '') || '')} · ${esc(g.headers.Result || '')} · ${esc(d.opening)} · ${g.myColor ? 'you: ' + (g.myColor === 'w' ? 'White' : 'Black') : 'side unknown'}</div>${st}</a><button class="btn sm" data-act="del" data-id="${g.id}" aria-label="Delete">🗑</button></div>`;
  }).join('');
};

VIEWS.board = () => {
  if (!S.cur) return '<div class="card">No game open. Pick one in <a href="#library">Games</a> or use the Free board on Home.</div>';
  const T = (k, l) => `<button class="${S.tab === k ? 'on' : ''}" data-act="tab" data-t="${k}">${l}</button>`;
  return `<div class="fz"><div class="fzl">
  <div id="bhdr" class="gh"></div>
  <div id="ptop" class="plr"></div>
  <div class="brow"><div class="evv"><div id="evfill"></div></div>
   <div class="frame"><div class="bwrap" style="position:relative;width:var(--bs,340px);height:var(--bs,340px)"><div id="bd" class="board" style="display:grid;grid-template-columns:repeat(8,minmax(0,1fr));grid-template-rows:repeat(8,minmax(0,1fr));width:100%;height:100%"></div><svg id="arrows" viewBox="0 0 8 8" style="position:absolute;left:0;top:0;width:100%;height:100%;pointer-events:none;z-index:3"></svg></div>
   <div class="ranks" id="ranks"></div><div class="files" id="files"></div><i class="knob w bot" id="knob"></i></div></div>
  <div id="pbot" class="plr"></div>
  <div class="ctl"><button data-act="first" aria-label="Start">⏮</button><button data-act="prev" aria-label="Back">◀</button><button data-act="next" aria-label="Forward">▶</button><button data-act="last" aria-label="End">⏭</button><button data-act="flip" aria-label="Flip board">⇅</button><button id="barrow" data-act="arrows" aria-label="Arrows">➚</button><button id="beng" data-act="eng" aria-label="Engine">⚙</button></div>
  <div id="cap" class="cap"></div>
  <div id="exban"></div>
  </div><div class="fzr">
  <div class="panel"><div class="ph"><span class="grow" id="engt">Engine</span><span class="evn" id="evtxt">-</span><button data-act="eng" id="engbtn">Analyze</button></div><div id="lines"></div><div id="legend" class="sm mut" style="margin-top:8px"></div></div>
  <div class="tabs">${T('notation', 'Notation')}${T('explain', 'Explain')}${T('graph', 'Profile')}${T('facts', 'Facts')}</div>
  <div id="tabc" class="panel tabc"></div></div></div>`;
};
POST.board = () => updateBoard();

function reportSections() {
  const P = profile();
  if (!P.games) return null; return P;
}
VIEWS.report = () => {
  const P = reportSections();
  if (!P) return `<div class="card"><h3>Personal weakness report</h3><p>Nothing to report yet. The report needs games where the app knows which side is you (<a href="#settings">Settings</a>) and which are analysed with the engine (<a href="#library">Games</a>).</p></div>`;
  const link = e => `<a href="#board/${e.gid}/${e.ply}">${Math.ceil(e.ply / 2)}${(e.ply % 2) ? '.' : '…'}${esc(e.san || '')}</a>`;
  const gameOf = id => S.gmap[id];
  const exLink = e => { const g = gameOf(e.gid); const m = g ? C.derive(g).moves[e.ply - 1] : null; return link({ gid: e.gid, ply: e.ply, san: m ? m.san : '' }); };
  const over = P.errRate || 0;
  let h = `<div class="card"><h3>Summary</h3><p>${P.games} analysed games · ${P.moves} of your moves · average centipawn loss <b>${Math.round(P.acpl)}</b> · ${pct(over)} of moves lose 5%+ win-chance (inaccuracy or worse).</p>
  <p class="mut sm">${P.games < 10 ? '⚠ Under 10 games: patterns are noisy. Import more games before trusting rankings.' : ''}</p>
  <details><summary class="mut sm">How is this profile updated?</summary><p class="sm">Each time you open this page the app re-reads every analysed game stored on this phone, takes your moves, and counts them. Labels (tactical, positional…) are rule-based heuristics applied to Stockfish's output. Nothing is "learned" by an AI model; adding games or re-analysing simply changes the counts.</p></details></div>`;
  const cats = Object.entries(P.cat).filter(c => c[1].n).sort((a, b) => (b[1].serious * 2 + b[1].n) - (a[1].serious * 2 + a[1].n));
  h += `<div class="card"><h3>Recurring weaknesses</h3>` + (cats.length ? cats.map(([k, v]) => `<details><summary><b>${esc(C.CAT[k])}</b> · ${v.n} (${v.serious} serious) · ${(100 * v.n / P.moves).toFixed(1)} per 100 moves</summary><div class="sm">Biggest examples: ${v.ex.slice(0, 5).map(exLink).join(' · ')}</div></details>`).join('') : '<p>No errors found yet.</p>') + '</div>';
  const phn = { opening: 'Opening (moves 1-10)', middlegame: 'Middlegame', endgame: 'Endgame' };
  h += `<div class="card"><h3>By phase</h3><table>${'<tr><th></th><th>moves</th><th>avg cp loss</th><th>inacc</th><th>mist</th><th>blund</th></tr>'}` +
    Object.entries(P.phase).map(([k, v]) => `<tr><td>${phn[k]}</td><td>${v.moves}</td><td>${v.moves ? Math.round(v.cpl / v.moves) : '-'}</td><td>${v.inacc}</td><td>${v.mist}</td><td>${v.blund}</td></tr>`).join('') + '</table></div>';
  // repeats
  let rep = '';
  if (P.repeats.length) rep += '<p><b>Same position, same move, more than once:</b></p>' + P.repeats.map(r => `<p class="sm">${esc(r.san)} played ${r.n}× in the same position: ${r.ex.slice(0, 4).map(exLink).join(' · ')}</p>`).join('');
  if (P.patternList.length) rep += '<p><b>Repeating patterns (3+ times):</b></p>' + P.patternList.map(q => `<p class="sm">${esc(C.CAT[q.cat])} with your <b>${q.piece}</b> in the ${q.phase}: ${q.n}× (${q.ex.slice(0, 3).map(exLink).join(' · ')})</p>`).join('');
  h += `<div class="card"><h3>Mistakes that repeat</h3>${rep || '<p class="sm">No repeats found in the current games.</p>'}</div>`;
  // openings
  const ops = Object.entries(P.openings).map(([k, v]) => ({ k, ...v })).sort((a, b) => (b.errs / b.games) - (a.errs / a.games));
  h += `<div class="card"><h3>Openings</h3><table><tr><th></th><th>games</th><th>score</th><th>opening errors/game</th></tr>${ops.map(o => `<tr><td>${esc(o.k)}</td><td>${o.games}</td><td>${o.score}/${o.games}</td><td>${(o.errs / o.games).toFixed(1)}</td></tr>`).join('')}</table><p class="mut sm">Opening errors = moves 1-10 that lose 5%+ win-chance by engine evaluation.</p></div>`;
  // strengths
  const st = [];
  for (const [k, v] of Object.entries(P.phase)) if (v.moves >= 20) { const r = (v.inacc + v.mist + v.blund) / v.moves; if (r < over * 0.85) st.push(`${phn[k]}: ${pct(r)} of moves are inaccuracies or worse, versus ${pct(over)} overall.`); }
  if (P.color.w.n >= 30 && P.color.b.n >= 30) { const a = P.color.w.cpl / P.color.w.n, b = P.color.b.cpl / P.color.b.n; if (Math.abs(a - b) > 8) st.push(`You play more accurately with ${a < b ? 'White' : 'Black'} (avg loss ${Math.round(Math.min(a, b))} vs ${Math.round(Math.max(a, b))} cp).`); }
  const bo = ops.filter(o => o.games >= 2).sort((a, b) => (a.errs / a.games) - (b.errs / b.games))[0]; if (bo) st.push(`Fewest opening errors: ${esc(bo.k)} (${(bo.errs / bo.games).toFixed(1)} per game, ${bo.games} games).`);
  const bestPct = P.cls.best / P.moves; st.push(`You matched the engine's first choice on ${pct(bestPct)} of moves.`);
  h += `<div class="card"><h3>Strongest areas</h3>${st.map(s => `<p class="sm">• ${s}</p>`).join('')}</div>`;
  if (P.time) {
    const T = P.time;
    h += `<div class="card"><h3>Time management</h3><p class="sm">Average ${Math.round(T.spentSum / T.spentN)}s per move. ${T.lowTimeMoves} moves played with ≤30s left, ${T.lowTimeErr} of your errors came in low time. ${T.rushedErr} serious errors were played within 2 seconds.</p></div>`;
  } else h += '<div class="card sm mut"><h3>Time management</h3>No clock data found in your games (import PGNs that include clock comments, e.g. from Lichess or Chess.com).</div>';
  // study
  const rec = {}; const add = (id, w, why) => { const r = rec[id] || (rec[id] = { w: 0, why: [] }); r.w += w; r.why.push(why); };
  for (const [k, v] of Object.entries(P.cat)) if (v.n) for (const id of CAT_LESSONS[k]) add(id, v.serious * 2 + v.n, C.CAT[k] + ' ×' + v.n);
  for (const [k, v] of Object.entries(P.phase)) if (v.moves >= 15) { const e = v.inacc + v.mist * 2 + v.blund * 2; const rate = (v.inacc + v.mist + v.blund) / v.moves; if (rate >= over) for (const id of PHASE_LESSONS[k]) add(id, e, k + ' errors'); }
  if (P.time && (P.time.rushedErr >= 3 || P.time.lowTimeErr >= 3)) add('time', P.time.rushedErr * 2 + P.time.lowTimeErr, 'errors when rushed / low on time');
  const recs = Object.entries(rec).sort((a, b) => b[1].w - a[1].w).slice(0, 4);
  h += `<div class="card"><h3>Concepts to study next</h3>${recs.map(([id, r]) => `<p><a href="#lessons/${id}"><b>${esc(LESSON_BY_ID[id].title)}</b></a><br><span class="mut sm">Because of: ${esc([...new Set(r.why)].slice(0, 3).join('; '))}</span></p>`).join('') || '<p class="sm">No clear weaknesses yet.</p>'}</div>`;
  // progress
  const pr = P.progress;
  let chart = '';
  if (pr.length >= 2) {
    const ys = pr.map(p => p.acpl), mx = Math.max(...ys), mn = Math.min(...ys), rg = (mx - mn) || 1;
    const pts = pr.map((p, i) => (i / (pr.length - 1) * 290 + 5).toFixed(1) + ',' + (55 - (p.acpl - mn) / rg * 50).toFixed(1)).join(' ');
    chart = `<svg viewBox="0 0 300 60" class="spark"><polyline points="${pts}" fill="none" stroke="var(--acc)" stroke-width="2"/></svg><p class="mut sm">Average centipawn loss per game, oldest → newest (lower is better). Range ${Math.round(mn)}-${Math.round(mx)}.</p>`;
    if (pr.length >= 10) { const a = pr.slice(-5).reduce((s, p) => s + p.acpl, 0) / 5, b = pr.slice(-10, -5).reduce((s, p) => s + p.acpl, 0) / 5; chart += `<p class="sm">Last 5 games: ${Math.round(a)} cp loss vs ${Math.round(b)} in the 5 before (${a < b ? 'improving' : 'worse'}; noisy with few games).</p>`; }
  } else chart = '<p class="sm">Needs at least 2 analysed games.</p>';
  h += `<div class="card"><h3>Progress over time</h3>${chart}</div>`;
  h += `<div class="card"><h3>Your biggest swings</h3>${P.worst.map(w => `<p class="sm">${exLink(w)} · −${Math.round(w.loss)}% win chance · ${esc(C.CAT[w.cat])}</p>`).join('')}</div>`;
  return h;
};

VIEWS.lessons = () => {
  const P = profile(); const open = (location.hash.split('/')[1]) || '';
  const hot = new Set(); if (P.games) { for (const [k, v] of Object.entries(P.cat)) if (v.n >= 2) CAT_LESSONS[k].forEach(i => hot.add(i)); }
  return `<div class="card sm mut">Static study notes written by hand. The ★ marks lessons matching weaknesses found in your analysed games.</div>` + LESSONS.map(l => `
  <details class="card" ${open === l.id ? 'open' : ''}><summary><b>${hot.has(l.id) ? '★ ' : ''}${esc(l.title)}</b> <span class="chip">${esc(l.cat)}</span></summary>
  <p>${esc(l.idea)}</p><p><b>Ask yourself:</b></p><ul>${l.ask.map(a => `<li>${esc(a)}</li>`).join('')}</ul><p><b>Common pitfalls:</b></p><ul>${l.pitfalls.map(a => `<li>${esc(a)}</li>`).join('')}</ul></details>`).join('');
};

VIEWS.settings = () => `
  <div class="card"><h3>Appearance</h3><label>Theme <select id="s-theme"><option value="light" ${set.theme !== 'dark' ? 'selected' : ''}>Light (ChessBase style)</option><option value="dark" ${set.theme === 'dark' ? 'selected' : ''}>Dark</option></select></label><p class="sm mut">Build ${BUILD}</p></div>
  <div class="card"><h3>Who are you?</h3><p class="sm mut">Your usernames exactly as they appear in the PGN (comma-separated). Used to know which side is yours.</p>
    <input id="s-names" type="text" value="${esc(set.names)}" autocapitalize="off" placeholder="e.g. MyLichessName, MyChessComName"></div>
  <div class="card"><h3>Engine</h3>
    <label>Analysis depth <select id="s-depth">${[10, 12, 14, 16].map(d => `<option ${+set.depth === d ? 'selected' : ''}>${d}</option>`).join('')}</select></label>
    <label>Hash memory <select id="s-hash">${[8, 16, 32].map(d => `<option ${+set.hash === d ? 'selected' : ''}>${d}</option>`).join('')}</select> MB (applies after restarting the app)</label>
    <label>Engine arrows on board <select id="s-arrows">${[1, 2, 3].map(d => `<option ${+set.arrowN === d ? 'selected' : ''}>${d}</option>`).join('')}</select> best moves</label>
    <p class="sm mut">Depth 12 ≈ a few seconds per position on a phone. Higher = slower and more accurate.</p>
    <button class="btn" data-act="test">Test the engine</button><p id="testres" class="sm"></p></div>
  <div class="card"><h3>AI explanations (optional)</h3>
    <p class="sm mut">Needs your own Cloudflare Worker (see the setup steps I give you). The AI key never goes in this app: only the Worker's public URL and a password you choose.</p>
    <input id="s-url" type="url" placeholder="https://something.workers.dev" value="${esc(set.workerUrl)}">
    <input id="s-token" type="password" placeholder="App password (same as APP_TOKEN in the Worker)" value="${esc(set.token)}"></div>
  <button class="btn pri wide" data-act="save">Save settings</button>
  <div class="card"><h3>Backup</h3><p class="sm mut">Data lives only in this browser. If you clear Chrome's site data you lose it, so export sometimes.</p>
    <div class="row"><button class="btn" data-act="export">Export backup</button><label class="btn">Restore<input type="file" id="restore" accept=".json,application/json" hidden></label></div>
    <button class="btn danger" data-act="wipe">Delete all my data</button><p id="storinfo" class="sm mut"></p></div>
  <div class="card sm"><h3>Honest feature status</h3>
    <p><b>Working (logic checked, not yet run on your phone):</b> PGN parsing, board, Stockfish analysis, move classification, mistake labels, library, weakness report, offline use, backup.</p>
    <p><b>Needs your setup:</b> AI explanations (Cloudflare Worker + Anthropic key).</p>
    <p><b>Not built:</b> opening book explorer, puzzles, spaced repetition drills, evaluation of non-standard variants.</p></div>`;
POST.settings = async () => { try { const e = await navigator.storage.estimate(); $('#storinfo').textContent = 'Storage used: ' + Math.round(e.usage / 1048576) + ' MB of ' + Math.round(e.quota / 1048576) + ' MB available.'; } catch (e) { } };

/* ================= board rendering ================= */
const ui = { engine() { const e = $('#engstat'); if (e) e.textContent = ENG.status + (ENG.idName ? ' · ' + ENG.idName : ''); } };
let lastLive = 0;

function legalTargets(fen, sq) { try { return new Chess(fen).moves({ square: sq, verbose: true }).map(m => m.to); } catch (e) { return []; } }

const FIG = { K: '♔', Q: '♕', R: '♖', B: '♗', N: '♘' };
const figLine = t => String(t).replace(/\b([KQRBN])(?=[a-h1-8x])/g, (m, c) => FIG[c] + '\uFE0E');
const SYM = { inaccuracy: '?!', mistake: '?', blunder: '??' };
const fmtClk = x => { x = Math.max(0, Math.round(x)); const h = Math.floor(x / 3600), m = Math.floor(x % 3600 / 60), q = x % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(q).padStart(2, '0'); };
function clockAt(g, d, color, ply) {
  if (!g.clocks) return '';
  for (let i = ply - 1; i >= 0; i--) if (d.moves[i].color === color && g.clocks[i] != null) return fmtClk(g.clocks[i]);
  const m = /^(\d+)/.exec(g.headers.TimeControl || ''); return m ? fmtClk(+m[1]) : '';
}
function sqXY(sq) { const fi = 'abcdefgh'.indexOf(sq[0]), rk = +sq[1]; return [(S.flip ? 7 - fi : fi) + .5, (S.flip ? rk - 1 : 8 - rk) + .5]; }
function arrowSvg(list) {
  let out = '';
  for (const a of list) {
    const [x1, y1] = sqXY(a.u.slice(0, 2)), [x2, y2] = sqXY(a.u.slice(2, 4)); const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy); if (!L) continue;
    const ux = dx / L, uy = dy / L, px = -uy, py = ux, hl = .5 * a.k + .06, hw = .3 * a.k, sw = .2 * a.k;
    const tx = x2 - ux * .08, ty = y2 - uy * .08, bx = tx - ux * hl, by = ty - uy * hl;
    out += `<g opacity="${a.op}" fill="${a.c}" stroke="${a.c}"><line x1="${x1}" y1="${y1}" x2="${bx}" y2="${by}" stroke-width="${sw}" stroke-linecap="round"/><polygon stroke-width="0" points="${tx},${ty} ${bx + px * hw},${by + py * hw} ${bx - px * hw},${by - py * hw}"/></g>`;
  }
  return out;
}
const ACOL = ['#d64545', '#e8913a', '#4a8fc7'], AK = [1, .82, .66], AOP = [.78, .72, .66], APLAYED = '#7b4fc4';

function plrHtml(g, d, color, ply, fen) {
  const nm = g.headers[color === 'w' ? 'White' : 'Black'] || (color === 'w' ? 'White' : 'Black'), elo = g.headers[color === 'w' ? 'WhiteElo' : 'BlackElo'];
  const turn = fen.split(' ')[1] === color; const ck = g.id === 'free' ? '' : clockAt(g, d, color, ply);
  return `<span class="pc ${color}"></span><span class="nm"><b>${esc(nm)}</b>${elo && elo !== '?' ? ' <span class="mut">(' + esc(elo) + ')</span>' : ''}${g.myColor === color ? ' <span class="chip ok">you</span>' : ''}</span>${ck ? `<span class="clk ${turn ? 'act' : ''}">${ck}</span>` : ''}`;
}
function notationHtml(g, d) {
  const n = d.moves.length, off = n && d.moves[0].color === 'b' ? 1 : 0;
  const cell = i => { if (i < 0 || i >= n) return '<span></span>'; const m = d.moves[i]; const sy = SYM[m.cls];
    return `<button class="mv ${i + 1 === S.ply && !S.explore ? 'cur' : ''} ${g.myColor === m.color ? 'mine' : ''}" data-act="ply" data-p="${i + 1}">${esc(figLine(m.san))}${sy ? `<em class="t-${m.cls}">${sy}</em>` : ''}</button>`; };
  let rows = ''; for (let r = 0; r * 2 - off < n; r++) rows += `<span class="mn">${r + 1}.</span>${cell(r * 2 - off)}${cell(r * 2 - off + 1)}`;
  return `<div class="row between sm"><span class="mut">${esc(d.opening)}</span><span><button class="btn sm" data-act="mprev">◀ mistake</button> <button class="btn sm" data-act="mnext">mistake ▶</button></span></div><div class="nl" id="nl" style="margin-top:6px">${rows || '<span class="sm" style="grid-column:1/4;padding:8px">No moves.</span>'}</div>`;
}
function explainHtml(g, d) {
  if (S.explore) return `<b>Exploring a side line</b><p class="sm">${esc(figLine(S.exSans.join(' ')))}</p><button class="btn sm" data-act="back">Back to game</button>`;
  if (S.ply === 0 || !d.moves[S.ply - 1]) return '<p class="sm mut">Step through the game with ▶, or tap a piece then a square to try your own move.</p>';
  const m = d.moves[S.ply - 1], e = C.explain(g, S.ply);
  let ex = `<div class="row between"><b>${Math.ceil(S.ply / 2)}${m.color === 'w' ? '.' : '…'} ${esc(figLine(m.san))}</b>${m.cls ? `<span class="badge c-${m.cls}">${C.CLS_LABEL[m.cls]}</span>` : ''}</div>`;
  ex += e.lines.map(t => `<p class="sm">${esc(t)}</p>`).join('');
  if (e.pv) ex += `<p class="sm mut">Engine line: ${esc(figLine(e.pv))}</p>`;
  if (e.ok && ['inaccuracy', 'mistake', 'blunder'].includes(m.cls)) ex += `<button class="btn sm" data-act="better">Show the better move on the board</button>`;
  if (e.ok) {
    const ai = g.ai && g.ai[S.ply];
    if (ai) ex += `<div class="ai"><b>AI explanation</b><p class="sm">${esc(ai).replace(/\n/g, '<br>')}</p></div>`;
    else if (set.workerUrl) ex += `<p><button class="btn sm" data-act="ai" ${S.aiBusy ? 'disabled' : ''}>${S.aiBusy ? 'Asking AI…' : '✨ Explain with AI'}</button></p>` + (S.aiErr ? `<p class="sm bad">${esc(S.aiErr)}</p>` : '');
    else ex += '<p class="sm mut">AI explanations are off (set a Worker URL in Settings). The text above is rule-based from engine data.</p>';
  }
  return ex;
}
function graphHtml(g, d) {
  const A = g.analysis ? g.analysis.plies : [], n = d.fens.length, w = 300 / Math.max(n, 1); let bars = '';
  A.forEach((x, i) => { if (!x) return; const wp = C.winPct(C.cpEq(x)), h = Math.abs(wp - 50) / 50 * 36, up = wp >= 50; bars += `<rect x="${(i * w).toFixed(2)}" y="${up ? 40 - h : 40}" width="${(w * .85).toFixed(2)}" height="${h.toFixed(2)}" fill="${up ? '#eef1f5' : '#5a6880'}"/>`; });
  let h = `<svg id="graph" viewBox="0 0 300 80" preserveAspectRatio="none"><rect width="300" height="80" fill="#10151c"/>${bars}<line x1="0" y1="40" x2="300" y2="40" stroke="#3a4658" stroke-width=".6"/><rect x="${S.ply * w}" y="0" width="${Math.max(w, 1)}" height="80" fill="none" stroke="#ffb300" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
  if (!g.analysis) return h + '<p class="sm mut">Analyze the game to see the evaluation profile (white bars = White better, grey = Black better). Tap to jump.</p>';
  const row = c => { const ms = d.moves.filter(m => m.color === c && m.cls); if (!ms.length) return '<td>-</td><td>-</td><td>-</td><td>-</td>'; const k = x => ms.filter(m => m.cls === x).length; return `<td>${Math.round(ms.reduce((s2, m) => s2 + m.cpl, 0) / ms.length)}</td><td>${k('inaccuracy')}</td><td>${k('mistake')}</td><td>${k('blunder')}</td>`; };
  return h + `<table><tr><th></th><th>avg loss</th><th>?!</th><th>?</th><th>??</th></tr><tr><td>White</td>${row('w')}</tr><tr><td>Black</td>${row('b')}</tr></table><p class="sm mut">Tap the profile to jump to a move.</p>`;
}
function factsHtml(fen) {
  try {
    const F = C.features(fen); const row = (k, f) => `<tr><td>${k}</td><td>${f(F.w)}</td><td>${f(F.b)}</td></tr>`;
    return `<table><tr><th></th><th>White</th><th>Black</th></tr>${row('Material', x => x === F.w ? F.mat.w : F.mat.b)}${row('Bishop pair', x => x.bishopPair ? 'yes' : 'no')}${row('Doubled / isolated', x => x.doubled + ' / ' + x.isolated)}${row('Passed pawns', x => x.passed)}${row('Rooks open / semi', x => x.rookOpen + ' / ' + x.rookSemi)}${row('King', x => x.kingPos + ', shield ' + x.shield)}</table><p class="sm mut">Computed from the board position, not by AI.</p>`;
  } catch (e) { return ''; }
}

function updateBoard() {
  if (S.view !== 'board' || !S.cur || !$('#bd')) return;
  const g = S.cur, d = C.derive(g), fen = curFen(), pl = placement(fen);
  const a = storedA(), live = S.live && S.live.fen === fen ? S.live : null;
  const lines = live && live.lines.length ? live.lines : (a && a.lines && a.lines.length ? a.lines : []);
  const bestU = lines[0] && lines[0].pv ? lines[0].pv[0] : null;
  let lm = null; if (S.explore) lm = S.exLast; else if (S.ply > 0 && d.moves[S.ply - 1]) lm = { from: d.moves[S.ply - 1].from, to: d.moves[S.ply - 1].to };
  const tg = S.sel ? legalTargets(fen, S.sel) : [];
  // header
  const mc = g.id !== 'free' && !g.myColor ? `<div class="row" style="justify-content:center">I played: <button class="btn sm" data-act="setcolor" data-c="w">White</button><button class="btn sm" data-act="setcolor" data-c="b">Black</button></div>` : '';
  const jb = S.job || g.id === 'free' ? '' : `<div class="row" style="justify-content:center"><button class="btn sm pri" data-act="an-one">${fullAnalysed(g) ? 'Re-analyze game' : (g.analysis ? 'Continue analysis' : 'Analyze game with engine')}</button></div>`;
  $('#bhdr').innerHTML = g.id === 'free' ? '<div class="gt">Free analysis board</div><div class="gs">tap a piece, then a square</div>' : `<div class="gt">${title(g)}</div><div class="gs">${esc(g.headers.Result || '')} · ${esc((g.headers.Date || '').replace(/\?/g, ''))} · ${esc(d.opening)}</div>${jb}${mc}`;
  // players, eval bar
  const top = S.flip ? 'w' : 'b', bot = S.flip ? 'b' : 'w';
  $('#ptop').innerHTML = plrHtml(g, d, top, S.ply, fen); $('#pbot').innerHTML = plrHtml(g, d, bot, S.ply, fen);
  const ev = lines[0] && lines[0].pv ? lines[0] : a; const wp = ev ? C.winPct(C.cpEq(ev)) : 50;
  const f = $('#evfill'); f.style.height = wp + '%'; f.style.top = S.flip ? '0' : 'auto'; f.style.bottom = S.flip ? 'auto' : '0';
  const et = $('#evtxt'); et.textContent = ev ? C.fmtEval(ev) : '-';
  // squares
  let html = '';
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) {
    const rr = S.flip ? 7 - r : r, ff = S.flip ? 7 - c : c, sq = 'abcdefgh'[ff] + (8 - rr);
    const dark = (ff + (8 - rr)) % 2 === 1; const ch = pl[sq];
    let cl = 'sq ' + (dark ? 'dk' : 'lt'); if (lm && (lm.from === sq || lm.to === sq)) cl += ' lm'; if (S.sel === sq) cl += ' sel'; if (tg.includes(sq)) cl += ' tg';
    const piece = ch ? `<i class="p ${ch === ch.toUpperCase() ? 'w' : 'b'}">${GL[ch.toLowerCase()]}\uFE0E</i>` : '';
    html += `<div class="${cl}" data-sq="${sq}">${piece}</div>`;
  }
  $('#bd').innerHTML = html;
  let rk = '', fl = ''; for (let i = 0; i < 8; i++) { rk += `<span>${S.flip ? i + 1 : 8 - i}</span>`; fl += `<span>${'abcdefgh'[S.flip ? 7 - i : i]}</span>`; }
  $('#ranks').innerHTML = rk; $('#files').innerHTML = fl;
  const wtm = fen.split(' ')[1] === 'w'; $('#knob').className = 'knob ' + (wtm ? 'w' : 'b') + ' ' + ((wtm === !S.flip) ? 'bot' : 'top');
  // caption under the board (like the reference): current move + verdict
  const cm = !S.explore && S.ply > 0 ? d.moves[S.ply - 1] : null;
  $('#cap').innerHTML = S.explore ? 'You are trying your own moves. Press ◀ to take back, or "Back to game".' : cm ? `${Math.ceil(S.ply / 2)}${cm.color === 'w' ? '.' : '…'} ${esc(figLine(cm.san))}${cm.cls ? ' - ' + C.CLS_LABEL[cm.cls] : ''}${ev ? ' · eval ' + C.fmtEval(ev) : ''}` : (g.id === 'free' ? 'Tap a piece, then a square, to play a move.' : 'Start position. Press ▶ to play through the game.');
  // ARROWS: engine candidate moves (+ the move actually played, in red, if it was an error)
  const ar = [];
  if (S.arrows) {
    const N = Math.max(1, Math.min(3, +set.arrowN || 3));
    lines.slice(0, N).forEach((l, i) => { if (l.pv && l.pv[0]) ar.push({ u: l.pv[0], c: ACOL[i], k: AK[i], op: AOP[i] }); });
    const nx = !S.explore && d.moves[S.ply];
    if (nx && ['inaccuracy', 'mistake', 'blunder'].includes(nx.cls)) ar.unshift({ u: nx.uci, c: APLAYED, k: .9, op: .8 });
  }
  $('#arrows').innerHTML = arrowSvg(ar);
  $('#barrow').classList.toggle('on', S.arrows); $('#beng').classList.toggle('on', S.auto || !!(S.live && S.live.running));
  // engine panel
  const running = S.live && S.live.running; const dep = lines[0] && lines[0].depth ? lines[0].depth : (a && g.analysis ? g.analysis.depth : 0);
  $('#engt').textContent = 'Stockfish' + (ENG.idName ? ' ' + ENG.idName.replace(/^Stockfish\s*/i, '').split(' ')[0] : '') + (running ? ' · thinking…' : '');
  const eb = $('#engbtn'); eb.textContent = running ? 'Stop' : (live ? 'Re-analyze' : 'Analyze'); eb.disabled = !!S.job;
  $('#lines').innerHTML = lines.map((l, i) => `<div class="el"><i class="sw" style="background:${ACOL[i]}"></i><b class="ev">${C.fmtEval(l)}</b><span class="dp">d${l.depth || dep}</span><span class="ln">${esc(figLine(C.fmtLine(fen, l.pv, 8)))}</span></div>`).join('') || '<p class="sm mut">No engine lines yet. Tap Analyze (or analyze the whole game in the Games list).</p>';
  $('#legend').innerHTML = S.arrows ? '<span style="color:#d64545">■</span> engine best <span style="color:#e8913a">■</span> 2nd <span style="color:#4a8fc7">■</span> 3rd <span style="color:#7b4fc4">■</span> the move you played (if it was an error)' : 'Arrows are off (➚ button).';
  $('#exban').innerHTML = S.explore ? `<div class="ex">Side line: ${esc(figLine(S.exSans.join(' ')))} <button class="btn sm" data-act="back">Back to game</button></div>` : '';
  // tabs
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.t === S.tab));
  $('#tabc').innerHTML = S.tab === 'notation' ? notationHtml(g, d) : S.tab === 'explain' ? explainHtml(g, d) : S.tab === 'graph' ? graphHtml(g, d) : factsHtml(fen);
  const nl = $('#nl'); if (nl) { const cur = nl.querySelector('.cur'); if (cur) nl.scrollTop = cur.offsetTop - nl.clientHeight / 2; }
}

/* ================= board interaction ================= */
function stopLive() { S.liveTok++; if (S.live && S.live.running) ENG.stop(); S.live = null; }
function maybeAuto() { if (S.auto && !S.job && S.cur && (S.explore || !storedA())) liveAnalyze(); }
function setPly(p) { stopLive(); const d = C.derive(S.cur); S.explore = null; S.exSans = []; S.ply = Math.max(0, Math.min(d.moves.length, p)); S.sel = null; updateBoard(); maybeAuto(); }
function onSquare(sq) {
  const fen = curFen(), pl = placement(fen), turn = fen.split(' ')[1]; const own = ch => ch && ((ch === ch.toUpperCase() ? 'w' : 'b') === turn);
  if (S.sel) {
    if (S.sel === sq) S.sel = null;
    else if (!tryMove(S.sel, sq)) S.sel = own(pl[sq]) ? sq : null; else S.sel = null;
  } else if (own(pl[sq])) S.sel = sq;
  updateBoard(); maybeAuto();
}
function tryMove(from, to) {
  const d = C.derive(S.cur); const base = S.explore || new Chess(curFen()); let m;
  try { m = base.move({ from, to, promotion: 'q' }); } catch (e) { return false; }
  if (!m) return false;
  stopLive();
  const uci = m.from + m.to + (m.promotion || '');
  if (!S.explore && d.moves[S.ply] && d.moves[S.ply].uci === uci) { S.ply++; return true; }
  if (!S.explore) S.exSans = [];
  S.explore = base; S.exSans.push(m.san); S.exLast = { from: m.from, to: m.to };
  return true;
}
function mistakeNav(dir) {
  const d = C.derive(S.cur); const g = S.cur;
  const idx = d.moves.filter(m => (m.cls === 'mistake' || m.cls === 'blunder') && (!g.myColor || m.color === g.myColor)).map(m => m.ply);
  const t = dir > 0 ? idx.find(p => p > S.ply) : [...idx].reverse().find(p => p < S.ply);
  if (t == null) return toast(idx.length ? 'No more mistakes that way' : 'No analysed mistakes found'); setPly(t);
}
async function liveAnalyze() {
  if (S.job) return toast('Stop the batch analysis first.');
  const fen = curFen(), tok = ++S.liveTok; const L = { fen, lines: [], running: true }; S.live = L; updateBoard();
  try {
    const lines = await ENG.run(fen, { depth: 16, multipv: 3, cancel: () => tok !== S.liveTok, onInfo: ls => { if (tok !== S.liveTok) return; L.lines = ls; const now = Date.now(); if (now - lastLive > 300) { lastLive = now; updateBoard(); } } });
    if (tok === S.liveTok && lines.length) L.lines = lines;
  } catch (e) { toast('Engine error: ' + e.message); }
  if (tok === S.liveTok) { L.running = false; updateBoard(); }
}

/* ================= batch analysis ================= */
function renderJob() {
  const j = $('#job'); if (!S.job) { j.classList.add('hide'); return; }
  j.classList.remove('hide');
  const p = S.job.plyTotal ? Math.round(100 * S.job.ply / S.job.plyTotal) : 0;
  j.innerHTML = `<div class="grow sm">Analysing ${S.job.done + 1}/${S.job.total}: ${S.job.label} · ${p}%<div class="bar"><i style="width:${p}%"></i></div><span class="mut">Keep the screen on and this app open.</span></div><button class="btn sm" data-act="stopjob">Stop</button>`;
}
async function analyzeOne(g) {
  const r = C.replay(g.startFen, g.sans), n = r.fens.length, depth = +set.depth || 12;
  if (!g.analysis || g.analysis.depth !== depth) { g.analysis = { depth, plies: new Array(n).fill(null) }; g.ai = {}; }
  const A = g.analysis.plies; S.job.plyTotal = n;
  await ENG.newGame();
  for (let i = 0; i < n; i++) {
    if (S.job.stop) { await DB.put(g); return false; }
    if (A[i]) continue;
    S.job.ply = i; renderJob();
    const fen = r.fens[i], ch = new Chess(fen);
    if (ch.isGameOver()) {
      const w = ch.isCheckmate() ? (ch.turn() === 'w' ? -1 : 1) : 0; A[i] = { cp: w * 1000, mate: null, lines: [], term: true };
    } else {
      const lines = await ENG.run(fen, { depth, multipv: 3 });
      if (S.job.stop) { await DB.put(g); return false; }
      if (!lines.length) throw new Error('Engine returned no analysis');
      A[i] = { cp: lines[0].cp, mate: lines[0].mate, lines: lines.map(l => ({ cp: l.cp, mate: l.mate, pv: l.pv.slice(0, 8) })) };
    }
    C.invalidate(g);
    if (i % 4 === 3) await DB.put(g);
    if (S.view === 'board' && S.cur === g) updateBoard();
  }
  await DB.put(g); return true;
}
async function analyzeGames(list) {
  if (S.job) return; if (!list.length) return;
  S.job = { label: '', done: 0, total: list.length, ply: 0, plyTotal: 0, stop: false }; renderJob();
  let wl = null; try { wl = await navigator.wakeLock.request('screen'); } catch (e) { }
  try {
    for (let k = 0; k < list.length; k++) { S.job.done = k; S.job.label = title(list[k]); const ok = await analyzeOne(list[k]); if (!ok) break; }
    toast('Analysis finished');
  } catch (e) { toast('Analysis error: ' + e.message); }
  try { wl && wl.release(); } catch (e) { }
  S.job = null; S.ver++; renderJob(); render();
}

/* ================= import ================= */
async function importText(text) {
  const names = (set.names || '').split(','); let added = 0, dup = 0; const fail = [];
  for (const p of C.splitGames(text)) {
    try { const g = C.buildGame(p, names); if (S.gmap[g.id]) { dup++; continue; } await DB.put(g); S.games.push(g); S.gmap[g.id] = g; added++; } catch (e) { fail.push(e.message); }
  }
  S.ver++;
  S.imp = `<b>Imported ${added} game${added === 1 ? '' : 's'}</b>${dup ? `, ${dup} already in library` : ''}${fail.length ? `, ${fail.length} failed: ${esc(fail.slice(0, 3).join('; '))}` : ''}.<div class="row"><a class="btn" href="#library">Open Games</a></div>`;
  if (S.view === 'import') { const r = $('#impres'); if (r) { r.innerHTML = S.imp; r.classList.remove('hide'); } }
  return added;
}
function rememberName(u) { const l = (set.names || '').toLowerCase().split(',').map(s => s.trim()); if (u && !l.includes(u.toLowerCase())) { set.names = set.names ? set.names + ',' + u : u; saveSet(); } }
async function impLichess() {
  const u = $('#uname').value.trim(); if (!u) return toast('Type a username'); const n = $('#ucount').value;
  if (!navigator.onLine) return toast('You are offline.'); rememberName(u); toast('Downloading…');
  try { const r = await fetch(`https://lichess.org/api/games/user/${encodeURIComponent(u)}?max=${n}&clocks=true&opening=true`, { headers: { Accept: 'application/x-chess-pgn' } }); if (!r.ok) throw new Error('Lichess answered ' + r.status); await importText(await r.text()); } catch (e) { toast('Failed: ' + e.message); }
}
async function impChesscom() {
  const u = $('#uname').value.trim(); if (!u) return toast('Type a username'); const n = +$('#ucount').value;
  if (!navigator.onLine) return toast('You are offline.'); rememberName(u); toast('Downloading…');
  try {
    const ar = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(u.toLowerCase())}/games/archives`); if (!ar.ok) throw new Error('Chess.com answered ' + ar.status);
    const urls = (await ar.json()).archives.slice(-3).reverse(); let all = [];
    for (const a of urls) { const r = await fetch(a + '/pgn'); if (r.ok) all = all.concat(C.splitGames(await r.text()).reverse()); if (all.length >= n) break; }
    await importText(all.slice(0, n).join('\n\n'));
  } catch (e) { toast('Failed: ' + e.message); }
}

/* ================= AI via your own Worker ================= */
async function aiExplain() {
  const g = S.cur, ply = S.ply; S.aiBusy = true; S.aiErr = ''; updateBoard();
  try {
    if (!navigator.onLine) throw new Error('You are offline. Rule-based text above still works.');
    const payload = C.aiPayload(g, ply, C.profileBrief(profile()));
    const r = await fetch(set.workerUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-App-Token': set.token || '' }, body: JSON.stringify(payload) });
    if (!r.ok) throw new Error('Worker answered ' + r.status + ': ' + (await r.text()).slice(0, 160));
    const j = await r.json(); if (!j.text) throw new Error('Empty answer');
    g.ai = g.ai || {}; g.ai[ply] = j.text; await DB.put(g);
  } catch (e) { S.aiErr = e.message; }
  S.aiBusy = false; updateBoard();
}

/* ================= actions ================= */
const ACT = {
  async 'imp-paste'() { const t = $('#pgn').value; if (!t.trim()) return toast('Paste a PGN first'); if (await importText(t)) $('#pgn').value = ''; },
  'imp-li': impLichess, 'imp-cc': impChesscom,
  prep() { ENG.init().then(() => toast('Engine ready and cached')).catch(e => toast('Engine failed: ' + e.message)); },
  free() { S.cur = FREE; S.ply = 0; S.explore = null; S.exSans = []; S.sel = null; S.live = null; location.hash = '#board'; if (S.view === 'board') render(); },
  'an-all'() { analyzeGames(S.games.filter(g => !fullAnalysed(g))); },
  'an-one'() { analyzeGames([S.cur]); },
  stopjob() { if (S.job) { S.job.stop = true; ENG.stop(); } },
  del(d) { if (confirm('Delete this game from your library?')) DB.del(d.id).then(() => { S.games = S.games.filter(g => g.id !== d.id); delete S.gmap[d.id]; if (S.cur && S.cur.id === d.id) S.cur = null; S.ver++; render(); }); },
  first() { setPly(0); }, prev() { if (S.explore) { stopLive(); S.explore.undo(); S.exSans.pop(); S.exLast = null; if (!S.exSans.length) S.explore = null; S.sel = null; updateBoard(); maybeAuto(); } else setPly(S.ply - 1); }, next() { if (!S.explore) setPly(S.ply + 1); }, last() { setPly(1e9); },
  flip() { S.flip = !S.flip; updateBoard(); },
  mprev() { mistakeNav(-1); }, mnext() { mistakeNav(1); },
  ply(d) { setPly(+d.p); }, back() { stopLive(); S.explore = null; S.exSans = []; S.sel = null; updateBoard(); maybeAuto(); },
  eng() { if (S.live && S.live.running) { S.auto = false; ENG.stop(); } else { S.auto = true; liveAnalyze(); } },
  arrows() { S.arrows = !S.arrows; updateBoard(); }, tab(d) { S.tab = d.t; updateBoard(); }, better() { setPly(S.ply - 1); }, ai: aiExplain,
  setcolor(d) { S.cur.myColor = d.c; DB.put(S.cur); S.ver++; updateBoard(); toast('Saved'); },
  save() {
    set.names = $('#s-names').value.trim(); set.depth = +$('#s-depth').value; set.hash = +$('#s-hash').value; set.arrowN = +$('#s-arrows').value; set.theme = $('#s-theme').value; document.documentElement.dataset.theme = set.theme; set.workerUrl = $('#s-url').value.trim(); set.token = $('#s-token').value; saveSet();
    const names = set.names.toLowerCase().split(',').map(s => s.trim()).filter(Boolean);
    for (const g of S.games) if (!g.myColor) { const w = (g.headers.White || '').toLowerCase(), b = (g.headers.Black || '').toLowerCase(); if (names.includes(w)) g.myColor = 'w'; else if (names.includes(b)) g.myColor = 'b'; if (g.myColor) DB.put(g); }
    S.ver++; toast('Settings saved');
  },
  async test() {
    const o = $('#testres'); o.textContent = 'Loading engine (first time downloads ~7 MB)…'; const t = performance.now();
    try { const l = await ENG.run('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', { depth: 10, multipv: 1 }); o.textContent = `OK: ${ENG.idName || 'engine'} · best move ${l[0].pv[0]} · eval ${C.fmtEval(l[0])} · depth 10 in ${((performance.now() - t) / 1000).toFixed(1)}s (includes loading).`; }
    catch (e) { o.textContent = 'FAILED: ' + e.message; }
  },
  async export() {
    const blob = new Blob([JSON.stringify({ v: 1, games: S.games })], { type: 'application/json' }); const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'chess-coach-backup-' + new Date().toISOString().slice(0, 10) + '.json'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  },
  async wipe() { if (confirm('Delete ALL games and analysis from this phone?')) { await DB.clear(); S.games = []; S.gmap = {}; S.cur = null; S.ver++; toast('Deleted'); render(); } },
};

document.addEventListener('click', e => {
  const sq = e.target.closest('[data-sq]'); if (sq) { onSquare(sq.dataset.sq); return; }
  const t = e.target.closest('[data-act]'); if (t && ACT[t.dataset.act]) { e.preventDefault(); ACT[t.dataset.act](t.dataset, t); return; }
  const gr = e.target.closest('#graph'); if (gr && S.cur) { const r = gr.getBoundingClientRect(); const n = C.derive(S.cur).fens.length; setPly(Math.round((e.clientX - r.left) / r.width * (n - 1))); }
});
document.addEventListener('change', async e => {
  if (e.target.id === 'pgnfile') { for (const f of e.target.files) await importText(await f.text()); e.target.value = ''; }
  if (e.target.id === 'restore') {
    try { const j = JSON.parse(await e.target.files[0].text()); let n = 0; for (const g of j.games || []) { if (!S.gmap[g.id]) { await DB.put(g); S.games.push(g); S.gmap[g.id] = g; n++; } } S.ver++; toast('Restored ' + n + ' games'); } catch (er) { toast('Bad backup file'); }
  }
});

/* ================= router ================= */
function route() {
  const [v, a, b] = location.hash.slice(1).split('/'); S.view = VIEWS[v] ? v : 'home';
  if (S.view === 'board' && a && S.gmap[a]) { if (S.cur !== S.gmap[a]) { S.cur = S.gmap[a]; S.ply = 0; S.flip = S.cur.myColor === 'b'; S.live = null; } S.explore = null; S.exSans = []; S.sel = null; if (b) S.ply = Math.max(0, Math.min(S.cur.sans.length, +b)); }
  render();
}
function render() {
  document.querySelectorAll('nav a').forEach(a => a.classList.toggle('on', a.dataset.v === S.view));
  $('#view').className = 'v-' + S.view; $('#view').innerHTML = VIEWS[S.view](); if (POST[S.view]) POST[S.view](); window.scrollTo(0, 0);
}
window.addEventListener('hashchange', route);
const net = () => $('#net').className = navigator.onLine ? 'dot on' : 'dot'; window.addEventListener('online', net); window.addEventListener('offline', net);

(async function boot() {
  net();
  if (document.documentElement.dataset.build !== BUILD) { const bn = $('#bn'); bn.textContent = 'Your index.html and app.js are from different versions. Upload both files again to GitHub, then reopen the app.'; bn.classList.remove('hide'); }
  try { await DB.open(); S.games = await DB.all(); S.gmap = Object.fromEntries(S.games.map(g => [g.id, g])); } catch (e) { toast('Storage unavailable: ' + e.message); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
  route();
})();
