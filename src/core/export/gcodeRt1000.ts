/**
 * G-code for the Preco RT1000 rotary laser cutter (AcuNav II controller).
 *
 * The program format matches the CIGITI `rt1000-post` converter
 * (Preco_Laser_Cutter_Tools), which turns Fusion 360 wrapped 4-axis output into
 * AcuNav II code:
 *
 *   - cylindrical interpolation with `G07.1A<R>` / cancel with `G07.1A`;
 *   - `G53 X Z V` header without `Y0` (avoids a rotary unwind);
 *   - Y is the unrolled arc length on the outer surface, `Y = A_deg · πR / 180`;
 *   - every cut is wrapped `M74 → G4X<dwell> → L<pierce> → M96 → L<cut> → moves → M97 → M75`;
 *   - no F words and no Z moves inside `G07.1A`.
 *
 * Here the program is generated directly from the design rather than from a
 * Fusion polyline, so the geometry is exact:
 *
 *   - Notch windows and transmission slots are emitted as straight G1 moves,
 *     in one piece across the 0°/360° seam (cylindrical interpolation allows it).
 *   - Cross-pin holes are the exact unrolled cylinder–cylinder intersection,
 *     u = R·asin(y/R), which is stretched around the tube and is not a circle.
 *     Fitting one circle to it (as the converter does) leaves an error that
 *     grows as the hole approaches the tube diameter. The curve is instead
 *     approximated by a chain of G2/G3 arcs, each within `arcTolerance` of it.
 *     When a single circle already meets the tolerance, one full-circle G2 is
 *     emitted.
 */
import type { PatternCut, PatternHole, TubePattern } from '../fab/patterns';

export interface Rt1000Options {
  /** Machine origin G53 offsets (X, Z, V; Y is intentionally omitted). */
  g53X: number;
  g53Z: number;
  g53V: number;
  /** Pierce dwell, s (`G4X`). */
  pierceDelayS: number;
  /** Laser parameter L-code used for the pierce. */
  pierceL: number;
  /** Laser parameter L-code used for cutting. */
  cutL: number;
  /** Laser kerf width, mm. */
  kerf: number;
  /** Offset every outline inward by kerf/2 so the finished window matches the design. */
  kerfCompensation: boolean;
  /** Maximum deviation of the emitted arcs from the exact hole curve, mm. */
  arcTolerance: number;
  /** Emit full circles as two 180° arcs. */
  splitFullCircles: boolean;
  /** Where X = 0 lies along the tube. */
  xOrigin: 'tip' | 'proximal';
  /** Append a 360° parting cut at the far end of the tube. */
  partingCut: boolean;
  /** Circumferential overlap added beyond 2πR for the parting cut, mm. */
  partingOverlap: number;
}

export const DEFAULT_RT1000_OPTIONS: Rt1000Options = {
  g53X: 0,
  g53Z: 0,
  g53V: 0,
  pierceDelayS: 0.2,
  pierceL: 6,
  cutL: 5,
  kerf: 0.025,
  kerfCompensation: true,
  arcTolerance: 0.005,
  splitFullCircles: false,
  xOrigin: 'tip',
  partingCut: false,
  partingOverlap: 0.35,
};

export interface Pt {
  x: number;
  y: number;
}

export type Move =
  | { kind: 'line'; x: number; y: number }
  /** `cw` → G2, otherwise G3. Centre is (cx, cy); I/J are emitted relative to the start. */
  | { kind: 'arc'; cw: boolean; x: number; y: number; cx: number; cy: number };

export interface MachineCut {
  label: string;
  kind: 'notch' | 'transmission' | 'hole' | 'parting';
  start: Pt;
  moves: Move[];
}

export interface Rt1000Program {
  gcode: string;
  cuts: MachineCut[];
  warnings: string[];
  stats: {
    cuts: number;
    arcs: number;
    lines: number;
    holeArcCounts: number[];
    /** laser-on path length, mm */
    cutLength: number;
    /** rapid travel along X and around the tube (arc length), mm */
    rapidX: number;
    rapidY: number;
  };
}

/* ------------------------------------------------------------------ */
/* Formatting (identical to rt1000-post's emitter)                     */
/* ------------------------------------------------------------------ */

