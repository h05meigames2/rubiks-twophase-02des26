// Rubik's Cube solver — my own implementation of Kociemba's two-phase algorithm.
//
// Phase 1 drives the cube into the subgroup G1 (all edges and corners oriented,
// E-slice edges inside the E-slice). Phase 2 solves inside G1. Both phases are
// IDA* searches guided by pruning tables that this program builds itself at
// startup by breadth-first search over small coordinates. Everything is
// budgeted by counted search nodes (never by the wall clock), so two runs on
// the same input produce byte-identical output.
//
// Input:  /input/<id>/cube.txt — 54-letter facelet string, Kociemba order U,R,F,D,L,B.
// Output: /output/<id>/solution.txt — moves separated by spaces, half-turn metric.
// Env: MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR (defaults /input, /output).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const IN_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const FACES = 'URFDLB';
const MOVE_NAMES = ['U', "U2", "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];
// Opposite face of each face (U<->D, R<->L, F<->B).
const OPP = [3, 4, 5, 0, 1, 2];
// Phase-2 moves (the generators of G1): U,U2,U',R2,F2,D,D2,D',L2,B2.
const P2 = [0, 1, 2, 4, 7, 9, 10, 11, 13, 16];

// ---------------------------------------------------------------------------
// Cube model: cubie form. A quarter turn of face f sends the cubie that was at
// slot CPF[f][to] to slot `to`, twisting it by COF[f][to] (corners) and flipping
// it by EOF[f][to] (edges). These six face turns are the published Kociemba
// move tables; everything else below is derived from them at runtime.
// ---------------------------------------------------------------------------
const CPF = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
const COF = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const EPF = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const EOF = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// The 18 moves (face*3 + power) as composed cubie tables: MCP[m][to] is the
// slot the cubie now at `to` came from, MCO/MEO its twist/flip on arrival.
const MCP = [];
const MCO = [];
const MEP = [];
const MEO = [];
for (let m = 0; m < 18; m++) {
  const f = (m / 3) | 0;
  const p = m % 3;
  let cp = [0, 1, 2, 3, 4, 5, 6, 7];
  let co = [0, 0, 0, 0, 0, 0, 0, 0];
  let ep = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
  let eo = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let k = 0; k <= p; k++) {
    const ncp = new Array(8);
    const nco = new Array(8);
    const nep = new Array(12);
    const neo = new Array(12);
    for (let to = 0; to < 8; to++) {
      ncp[to] = cp[CPF[f][to]];
      nco[to] = (co[CPF[f][to]] + COF[f][to]) % 3;
    }
    for (let to = 0; to < 12; to++) {
      nep[to] = ep[EPF[f][to]];
      neo[to] = (eo[EPF[f][to]] + EOF[f][to]) % 2;
    }
    cp = ncp; co = nco; ep = nep; eo = neo;
  }
  MCP.push(cp); MCO.push(co); MEP.push(ep); MEO.push(eo);
}

// ---------------------------------------------------------------------------
// Facelet string <-> cubie. Corners URF,UFL,ULB,UBR,DFR,DLF,DBL,DRB and edges
// UR,UF,UL,UB,DR,DF,DL,DB,FR,FL,BL,BR; each corner/edge lists its facelets in
// the 54-letter string (faces U,R,F,D,L,B, nine facelets each, row by row).
// ---------------------------------------------------------------------------
const CF = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EF = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const CC = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EC = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

