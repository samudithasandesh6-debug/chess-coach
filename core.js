// core.js - chess logic that does NOT need a UI. Uses chess.js for rules.
import { Chess } from './vendor/chess.js';

export const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
export const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
export const CAT = {
  missed: 'Missed opportunities',
  calculation: 'Calculation errors (forcing moves that failed)',
  tactical: 'Tactical oversights (hung material / allowed tactics)',
  pawn: 'Pawn decisions',
  positional: 'Positional / quiet-move errors',
};
export const CLS_LABEL = { best: 'Engine top choice', good: 'Good', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder' };
export const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- small helpers ---------- */
export function winPct(cp) {
  cp = Math.max(-1000, Math.min(1000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1);
}
export function hashStr(s) { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }
export const fenKey = fen => fen.split(' ').slice(0, 4).join(' ');

/* ---------- PGN parsing (own tokenizer; chess.js only validates the moves) ---------- */
export function splitGames(text) {
  text = String(text).replace(/\r/g, '').trim();
  if (!text) return [];
  return text.split(/\n(?=\[Event\s)/).map(s => s.trim()).filter(Boolean);
}
export function parseHeaders(text) {
  const h = {}; const re = /^\s*\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]\s*$/gm; let m;
  while ((m = re.exec(text))) h[m[1]] = m[2].replace(/\\"/g, '"');
  return h;
}
export function parseMovetext(mt) {
  const out = []; let tok = '', par = 0, i = 0; const n = mt.length;
  const flush = () => { if (tok) { out.push({ t: 'w', v: tok }); tok = ''; } };
  while (i < n) {
    const c = mt[i];
    if (c === '{') { flush(); const j = mt.indexOf('}', i); const end = j < 0 ? n : j; if (par === 0) out.push({ t: 'c', v: mt.slice(i + 1, end) }); i = end + 1; continue; }
    if (c === ';') { flush(); const j = mt.indexOf('\n', i); i = j < 0 ? n : j + 1; continue; }
    if (c === '(') { flush(); par++; i++; continue; }
    if (c === ')') { flush(); if (par > 0) par--; i++; continue; }
    if (/\s/.test(c)) { flush(); i++; continue; }
    if (par === 0) tok += c;
    i++;
  }
  flush();
  const sans = [], clocks = [];
  for (const o of out) {
    if (o.t === 'c') {
      const m = /\[%clk\s+(\d+):(\d+):(\d+(?:\.\d+)?)\]/.exec(o.v);
      if (m && sans.length) clocks[sans.length - 1] = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
      continue;
    }
    let v = o.v;
    if (/^\$\d+$/.test(v)) continue;
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(v)) continue;
    v = v.replace(/^\d+\.+/, '').replace(/^\.+/, '').replace(/[!?]+$/, '').replace(/0-0-0/g, 'O-O-O').replace(/0-0/g, 'O-O');
    if (!v || /^\d+\.*$/.test(v) || v === 'Z0' || v === '--') continue;
    sans.push(v);
  }
  const ck = []; for (let k = 0; k < sans.length; k++) ck.push(clocks[k] == null ? null : clocks[k]);
  return { sans, clocks: ck };
}

export function replay(startFen, sans) {
  const c = startFen ? new Chess(startFen) : new Chess();
  const fens = [c.fen()], moves = [];
  for (const s of sans) {
    let m = null;
    try { m = c.move(s); } catch (e) { m = null; }
    if (!m) return { ok: false, error: 'Cannot read move "' + s + '" (move ' + (moves.length + 1) + ')', fens, moves };
    moves.push({ san: m.san, uci: m.from + m.to + (m.promotion || ''), from: m.from, to: m.to, piece: m.piece, captured: m.captured || null, color: m.color, check: /[+#]/.test(m.san), capture: !!m.captured });
    fens.push(c.fen());
  }
  return { ok: true, fens, moves };
}

export function buildGame(text, names) {
  const headers = parseHeaders(text);
  const mt = text.split('\n').filter(l => !/^\s*\[/.test(l)).join('\n');
  const { sans, clocks } = parseMovetext(mt);
  if (!sans.length) throw new Error('No moves found');
  const startFen = headers.SetUp === '1' && headers.FEN ? headers.FEN : null;
  const r = replay(startFen, sans);
  if (!r.ok) throw new Error(r.error);
  const id = hashStr(sans.join(' ') + '|' + (headers.White || '') + '|' + (headers.Black || '') + '|' + (headers.Date || '') + '|' + (headers.UTCTime || headers.Round || ''));
  const lc = (names || []).map(s => s.trim().toLowerCase()).filter(Boolean);
  let myColor = null;
  if ((headers.White || '').toLowerCase() && lc.includes((headers.White || '').toLowerCase())) myColor = 'w';
  else if (lc.includes((headers.Black || '').toLowerCase())) myColor = 'b';
  const hasClk = clocks.some(x => x != null);
  return { id, headers, sans, clocks: hasClk ? clocks : null, startFen, myColor, importedAt: Date.now(), analysis: null, ai: {} };
}

/* ---------- openings (small offline table; uses PGN "Opening" header when present) ---------- */
const OPENINGS = [
  ['Ruy Lopez', 'e4 e5 Nf3 Nc6 Bb5'], ['Italian Game', 'e4 e5 Nf3 Nc6 Bc4'], ['Scotch Game', 'e4 e5 Nf3 Nc6 d4'],
  ['Petrov Defense', 'e4 e5 Nf3 Nf6'], ["King's Gambit", 'e4 e5 f4'], ['Vienna Game', 'e4 e5 Nc3'], ['Open Game (1.e4 e5)', 'e4 e5'],
  ['Sicilian Defense', 'e4 c5'], ['French Defense', 'e4 e6'], ['Caro-Kann Defense', 'e4 c6'], ['Scandinavian Defense', 'e4 d5'],
  ['Pirc / Modern Defense', 'e4 d6'], ['Modern Defense', 'e4 g6'], ['Alekhine Defense', 'e4 Nf6'], ['King\'s Pawn (other)', 'e4'],
  ["Queen's Gambit Declined", 'd4 d5 c4 e6'], ['Slav Defense', 'd4 d5 c4 c6'], ["Queen's Gambit Accepted", 'd4 d5 c4 dxc4'], ["Queen's Gambit", 'd4 d5 c4'],
  ['London System', 'd4 d5 Bf4'], ['London System', 'd4 Nf6 Bf4'], ['Nimzo-Indian', 'd4 Nf6 c4 e6 Nc3 Bb4'], ["King's Indian / Grunfeld", 'd4 Nf6 c4 g6'],
  ['Dutch Defense', 'd4 f5'], ['Indian Defense', 'd4 Nf6'], ["Queen's Pawn Game (1...d5)", 'd4 d5'], ["Queen's Pawn (other)", 'd4'],
  ['English Opening', 'c4'], ['Reti Opening', 'Nf3'], ['Bird Opening', 'f4'], ['Larsen Opening', 'b3'], ['Other (flank)', ''],
];
export function openingName(g) {
  const h = g.headers.Opening;
  if (h && h !== '?') return h.split(':')[0].trim();
  const sx = g.sans.slice(0, 8).map(s => s.replace(/[+#x]/g, ''));
  let best = null, bl = -1;
  for (const [name, seq] of OPENINGS) {
    const p = seq ? seq.split(' ') : [];
    if (p.length > sx.length || p.length <= bl) continue;
    if (p.every((s, i) => sx[i] === s.replace(/x/g, ''))) { best = name; bl = p.length; }
  }
  return best || 'Other';
}

/* ---------- eval helpers (everything stored from WHITE's point of view) ---------- */
export function cpEq(a) {
  if (!a) return 0;
  if (a.mate != null) return Math.sign(a.mate) * (1000 - Math.min(Math.abs(a.mate), 50));
  return Math.max(-1000, Math.min(1000, a.cp || 0));
}
export function fmtEval(a) {
  if (!a) return '-';
  if (a.term) return a.cp > 0 ? '1-0' : a.cp < 0 ? '0-1' : 'draw';
  if (a.mate != null) return (a.mate > 0 ? '+' : '-') + 'M' + Math.abs(a.mate);
  const v = (a.cp || 0) / 100; return (v > 0 ? '+' : '') + v.toFixed(2);
}
const pov = (x, color) => color === 'w' ? x : -x;

/* ---------- board facts ---------- */
export function material(fen) {
  let w = 0, b = 0;
  for (const ch of fen.split(' ')[0]) { const l = ch.toLowerCase(); const v = VAL[l]; if (v) { if (ch === l) b += v; else w += v; } }
  return { w, b };
}
export function phaseOf(fen, idx) {
  let s = 0;
  for (const ch of fen.split(' ')[0]) { const l = ch.toLowerCase(); if (l === 'n' || l === 'b') s += 3; else if (l === 'r') s += 5; else if (l === 'q') s += 9; }
  if (s <= 18) return 'endgame';
  return idx < 20 ? 'opening' : 'middlegame';
}
function playUci(c, u) {
  try { return c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u.length > 4 ? u[4] : undefined }); } catch (e) { return null; }
}
export function sanOf(fen, uci) { try { const c = new Chess(fen); const m = playUci(c, uci); return m ? m.san : null; } catch (e) { return null; } }
export function fmtLine(fen, ucis, max) {
  try {
    const c = new Chess(fen); const f = fen.split(' '); let n = parseInt(f[5], 10) || 1; let white = f[1] === 'w';
    const out = []; let first = true;
    for (const u of (ucis || []).slice(0, max || 6)) {
      const m = playUci(c, u); if (!m) break;
      if (white) out.push(n + '. ' + m.san); else out.push((first ? n + '… ' : '') + m.san);
      if (!white) n++;
      white = !white; first = false;
    }
    return out.join(' ');
  } catch (e) { return ''; }
}

export function features(fen) {
  const c = new Chess(fen); const b = c.board();
  const pawns = { w: [], b: [] }, pcs = { w: [], b: [] }, king = {};
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    const p = b[r][f]; if (!p) continue; const rank = 8 - r;
    if (p.type === 'p') pawns[p.color].push({ f, rank }); else if (p.type === 'k') king[p.color] = { f, rank }; pcs[p.color].push({ t: p.type, f, rank });
  }
  const F = {};
  for (const col of ['w', 'b']) {
    const opp = col === 'w' ? 'b' : 'w'; const dir = col === 'w' ? 1 : -1;
    const files = Array(8).fill(0), of = Array(8).fill(0);
    pawns[col].forEach(p => files[p.f]++); pawns[opp].forEach(p => of[p.f]++);
    let doubled = 0; files.forEach(n => { if (n > 1) doubled += n - 1; });
    let isolated = 0, passed = 0;
    for (const p of pawns[col]) {
      if (!(files[p.f - 1] > 0) && !(files[p.f + 1] > 0)) isolated++;
      if (!pawns[opp].some(q => Math.abs(q.f - p.f) <= 1 && (col === 'w' ? q.rank > p.rank : q.rank < p.rank))) passed++;
    }
    let rookOpen = 0, rookSemi = 0;
    for (const r of pcs[col].filter(x => x.t === 'r')) { if (files[r.f] === 0 && of[r.f] === 0) rookOpen++; else if (files[r.f] === 0) rookSemi++; }
    const k = king[col]; let shield = 0;
    if (k) shield = pawns[col].filter(p => Math.abs(p.f - k.f) <= 1 && (p.rank - k.rank) * dir >= 1 && (p.rank - k.rank) * dir <= 2).length;
    const home = col === 'w' ? 1 : 8; let kingPos = 'centre';
    if (k && k.rank === home) kingPos = k.f >= 6 ? 'kingside' : (k.f <= 2 ? 'queenside' : 'centre'); else if (k) kingPos = 'walked';
    F[col] = { doubled, isolated, passed, bishopPair: pcs[col].filter(x => x.t === 'b').length >= 2, rookOpen, rookSemi, shield, kingPos, pawnCount: pawns[col].length };
  }
  F.mat = material(fen);
  return F;
}
export function diffFeatures(f0, f1, color) {
  const o = color === 'w' ? 'b' : 'w', a = f0[color], b = f1[color], oa = f0[o], ob = f1[o]; const t = [];
  if (b.doubled > a.doubled) t.push('creates doubled pawns');
  if (b.isolated > a.isolated) t.push('creates an isolated pawn');
  if (b.passed > a.passed) t.push('creates a passed pawn');
  if (b.passed < a.passed) t.push('loses a passed pawn');
  if (a.bishopPair && !b.bishopPair) t.push('gives up the bishop pair');
  if (b.shield < a.shield) t.push('thins the king\'s pawn shield (' + a.shield + '→' + b.shield + ')');
  if (b.rookOpen > a.rookOpen) t.push('puts a rook on an open file');
  if (ob.doubled > oa.doubled) t.push('gives the opponent doubled pawns');
  if (ob.isolated > oa.isolated) t.push('gives the opponent an isolated pawn');
  if (oa.bishopPair && !ob.bishopPair) t.push('removes the opponent\'s bishop pair');
  return t;
}

/* ---------- derive per-move analysis from stored engine output ---------- */
const cache = new WeakMap();
export function invalidate(g) { cache.delete(g); }
function parseTC(tc) { const m = /^(\d+)(?:\+(\d+))?$/.exec(tc || ''); return m ? { base: +m[1], inc: +(m[2] || 0) } : null; }

function tacticFacts(fens, A, i, m) {
  const a0 = A[i], a1 = A[i + 1]; const me = m.color === 'w' ? 1 : -1;
  const f = { lost: 0, matedIn: null, missedMate: null, bestCapture: false, bestCheck: false, bestSan: null };
  const best = a0.lines[0].pv[0];
  const bs = sanOf(fens[i], best);
  if (bs) { f.bestSan = bs; f.bestCapture = bs.includes('x'); f.bestCheck = /[+#]/.test(bs); }
  if (a0.mate != null && Math.sign(a0.mate) === me && !(a1.mate != null && Math.sign(a1.mate) === me)) f.missedMate = Math.abs(a0.mate);
  if (a1.mate != null && Math.sign(a1.mate) === -me) f.matedIn = Math.abs(a1.mate);
  const pv = a1.lines && a1.lines[0] ? a1.lines[0].pv : [];
  if (pv.length) {
    try {
      const c = new Chess(fens[i + 1]); const k = Math.min(pv.length, 4); let ok = true;
      for (let j = 0; j < k; j++) if (!playUci(c, pv[j])) { ok = false; break; }
      if (ok) { const m0 = material(fens[i]), m1 = material(c.fen()); const d0 = m.color === 'w' ? m0.w - m0.b : m0.b - m0.w; const d1 = m.color === 'w' ? m1.w - m1.b : m1.b - m1.w; f.lost = d0 - d1; }
    } catch (e) { /* ignore */ }
  }
  return f;
}

export function derive(g) {
  if (cache.has(g)) return cache.get(g);
  const r = replay(g.startFen, g.sans);
  const A = g.analysis ? g.analysis.plies : [];
  const tc = parseTC(g.headers.TimeControl);
  const moves = r.moves.map((m, i) => Object.assign({}, m, { ply: i + 1, idx: i }));
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    m.phase = phaseOf(r.fens[i], i);
    if (g.clocks) {
      m.clk = g.clocks[i];
      const pc = i >= 2 ? g.clocks[i - 2] : (tc ? tc.base : null);
      m.spent = (m.clk != null && pc != null) ? Math.max(0, pc - m.clk + (tc ? tc.inc : 0)) : null;
    }
    const a0 = A[i], a1 = A[i + 1];
    if (!a0 || !a1 || !a0.lines || !a0.lines.length || !a0.lines[0].pv.length) continue;
    const before = pov(cpEq(a0), m.color), after = pov(cpEq(a1), m.color);
    m.evalBefore = before; m.evalAfter = after;
    m.bestUci = a0.lines[0].pv[0]; m.isBest = m.bestUci === m.uci;
    m.cpl = m.isBest ? 0 : Math.max(0, Math.min(1000, before - after));
    m.wcLoss = m.isBest ? 0 : Math.max(0, winPct(before) - winPct(after));
    m.cls = m.isBest ? 'best' : m.wcLoss >= 20 ? 'blunder' : m.wcLoss >= 10 ? 'mistake' : m.wcLoss >= 5 ? 'inaccuracy' : 'good';
    if (m.wcLoss >= 5) {
      const f = tacticFacts(r.fens, A, i, m); m.facts = f;
      if (f.missedMate != null || (before >= 200 && m.wcLoss >= 10 && (f.bestCapture || f.bestCheck))) m.cat = 'missed';
      else if ((m.capture || m.check) && m.wcLoss >= 10) m.cat = 'calculation';
      else if (f.lost >= 2 || f.matedIn != null) m.cat = 'tactical';
      else if (m.piece === 'p') m.cat = 'pawn';
      else m.cat = 'positional';
    }
    if (m.spent != null) { m.rushed = m.spent <= 2 && m.wcLoss >= 10; }
    m.lowTime = m.clk != null && m.clk <= 30;
  }
  const d = { fens: r.fens, moves, ok: r.ok, opening: openingName(g) };
  cache.set(g, d); return d;
}

/* ---------- offline, rule-based explanation (facts only; no invented strategy) ---------- */
export function explain(g, ply) {
  const d = derive(g); const m = d.moves[ply - 1]; const A = g.analysis ? g.analysis.plies : [];
  const out = { m, lines: [], pv: '', ok: false };
  if (!m || !m.cls) { out.lines.push('This move has no engine analysis yet. Tap "Analyze game".'); return out; }
  out.ok = true;
  const i = m.idx, a0 = A[i], a1 = A[i + 1], who = m.color === 'w' ? 'White' : 'Black', f = m.facts || {};
  const bestSan = f.bestSan || sanOf(d.fens[i], m.bestUci);
  out.head = CLS_LABEL[m.cls];
  out.lines.push('Evaluation (White\'s view): ' + fmtEval(a0) + ' before → ' + fmtEval(a1) + ' after ' + m.san + '.');
  if (m.isBest) out.lines.push(m.san + ' is the engine\'s first choice here.');
  else {
    if (bestSan) out.lines.push('The engine preferred ' + bestSan + '.');
    const k = a0.lines.findIndex(l => l.pv[0] === m.uci);
    if (k > 0) out.lines.push('Your move was the engine\'s #' + (k + 1) + ' line (' + fmtEval(a0.lines[k]) + ').');
  }
  if (f.missedMate != null) out.lines.push('Missed: ' + who + ' had a forced mate in ' + f.missedMate + '.');
  if (f.matedIn != null) out.lines.push('After this move the engine finds a forced mate against ' + who + ' in ' + f.matedIn + '.');
  if (f.lost >= 2) out.lines.push('In the engine\'s main line after your move, ' + who + ' ends up ' + f.lost + ' pawn-units of material worse off.');
  if (m.wcLoss >= 5 && !m.isBest && (f.bestCapture || f.bestCheck)) out.lines.push('The engine\'s move was a ' + (f.bestCapture ? 'capture' : 'check') + ' - a forcing option worth looking at first.');
  try {
    const t = diffFeatures(features(d.fens[i]), features(d.fens[i + 1]), m.color);
    if (t.length) out.lines.push('Structure facts: this move ' + t.join('; ') + '.');
  } catch (e) { /* ignore */ }
  if (m.cat) out.lines.push('Label (heuristic from engine data): ' + CAT[m.cat] + '.');
  if (m.spent != null) out.lines.push('Time: ' + Math.round(m.spent) + 's spent, ' + Math.round(m.clk) + 's left.');
  out.pv = fmtLine(d.fens[i], a0.lines[0].pv, 6);
  return out;
}

export function aiPayload(g, ply, brief) {
  const d = derive(g); const m = d.moves[ply - 1]; const A = g.analysis.plies; const i = m.idx;
  const f0 = features(d.fens[i]), f1 = features(d.fens[i + 1]);
  return {
    fenBefore: d.fens[i], fenAfter: d.fens[i + 1], sideToMove: m.color === 'w' ? 'White' : 'Black', moveNumber: Math.ceil(ply / 2),
    played: m.san, classification: m.cls, phase: m.phase, heuristicLabel: m.cat ? CAT[m.cat] : null,
    evalBeforeWhitePOV: fmtEval(A[i]), evalAfterWhitePOV: fmtEval(A[i + 1]), engineDepth: g.analysis.depth,
    engineBest: m.facts && m.facts.bestSan ? m.facts.bestSan : sanOf(d.fens[i], m.bestUci),
    engineLines: A[i].lines.map(l => ({ eval: fmtEval(l), line: fmtLine(d.fens[i], l.pv, 8) })),
    lineAfterPlayedMove: A[i + 1].lines && A[i + 1].lines[0] ? fmtLine(d.fens[i + 1], A[i + 1].lines[0].pv, 8) : null,
    verifiedFacts: m.facts || {}, structureChanges: diffFeatures(f0, f1, m.color),
    featuresBefore: { white: f0.w, black: f0.b },
    playerIsThisSide: g.myColor === m.color, playerProfile: brief || null,
  };
}

/* ---------- personal profile (pure statistics over all analysed games) ---------- */
const dateMs = g => { const m = /^(\d{4})\.(\d{2})\.(\d{2})$/.exec(g.headers.Date || ''); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : g.importedAt; };
export function buildProfile(games) {
  const P = { games: 0, moves: 0, cplSum: 0, cls: { best: 0, good: 0, inaccuracy: 0, mistake: 0, blunder: 0 }, phase: {}, cat: {}, openings: {}, repeatPos: {}, patterns: {}, progress: [], color: { w: { n: 0, cpl: 0 }, b: { n: 0, cpl: 0 } }, time: null, worst: [], skipped: 0 };
  for (const ph of ['opening', 'middlegame', 'endgame']) P.phase[ph] = { moves: 0, cpl: 0, inacc: 0, mist: 0, blund: 0 };
  for (const c of Object.keys(CAT)) P.cat[c] = { n: 0, serious: 0, ex: [] };
  const T = { moves: 0, rushedErr: 0, lowTimeMoves: 0, lowTimeErr: 0, spentSum: 0, spentN: 0, errs: 0 };
  for (const g of games) {
    if (!g.myColor || !g.analysis) { if (g.analysis) P.skipped++; continue; }
    const d = derive(g); const mine = d.moves.filter(m => m.color === g.myColor && m.cls);
    if (mine.length < 5) continue;
    P.games++; let gc = 0;
    const op = d.opening; const O = P.openings[op] || (P.openings[op] = { games: 0, errs: 0, oMoves: 0, oCpl: 0, score: 0 });
    O.games++;
    const res = g.headers.Result; O.score += res === '1/2-1/2' ? 0.5 : ((res === '1-0' && g.myColor === 'w') || (res === '0-1' && g.myColor === 'b')) ? 1 : 0;
    for (const m of mine) {
      P.moves++; P.cplSum += m.cpl; gc += m.cpl; P.cls[m.cls]++; P.color[g.myColor].n++; P.color[g.myColor].cpl += m.cpl;
      const ph = P.phase[m.phase]; ph.moves++; ph.cpl += m.cpl;
      const err = m.wcLoss >= 5;
      if (m.cls === 'inaccuracy') ph.inacc++; else if (m.cls === 'mistake') ph.mist++; else if (m.cls === 'blunder') ph.blund++;
      if (m.phase === 'opening') { O.oMoves++; O.oCpl += m.cpl; if (err) O.errs++; }
      if (err) {
        const C = P.cat[m.cat]; C.n++; if (m.wcLoss >= 10) C.serious++; C.ex.push({ gid: g.id, ply: m.ply, loss: m.wcLoss, san: m.san });
        const key = fenKey(d.fens[m.idx]) + '|' + m.uci;
        const R = P.repeatPos[key] || (P.repeatPos[key] = { n: 0, san: m.san, ex: [] }); R.n++; R.ex.push({ gid: g.id, ply: m.ply });
        const pk = m.cat + '|' + NAME[m.piece] + '|' + m.phase;
        const Q = P.patterns[pk] || (P.patterns[pk] = { n: 0, cat: m.cat, piece: NAME[m.piece], phase: m.phase, ex: [] }); Q.n++; Q.ex.push({ gid: g.id, ply: m.ply });
        P.worst.push({ gid: g.id, ply: m.ply, loss: m.wcLoss, san: m.san, cat: m.cat });
        T.errs++; if (m.lowTime) T.lowTimeErr++; if (m.rushed) T.rushedErr++;
      }
      if (m.spent != null) { T.spentSum += m.spent; T.spentN++; if (m.lowTime) T.lowTimeMoves++; }
    }
    P.progress.push({ gid: g.id, t: dateMs(g), acpl: gc / mine.length, label: (g.headers.Date || '').replace(/\?/g, '') });
  }
  P.progress.sort((a, b) => a.t - b.t);
  for (const c of Object.keys(P.cat)) P.cat[c].ex.sort((a, b) => b.loss - a.loss);
  P.worst.sort((a, b) => b.loss - a.loss); P.worst = P.worst.slice(0, 8);
  P.repeats = Object.values(P.repeatPos).filter(r => r.n >= 2).sort((a, b) => b.n - a.n).slice(0, 6);
  P.patternList = Object.values(P.patterns).filter(q => q.n >= 3).sort((a, b) => b.n - a.n).slice(0, 6);
  if (T.spentN > 0) P.time = T;
  P.acpl = P.moves ? P.cplSum / P.moves : null;
  P.errRate = P.moves ? (P.cls.inaccuracy + P.cls.mistake + P.cls.blunder) / P.moves : null;
  return P;
}
export function profileBrief(P) {
  if (!P || P.games < 1) return null;
  const cats = Object.entries(P.cat).sort((a, b) => (b[1].serious * 2 + b[1].n) - (a[1].serious * 2 + a[1].n)).slice(0, 3).filter(c => c[1].n > 0).map(c => CAT[c[0]] + ' (' + c[1].n + ')');
  const ph = Object.entries(P.phase).filter(p => p[1].moves >= 15).map(p => p[0] + ': avg loss ' + Math.round(p[1].cpl / p[1].moves) + 'cp');
  return { gamesAnalysed: P.games, avgCentipawnLoss: Math.round(P.acpl), topWeaknessCategories: cats, byPhase: ph, note: 'Statistics from engine analysis of the player\'s own imported games; small samples are noisy.' };
}