const cleanZero = (v: number) => (Math.abs(v) < 5e-5 ? 0 : v);
/** Axis / arc word: exactly 4 decimals, never `-0.0000`. */
export const fmtCoord = (v: number) => cleanZero(v).toFixed(4);
/** Parameter (radius, offsets, dwell): compact, no trailing zeros. */
export function fmtCompact(v: number): string {
  const s = cleanZero(v).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return s === '' || s === '-0' ? '0' : s;
}
const round4 = (v: number) => Number(fmtCoord(v));

/* ------------------------------------------------------------------ */
/* Geometry                                                            */
/* ------------------------------------------------------------------ */

/** Wrap an unrolled coordinate into [−C/2, C/2) so the rotary takes the short way. */
function wrapY(u: number, circ: number): number {
  return ((((u + circ / 2) % circ) + circ) % circ) - circ / 2;
}

/** Circle through three points, or null when they are (nearly) collinear. */
function circleThrough(a: Pt, b: Pt, c: Pt): { cx: number; cy: number; r: number } | null {
  const d = 2 * (a.x * (b.y - c.y) + b.x * (c.y - a.y) + c.x * (a.y - b.y));
  if (Math.abs(d) < 1e-12) return null;
  const a2 = a.x * a.x + a.y * a.y;
  const b2 = b.x * b.x + b.y * b.y;
  const c2 = c.x * c.x + c.y * c.y;
  const cx = (a2 * (b.y - c.y) + b2 * (c.y - a.y) + c2 * (a.y - b.y)) / d;
  const cy = (a2 * (c.x - b.x) + b2 * (a.x - c.x) + c2 * (b.x - a.x)) / d;
  return { cx, cy, r: Math.hypot(a.x - cx, a.y - cy) };
}

const orient = (a: Pt, b: Pt, c: Pt) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

/**
 * Exact unrolled outline of a diametric cross-pin hole of radius `r` through a
 * tube of outer radius `R`, centred at (xc, yc) in machine coordinates. The
 * outline is symmetric along the axis, so it does not depend on which end X
 * runs from. Returns a closed, clockwise sample list (last point == first
 * point) that starts at the −X extreme, like the Fusion/converter output.
 */
export function exactHoleCurve(xc: number, yc: number, r: number, R: number, samples = 720): Pt[] {
  const pts: Pt[] = [];
  for (let i = 0; i < samples; i++) {
    const a = Math.PI + (2 * Math.PI * i) / samples;
    pts.push({ x: xc + r * Math.cos(a), y: yc + R * Math.asin(Math.max(-1, Math.min(1, (r * Math.sin(a)) / R))) });
  }
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    area += p.x * q.y - q.x * p.y;
  }
  if (area > 0) {
    // make it clockwise (G2) while keeping the same start point
    const [first, ...rest] = pts;
    pts.splice(0, pts.length, first, ...rest.reverse());
  }
  pts.push({ ...pts[0] });
  return pts;
}

/**
 * Approximate a smooth closed curve with a chain of circular arcs. Each arc runs
 * between two samples of the curve (so the chain is continuous and closed), is
 * at most 180°, and stays within `tol` of every sample it spans.
 */
export function fitArcChain(pts: Pt[], tol: number): Move[] {
  const moves: Move[] = [];
  const last = pts.length - 1;
  let i = 0;
  while (i < last) {
    let best: Move | null = null;
    let bestJ = i + 1;
    for (let j = i + 2; j <= last; j++) {
      const m = Math.floor((i + j) / 2);
      const c = circleThrough(pts[i], pts[m], pts[j]);
      if (!c) continue;
      let ok = true;
      for (let k = i + 1; k < j; k++) {
        if (Math.abs(Math.hypot(pts[k].x - c.cx, pts[k].y - c.cy) - c.r) > tol) {
          ok = false;
          break;
        }
      }
      // keep each arc ≤ 180°: the chord midpoint must lie on the far side of the centre from the arc midpoint
      const sweepOk = orient(pts[i], pts[j], { x: c.cx, y: c.cy }) * orient(pts[i], pts[j], pts[m]) <= 0;
      if (!ok || !sweepOk) break;
      best = { kind: 'arc', cw: orient(pts[i], pts[m], pts[j]) < 0, x: pts[j].x, y: pts[j].y, cx: c.cx, cy: c.cy };
      bestJ = j;
    }
    if (best) {
      moves.push(best);
      i = bestJ;
    } else {
      moves.push({ kind: 'line', x: pts[i + 1].x, y: pts[i + 1].y });
      i += 1;
    }
  }
  return moves;
}