function fromFacelets(s) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CF[i][ori]] !== 'U' && s[CF[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const c0 = s[CF[i][ori]];
    const c1 = s[CF[i][(ori + 1) % 3]];
    const c2 = s[CF[i][(ori + 2) % 3]];
    let j = -1;
    for (let k = 0; k < 8; k++) {
      if (CC[k][0] === c0 && CC[k][1] === c1 && CC[k][2] === c2) { j = k; break; }
    }
    if (j < 0) return null;
    cp[i] = j;
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const a = s[EF[i][0]];
    const b = s[EF[i][1]];
    let j = -1;
    let o = 0;
    for (let k = 0; k < 12; k++) {
      if (EC[k][0] === a && EC[k][1] === b) { j = k; break; }
    }
    if (j < 0) {
      for (let k = 0; k < 12; k++) {
        if (EC[k][0] === b && EC[k][1] === a) { j = k; o = 1; break; }
      }
    }
    if (j < 0) return null;
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

function applyMoves(c, moves) {
  const cp = c.cp.slice();
  const co = c.co.slice();
  const ep = c.ep.slice();
  const eo = c.eo.slice();
  for (const m of moves) {
    const cpM = MCP[m];
    const coM = MCO[m];
    const epM = MEP[m];
    const eoM = MEO[m];
    const ncp = new Array(8);
    const nco = new Array(8);
    const nep = new Array(12);
    const neo = new Array(12);
    for (let to = 0; to < 8; to++) {
      ncp[to] = cp[cpM[to]];
      nco[to] = (co[cpM[to]] + coM[to]) % 3;
    }
    for (let to = 0; to < 12; to++) {
      nep[to] = ep[epM[to]];
      neo[to] = (eo[epM[to]] + eoM[to]) % 2;
    }
    for (let i = 0; i < 8; i++) { cp[i] = ncp[i]; co[i] = nco[i]; }
    for (let i = 0; i < 12; i++) { ep[i] = nep[i]; eo[i] = neo[i]; }
  }
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------------
// Coordinates. twist: corner orientation, 3^7 = 2187. flip: edge orientation,
// 2^11 = 2048. slice: which 4 of the 12 edge slots hold E-slice edges,
// C(12,4) = 495. cp: corner permutation, 8! = 40320. ep8: permutation of the
// 8 U/D edges, 8! = 40320. sp: permutation of the 4 E-slice edges, 4! = 24.
// ---------------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 12; k++) BINOM[n].push(0);
  BINOM[n][0] = 1;
  for (let k = 1; k <= n; k++) BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
}
const Cnk = (n, k) => (k < 0 || k > n ? 0 : BINOM[n][k]);

function twistOf(co) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function twistToCo(t) {
  const co = new Array(8);
  let s = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = t % 3;
    s += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
function flipOf(eo) {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
function flipToEo(f) {
  const eo = new Array(12);
  let s = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = f & 1;
    s += eo[i];
    f >>= 1;
  }
  eo[11] = s % 2;
  return eo;
}
function maskToSlice(mask) {
  let idx = 0;
  let k = 0;
  for (let slot = 0; slot < 12; slot++) {
    if (mask & (1 << slot)) {
      idx += Cnk(slot, k + 1);
      k++;
    }
  }
  return idx;
}
function sliceToMask(s) {
  // The slice coordinate is 0 when the E-slice edges sit in their home slots
  // (8, 9, 10, 11), so the index is flipped: 494 - combinadic(positions).
  let mask = 0;
  let rem = 494 - s;
  for (let k = 3; k >= 0; k--) {
    let p = k;
    while (p < 11 && Cnk(p + 1, k + 1) <= rem) p++;
    mask |= 1 << p;
    rem -= Cnk(p, k + 1);
  }
  return mask;
}
function sliceOf(ep) {
  let mask = 0;
  for (let slot = 0; slot < 12; slot++) if (ep[slot] >= 8) mask |= 1 << slot;
  return 494 - maskToSlice(mask);
}
function permToIndex(p) {
  const n = p.length;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    idx = idx * (n - i) + c;
  }
  return idx;
}
function indexToPerm(idx, n) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    out[i] = avail[q];
    avail.splice(q, 1);
    idx -= q * f;
  }
  return out;
}
const cpOf = (cp) => permToIndex(cp);
const epOf = (ep) => permToIndex(ep.slice(0, 8));
const spOf = (ep) => permToIndex([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8]);

// ---------------------------------------------------------------------------
// Move tables, generated at startup from the composed move tables above.
// ---------------------------------------------------------------------------
const twistMove = new Uint16Array(2187 * 18);
const flipMove = new Uint16Array(2048 * 18);
const sliceMove = new Uint16Array(495 * 18);
const cpMove = new Uint16Array(40320 * 18);
const epMove = new Uint16Array(40320 * 10);
const spMove = new Uint16Array(24 * 10);