function holeCut(
  hole: PatternHole,
  R: number,
  circ: number,
  toX: (z: number) => number,
  opts: Rt1000Options,
  label: string,
): { cut: MachineCut } | null {
  const comp = opts.kerfCompensation ? opts.kerf / 2 : 0;
  const r = Math.min(hole.diameter / 2, R * 0.999) - comp;
  if (!(r > 0.01)) {
    return null;
  }
  const xc = toX(hole.z);
  const yc = wrapY(hole.u, circ);
  const curve = exactHoleCurve(xc, yc, r, R);
  const start = curve[0];
  // A single circle about the hole centre is enough when the curve's stretch is within tolerance.
  let rMin = Infinity;
  let rMax = 0;
  for (const p of curve) {
    const d = Math.hypot(p.x - xc, p.y - yc);
    rMin = Math.min(rMin, d);
    rMax = Math.max(rMax, d);
  }
  const tol = Math.max(1e-4, opts.arcTolerance);
  if ((rMax - rMin) / 2 <= tol) {
    const rc = (rMin + rMax) / 2;
    // start on that circle at the −X extreme (it moves by at most `tol`)
    const startPt = { x: xc - rc, y: yc };
    const moves: Move[] = opts.splitFullCircles
      ? [
          { kind: 'arc', cw: true, x: 2 * xc - startPt.x, y: yc, cx: xc, cy: yc },
          { kind: 'arc', cw: true, x: startPt.x, y: startPt.y, cx: xc, cy: yc },
        ]
      : [{ kind: 'arc', cw: true, x: startPt.x, y: startPt.y, cx: xc, cy: yc }];
    return { cut: { label, kind: 'hole', start: startPt, moves } };
  }
  return { cut: { label, kind: 'hole', start, moves: fitArcChain(curve, tol) } };
}

function rectCut(
  c: PatternCut,
  circ: number,
  toX: (z: number) => number,
  opts: Rt1000Options,
  label: string,
): { cut: MachineCut | null; warning?: string } {
  const comp = opts.kerfCompensation ? opts.kerf / 2 : 0;
  const xa = toX(c.z0);
  const xb = toX(c.z1);
  let x0 = Math.min(xa, xb) + comp;
  let x1 = Math.max(xa, xb) - comp;
  const yc = wrapY(c.uCenter, circ);
  let y0 = yc - c.width / 2 + comp;
  let y1 = yc + c.width / 2 - comp;
  const kind = c.kind;
  const thinX = x1 - x0 <= 1e-4;
  const thinY = y1 - y0 <= 1e-4;
  if (thinX && thinY) {
    return { cut: null, warning: `${label}: window is no larger than the kerf in either direction and was skipped.` };
  }
  if (thinX) {
    // slot no wider than the kerf: one pass along its centreline
    const xm = (Math.min(xa, xb) + Math.max(xa, xb)) / 2;
    y0 = yc - c.width / 2 + comp;
    y1 = yc + c.width / 2 - comp;
    return { cut: { label, kind, start: { x: xm, y: y0 }, moves: [{ kind: 'line', x: xm, y: y1 }] } };
  }
  if (thinY) {
    const ym = yc;
    return { cut: { label, kind, start: { x: x0, y: ym }, moves: [{ kind: 'line', x: x1, y: ym }] } };
  }
  x0 = round4(x0);
  x1 = round4(x1);
  y0 = round4(y0);
  y1 = round4(y1);
  // pierce mid-way along the first circumferential edge, not at a corner
  const ym = round4((y0 + y1) / 2);
  // Rounded (oval / stadium) window: the kerf-compensated path is the same outline offset
  // inwards, so the fillet radius shrinks by the compensation. One closed path of lines and
  // clockwise arcs, with no sharp corners for the beam to dwell on.
  const rPath = Math.min(Math.max(0, (c.cornerRadius ?? 0) - comp), (x1 - x0) / 2, (y1 - y0) / 2);
  if (rPath > 1e-3) {
    const r = round4(rPath);
    const moves: Move[] = [];
    let cur: Pt = { x: x0, y: ym };
    const line = (x: number, y: number) => {
      if (Math.hypot(x - cur.x, y - cur.y) > 1e-4) moves.push({ kind: 'line', x, y });
      cur = { x, y };
    };
    const arc = (x: number, y: number, cx: number, cy: number) => {
      moves.push({ kind: 'arc', x, y, cx, cy, cw: true });
      cur = { x, y };
    };
    line(x0, y1 - r);
    arc(x0 + r, y1, x0 + r, y1 - r);
    line(x1 - r, y1);
    arc(x1, y1 - r, x1 - r, y1 - r);
    line(x1, y0 + r);
    arc(x1 - r, y0, x1 - r, y0 + r);
    line(x0 + r, y0);
    arc(x0, y0 + r, x0 + r, y0 + r);
    line(x0, ym);
    return { cut: { label, kind, start: { x: x0, y: ym }, moves } };
  }
  return {
    cut: {
      label,
      kind,
      start: { x: x0, y: ym },
      moves: [
        { kind: 'line', x: x0, y: y1 },
        { kind: 'line', x: x1, y: y1 },
        { kind: 'line', x: x1, y: y0 },
        { kind: 'line', x: x0, y: y0 },
        { kind: 'line', x: x0, y: ym },
      ],
    },
  };
}