for (let t = 0; t < 2187; t++) {
  const co = twistToCo(t);
  for (let m = 0; m < 18; m++) {
    const cpM = MCP[m];
    const coM = MCO[m];
    const nc = new Array(8);
    for (let to = 0; to < 8; to++) nc[to] = (co[cpM[to]] + coM[to]) % 3;
    twistMove[t * 18 + m] = twistOf(nc);
  }
}
for (let f = 0; f < 2048; f++) {
  const eo = flipToEo(f);
  for (let m = 0; m < 18; m++) {
    const epM = MEP[m];
    const eoM = MEO[m];
    const ne = new Array(12);
    for (let to = 0; to < 12; to++) ne[to] = (eo[epM[to]] + eoM[to]) % 2;
    flipMove[f * 18 + m] = flipOf(ne);
  }
}
for (let s = 0; s < 495; s++) {
  const mask = sliceToMask(s);
  for (let m = 0; m < 18; m++) {
    const epM = MEP[m];
    let nm = 0;
    for (let to = 0; to < 12; to++) if (mask & (1 << epM[to])) nm |= 1 << to;
    sliceMove[s * 18 + m] = 494 - maskToSlice(nm);
  }
}
for (let c = 0; c < 40320; c++) {
  const cp = indexToPerm(c, 8);
  for (let m = 0; m < 18; m++) {
    const cpM = MCP[m];
    const nc = new Array(8);
    for (let to = 0; to < 8; to++) nc[to] = cp[cpM[to]];
    cpMove[c * 18 + m] = permToIndex(nc);
  }
}
for (let e = 0; e < 40320; e++) {
  const ep = indexToPerm(e, 8);
  for (let k = 0; k < 10; k++) {
    const epM = MEP[P2[k]];
    const ne = new Array(8);
    for (let to = 0; to < 8; to++) ne[to] = ep[epM[to]];
    epMove[e * 10 + k] = permToIndex(ne);
  }
}
for (let s = 0; s < 24; s++) {
  const sp = indexToPerm(s, 4);
  for (let k = 0; k < 10; k++) {
    const epM = MEP[P2[k]];
    const ns = new Array(4);
    for (let to = 0; to < 4; to++) ns[to] = sp[epM[8 + to] - 8];
    spMove[s * 10 + k] = permToIndex(ns);
  }
}

// ---------------------------------------------------------------------------
// Pruning tables, built by breadth-first search from the solved state.
// tsPrun[twist*495+slice] and fsPrun[flip*495+slice] bound phase 1;
// cpPrun[cp*24+sp] and epPrun[ep*24+sp] bound phase 2.
// ---------------------------------------------------------------------------
function bfsPair(nA, nB, nMoves, moveA, moveB) {
  const n = nA * nB;
  const prun = new Int8Array(n).fill(-1);
  const q = new Int32Array(n);
  prun[0] = 0;
  q[0] = 0;
  let head = 0;
  let tail = 1;
  while (head < tail) {
    const cur = q[head++];
    const a = (cur / nB) | 0;
    const b = cur % nB;
    const d = prun[cur];
    const ab = a * nMoves;
    const bb = b * nMoves;
    for (let m = 0; m < nMoves; m++) {
      const nx = moveA[ab + m] * nB + moveB[bb + m];
      if (prun[nx] === -1) {
        prun[nx] = d + 1;
        q[tail++] = nx;
      }
    }
  }
  return prun;
}
// Phase-2 tables use the 10 phase-2 moves only; cpMove is indexed by the
// full 18-move number, so build a compact cpMoveP2 first.
const cpMoveP2 = new Uint16Array(40320 * 10);
for (let c = 0; c < 40320; c++) {
  for (let k = 0; k < 10; k++) cpMoveP2[c * 10 + k] = cpMove[c * 18 + P2[k]];
}
const tsPrun = bfsPair(2187, 495, 18, twistMove, sliceMove);
const fsPrun = bfsPair(2048, 495, 18, flipMove, sliceMove);
const cpPrun = bfsPair(40320, 24, 10, cpMoveP2, spMove);
const epPrun = bfsPair(40320, 24, 10, epMove, spMove);

// ---------------------------------------------------------------------------
// IDA* search. Budgets are counted nodes, so the search is deterministic.
// Two move-order rules keep the tree small without losing optimal solutions:
// never repeat a face, and after two moves on opposite faces of one axis
// (e.g. U then D) never move on that axis again (U D U rewrites to U2 D).
// ---------------------------------------------------------------------------
let nodes = 0;
let nodeLimit = 0;
let aborted = false;
let p1Sols = [];
let p1MaxSols = 40;
// Enumeration order of the 18 moves in phase 1. The deep rounds alternate
// between forward and reverse order so they sample different regions of the
// phase-1 tree (the first N solutions of one order are a biased subset).
let p1Order = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
const P1_ORDER_REV = [17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0];
let p2Sol = null;
let p2Found = false;