const cutMinX = (cut: MachineCut) => Math.min(cut.start.x, ...cut.moves.map((m) => m.x));
const cutEnd = (cut: MachineCut): Pt => {
  const m = cut.moves[cut.moves.length - 1];
  return m ? { x: m.x, y: m.y } : cut.start;
};

/** The same cut moved by `dy` around the tube (a whole number of turns leaves the part unchanged). */
function shiftCutY(cut: MachineCut, dy: number): MachineCut {
  if (dy === 0) return cut;
  return {
    ...cut,
    start: { x: cut.start.x, y: cut.start.y + dy },
    moves: cut.moves.map((m) => (m.kind === 'arc' ? { ...m, y: m.y + dy, cy: m.cy + dy } : { ...m, y: m.y + dy })),
  };
}

/**
 * Order cuts to keep rotary travel short without changing any geometry.
 *
 * Cuts are taken row by row from the tip (rows = cuts that start at the same
 * axial position, e.g. one level of transmission slots). Within a row, the
 * cuts are visited around the tube in whichever direction and from whichever
 * cut gives the least rotation from the current position, so the row is
 * covered in less than one turn. Y is never unwound between rows: each cut is
 * moved by whole turns (±2πR, the same place on the tube) to sit next to the
 * previous one, which cylindrical interpolation (G07.1) allows.
 */
export function orderCuts(cuts: MachineCut[], circ: number): MachineCut[] {
  const rows = new Map<number, MachineCut[]>();
  for (const c of cuts) {
    const key = Math.round(cutMinX(c) * 1000);
    const row = rows.get(key);
    if (row) row.push(c);
    else rows.set(key, [c]);
  }
  const keys = [...rows.keys()].sort((a, b) => a - b);
  const wrap = (y: number) => ((y % circ) + circ) % circ;
  const out: MachineCut[] = [];
  let curY = 0;
  for (const key of keys) {
    const row = rows.get(key)!;
    // cyclic order of the row's cuts around the tube, by start angle
    const ring = row.map((c) => ({ c, a: wrap(c.start.y) })).sort((p, q) => p.a - q.a);
    const n = ring.length;
    let best: { cost: number; seq: number[] } | null = null;
    for (let s = 0; s < n; s++) {
      for (const dir of [1, -1]) {
        const seq: number[] = [];
        for (let k = 0; k < n; k++) seq.push((s + dir * k + n * k) % n);
        // rotation to reach the first cut (shortest way), then around the ring in `dir`
        const d0 = ring[seq[0]].a - wrap(curY);
        const first = d0 - circ * Math.round(d0 / circ);
        let cost = Math.abs(first);
        let end = curY + first;
        for (let k = 1; k < n; k++) {
          const step = (((dir * (ring[seq[k]].a - ring[seq[k - 1]].a)) % circ) + circ) % circ;
          cost += step;
          end += dir * step;
        }
        // Keep Y within about one turn of zero: drifting further would only have to be unwound later.
        cost += Math.max(0, Math.abs(end) - circ);
        if (!best || cost < best.cost - 1e-9) best = { cost, seq };
      }
    }
    for (const idx of best!.seq) {
      const c = ring[idx].c;
      const turns = Math.round((curY - c.start.y) / circ);
      const placed = shiftCutY(c, turns * circ);
      out.push(placed);
      curY = cutEnd(placed).y;
    }
  }
  return out;
}

/** Rapid and cutting travel of a program, mm (for comparing toolpaths). */
export function travelStats(cuts: MachineCut[]): { pierces: number; cutLength: number; rapidX: number; rapidY: number } {
  let pos: Pt = { x: 0, y: 0 };
  let cutLength = 0;
  let rapidX = 0;
  let rapidY = 0;
  for (const c of cuts) {
    rapidX += Math.abs(c.start.x - pos.x);
    rapidY += Math.abs(c.start.y - pos.y);
    let cur = c.start;
    for (const m of c.moves) {
      if (m.kind === 'line') {
        cutLength += Math.hypot(m.x - cur.x, m.y - cur.y);
      } else {
        const r = Math.hypot(cur.x - m.cx, cur.y - m.cy);
        let sweep = Math.atan2(m.y - m.cy, m.x - m.cx) - Math.atan2(cur.y - m.cy, cur.x - m.cx);
        if (m.cw && sweep >= -1e-12) sweep -= 2 * Math.PI;
        if (!m.cw && sweep <= 1e-12) sweep += 2 * Math.PI;
        cutLength += Math.abs(sweep) * r;
      }
      cur = m;
    }
    pos = cur;
  }
  return { pierces: cuts.length, cutLength, rapidX, rapidY };
}

/** Machine cuts for one tube, ordered from the tip with short rotary moves. */
export function tubeMachineCuts(pattern: TubePattern, opts: Rt1000Options): { cuts: MachineCut[]; warnings: string[] } {
  const R = pattern.radius;
  const circ = pattern.circumference;
  const L = pattern.length;
  const toX = (z: number) => (opts.xOrigin === 'tip' ? L - z : z);
  // Y = 0 on the centre of the (first) notch window, so the rotary starts on the cut side.
  const uRef = pattern.cuts.find((c) => c.kind === 'notch')?.uCenter ?? 0;
  const shifted = (u: number) => u - uRef;
  const warnings: string[] = [];
  const cuts: MachineCut[] = [];

  pattern.holes.forEach((h, i) => {
    const out = holeCut({ ...h, u: shifted(h.u) }, R, circ, toX, opts, `Cross-pin hole ${i + 1}`);
    if (!out) {
      warnings.push(`Cross-pin hole ${i + 1} is smaller than the kerf and was skipped.`);
      return;
    }
    cuts.push(out.cut);
  });
  let nNotch = 0;
  let nSlot = 0;
  for (const c of pattern.cuts) {
    const label = c.kind === 'notch' ? `Notch ${++nNotch}` : `Transmission slot ${++nSlot}`;
    if (c.width >= circ - 1e-6) {
      warnings.push(`${label} spans the full circumference and would part the tube; it was skipped.`);
      continue;
    }
    const out = rectCut({ ...c, uCenter: shifted(c.uCenter) }, circ, toX, opts, label);
    if (out.warning) warnings.push(out.warning);
    if (out.cut) cuts.push(out.cut);
  }

  const ordered = orderCuts(cuts, circ);
  cuts.splice(0, cuts.length, ...ordered);

  if (opts.partingCut) {
    // Always at the far end (X = tube length), after every other cut: X only ever increases, so
    // the tube never backs into the holder. With X0 at the proximal end this parts off the tip end.
    const xp = L;
    // start where the rotary already is (any angle works for a full ring)
    const y0 = cuts.length ? round4(cutEnd(cuts[cuts.length - 1]).y) : 0;
    cuts.push({
      label: '360 deg Parting Ring',
      kind: 'parting',
      start: { x: xp, y: y0 },
      moves: [{ kind: 'line', x: xp, y: y0 + circ + Math.max(0, opts.partingOverlap) }],
    });
  }
  return { cuts, warnings };
}