function dfs1(t, f, s, depth, maxDepth, lastFace, lastLastFace, path) {
  if (aborted) return;
  nodes++;
  if (nodes > nodeLimit) { aborted = true; return; }
  const h1 = tsPrun[t * 495 + s];
  const h2 = fsPrun[f * 495 + s];
  const h = h1 > h2 ? h1 : h2;
  if (h < 0) return;
  if (depth + h > maxDepth) return;
  if (h === 0) {
    p1Sols.push(path.slice(0, depth));
    return;
  }
  if (depth === maxDepth) return;
  if (p1Sols.length >= p1MaxSols) return;
  const blockedAxis = lastFace >= 0 && lastLastFace >= 0 && lastLastFace === OPP[lastFace];
  for (let i = 0; i < 18; i++) {
    const m = p1Order[i];
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (blockedAxis && (face === lastFace || face === lastLastFace)) continue;
    path[depth] = m;
    dfs1(twistMove[t * 18 + m], flipMove[f * 18 + m], sliceMove[s * 18 + m],
      depth + 1, maxDepth, face, lastFace, path);
    if (aborted || p1Sols.length >= p1MaxSols) return;
  }
}

function dfs2(cp, ep, sp, depth, maxDepth, lastFace, lastLastFace, path) {
  if (aborted || p2Found) return;
  nodes++;
  if (nodes > nodeLimit) { aborted = true; return; }
  const h1 = cpPrun[cp * 24 + sp];
  const h2 = epPrun[ep * 24 + sp];
  const h = h1 > h2 ? h1 : h2;
  if (h < 0) return;
  if (depth + h > maxDepth) return;
  if (h === 0) {
    p2Sol = path.slice(0, depth);
    p2Found = true;
    return;
  }
  if (depth === maxDepth) return;
  const blockedAxis = lastFace >= 0 && lastLastFace >= 0 && lastLastFace === OPP[lastFace];
  for (let k = 0; k < 10; k++) {
    const m = P2[k];
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    if (blockedAxis && (face === lastFace || face === lastLastFace)) continue;
    path[depth] = m;
    dfs2(cpMove[cp * 18 + m], epMove[ep * 10 + k], spMove[sp * 10 + k],
      depth + 1, maxDepth, face, lastFace, path);
    if (aborted || p2Found) return;
  }
}

// Search budgets (nodes). Tuned so a full 10-cube run stays well inside the
// 60-second wall on one CPU; the first phase-1 solution of each cube gets a
// generous phase-2 budget so a valid answer is always found.
const P1_MAX_SOLS = 3000;
const P1_NODES = 10000000;
const P2_NODES_EACH = 1000000;
const P2_NODES_CUBE = 40000000;

// Merge adjacent moves on the same face (powers add mod 4); repeats until
// no adjacent same-face pair remains. Only shortens, never breaks validity.
// This also folds the phase-1/phase-2 boundary: a phase-1 tail and a phase-2
// head on the same face combine into one move (or cancel).
function simplifyMoves(moves) {
  let arr = moves.slice();
  let changed = true;
  while (changed) {
    changed = false;
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const m = arr[i];
      if (out.length > 0 && ((out[out.length - 1] / 3) | 0) === ((m / 3) | 0)) {
        const prev = out.pop();
        const total = (((prev % 3) + 1 + (m % 3) + 1) % 4);
        if (total !== 0) out.push((((prev / 3) | 0) * 3) + (total - 1));
        changed = true;
      } else {
        out.push(m);
      }
    }
    arr = out;
  }
  return arr;
}