/** Emit the complete AcuNav II program for one tube. */
export function tubeToRt1000Gcode(
  pattern: TubePattern,
  options: Partial<Rt1000Options> = {},
  info: { projectName?: string; cutType?: 'chord' | 'radial' } = {},
): Rt1000Program {
  const opts: Rt1000Options = { ...DEFAULT_RT1000_OPTIONS, ...options };
  const { cuts, warnings } = tubeMachineCuts(pattern, opts);
  if (info.cutType === 'chord' && pattern.cuts.some((c) => c.kind === 'notch')) {
    warnings.push(
      'This design uses chord (flat-floor) notches. A radial laser beam cuts radial faces, so the notches will not match ' +
        'the designed section properties. Switch the cut profile to radial for laser cutting.',
    );
  }
  const R = pattern.radius;
  const sanitize = (s: string) =>
    s.replace(/[()\r\n]/g, ' ').replace(/[·•—–]/g, '-').replace(/⌀|Ø/g, 'D').replace(/[^\x20-\x7e]/g, '').trim();

  const out: string[] = [];
  out.push(`(CPPR Studio - Preco RT1000 / AcuNav II)`);
  if (info.projectName) out.push(`(Project: ${sanitize(info.projectName)})`);
  out.push(`(Part: ${sanitize(pattern.label)})`);
  out.push(
    `(Tube OD ${fmtCompact(2 * R)} mm, length ${fmtCompact(pattern.length)} mm, X0 at ${opts.xOrigin === 'tip' ? 'distal tip' : 'proximal end'}, ` +
      `Y = arc length on outer surface, Y0 at notch centre)`,
  );
  out.push(
    `(Kerf ${fmtCompact(opts.kerf)} mm ${opts.kerfCompensation ? 'compensated' : 'not compensated'}, hole arc tolerance ${fmtCompact(opts.arcTolerance)} mm)`,
  );
  out.push('G90 G21');
  out.push('G07.1A');
  out.push(`G53 X${fmtCompact(opts.g53X)} Z${fmtCompact(opts.g53Z)} V${fmtCompact(opts.g53V)}`);
  out.push('G90 G92 X0 Y0 Z0 V0');
  out.push('G64');
  out.push('M66');
  out.push(`G07.1A${fmtCompact(R)}`);

  let arcs = 0;
  let lines = 0;
  const holeArcCounts: number[] = [];
  cuts.forEach((cut, idx) => {
    const n = idx + 1;
    if (cut.kind === 'parting') out.push('(360 deg Parting Ring)');
    out.push(`G0 X${fmtCoord(cut.start.x)} Y${fmtCoord(cut.start.y)}`);
    out.push(`(Start of cut ${n} - ${sanitize(cut.label)})`);
    out.push('M74');
    out.push(`G4X${fmtCompact(opts.pierceDelayS)}`);
    out.push(`L${Math.round(opts.pierceL)}`);
    out.push('M96');
    out.push(`L${Math.round(opts.cutL)}`);
    // I/J are computed from the *rounded* start of each move so start and end radii agree after formatting.
    let cur = { x: round4(cut.start.x), y: round4(cut.start.y) };
    let nArcs = 0;
    for (const m of cut.moves) {
      const end = { x: round4(m.x), y: round4(m.y) };
      if (m.kind === 'line') {
        out.push(`G1 X${fmtCoord(end.x)} Y${fmtCoord(end.y)}`);
        lines++;
      } else {
        out.push(
          `${m.cw ? 'G2' : 'G3'} X${fmtCoord(end.x)} Y${fmtCoord(end.y)} I${fmtCoord(m.cx - cur.x)} J${fmtCoord(m.cy - cur.y)}`,
        );
        arcs++;
        nArcs++;
      }
      cur = end;
    }
    if (cut.kind === 'hole') holeArcCounts.push(nArcs);
    out.push(`(End of cut ${n})`);
    out.push('M97');
    out.push('M75');
  });

  out.push('M67');
  out.push('G07.1A');
  out.push('M30');
  if (cuts.length === 0) warnings.push('This tube has no laser cuts.');
  return {
    gcode: out.join('\r\n') + '\r\n',
    cuts,
    warnings,
    stats: { cuts: cuts.length, arcs, lines, holeArcCounts, ...(({ cutLength, rapidX, rapidY }) => ({ cutLength, rapidX, rapidY }))(travelStats(cuts)) },
  };
}