function solveCube(c) {
  const t0 = twistOf(c.co);
  const f0 = flipOf(c.eo);
  const s0 = sliceOf(c.ep);
  const h0 = Math.max(tsPrun[t0 * 495 + s0], fsPrun[f0 * 495 + s0]);
  let best = null;
  let bestLen = 99;
  const seen = new Set();
  const cubeStart = nodes;

  // Collect phase-1 solutions at exactly `depth` (shorter ones also surface
  // through the h===0 early return inside dfs1), up to maxSols / nodeBudget.
  const collectPhase1 = (depth, maxSols, nodeBudget) => {
    p1Sols = [];
    p1MaxSols = maxSols;
    nodeLimit = nodes + nodeBudget;
    aborted = false;
    dfs1(t0, f0, s0, 0, depth, -1, -1, new Array(18));
    return p1Sols;
  };

  // Run phase 2 on each distinct G1 state of `sols1` (phase-1 depth d1),
  // keeping the shortest simplified total.
  const tryPhase2 = (sols1, d1) => {
    for (const sol1 of sols1) {
      if (best !== null && nodes - cubeStart > P2_NODES_CUBE) break;
      const g1 = applyMoves(c, sol1);
      const cp = cpOf(g1.cp);
      const ep = epOf(g1.ep);
      const sp = spOf(g1.ep);
      const key = (cp * 40320 + ep) * 24 + sp;
      if (seen.has(key)) continue;
      seen.add(key);
      const limit = bestLen - d1;
      const h2 = Math.max(cpPrun[cp * 24 + sp], epPrun[ep * 24 + sp]);
      if (limit < h2) continue;
      for (let d2 = h2; d2 <= limit; d2++) {
        p2Found = false;
        p2Sol = null;
        nodeLimit = nodes + P2_NODES_EACH;
        aborted = false;
        dfs2(cp, ep, sp, 0, d2, -1, -1, new Array(18));
        if (p2Found) {
          const cand = simplifyMoves(sol1.concat(p2Sol));
          if (cand.length < bestLen) {
            best = cand;
            bestLen = cand.length;
          }
          break;
        }
        if (aborted) break;
      }
    }
  };

  // Round 0: minimal phase-1 depth.
  let sols1 = [];
  let d1 = -1;
  for (let d = h0; d <= 13; d++) {
    sols1 = collectPhase1(d, P1_MAX_SOLS, P1_NODES);
    if (sols1.length > 0) { d1 = d; break; }
    if (aborted) break;
  }
  // Emergency: if no phase-1 solution was collected (budget ran out), retry
  // at depth 13 with a large budget, asking for just one solution.
  if (sols1.length === 0) {
    sols1 = collectPhase1(13, 1, P1_NODES * 4);
    d1 = 13;
  }
  tryPhase2(sols1, d1);

  // Rounds 1-3: extra phase-1 moves buy many more G1 states, some with much
  // shorter phase-2 tails. Only while still above target and budget remains.
  for (let extra = 1; extra <= 3 && bestLen > 19 && nodes - cubeStart < P2_NODES_CUBE; extra++) {
    p1Order = extra === 2 ? P1_ORDER_REV : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
    const solsX = collectPhase1(d1 + extra, P1_MAX_SOLS, P1_NODES);
    tryPhase2(solsX, d1 + extra);
    if (solsX.length === 0) break;
  }

  // Last resort: if nothing was found at all, take the first phase-1 solution
  // and run phase 2 on it with a large budget up to depth 18.
  if (best === null && sols1.length > 0) {
    const sol1 = sols1[0];
    const g1 = applyMoves(c, sol1);
    const cp = cpOf(g1.cp);
    const ep = epOf(g1.ep);
    const sp = spOf(g1.ep);
    const h2 = Math.max(cpPrun[cp * 24 + sp], epPrun[ep * 24 + sp]);
    for (let d2 = h2; d2 <= 18; d2++) {
      p2Found = false;
      p2Sol = null;
      nodeLimit = nodes + P2_NODES_EACH * 4;
      aborted = false;
      dfs2(cp, ep, sp, 0, d2, -1, -1, new Array(18));
      if (p2Found) {
        best = simplifyMoves(sol1.concat(p2Sol));
        bestLen = best.length;
        break;
      }
      if (aborted) break;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Entry point: solve every instance in the input directory.
// ---------------------------------------------------------------------------
const ids = readdirSync(IN_DIR).sort();
for (const id of ids) {
  const text = readFileSync(join(IN_DIR, id, 'cube.txt'), 'utf8').trim();
  const cube = fromFacelets(text);
  let moves = null;
  if (cube !== null) moves = solveCube(cube);
  mkdirSync(join(OUT_DIR, id), { recursive: true });
  writeFileSync(
    join(OUT_DIR, id, 'solution.txt'),
    moves === null ? '\n' : moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n',
  );
}
