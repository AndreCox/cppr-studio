import { describe, expect, it } from 'vitest';
import { LASER_DEMO, PRINTED_DEMO } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import { buildLaserPatterns, patternCutCount, type TubePattern } from '../src/core/fab/patterns';
import {
  DEFAULT_RT1000_OPTIONS,
  exactHoleCurve,
  fitArcChain,
  orderCuts,
  travelStats,
  tubeMachineCuts,
  tubeToRt1000Gcode,
  type MachineCut,
  type Pt,
} from '../src/core/export/gcodeRt1000';
import type { Project } from '../src/core/types';

function patternsFor(project: Project, segIndex = 0): TubePattern[] {
  const result = designProject(project);
  const seg = project.segments[segIndex];
  const res = result.segments.find((s) => s.segmentId === seg.id)!;
  return buildLaserPatterns(seg, res, true);
}

/** Laser demo with the tip cross-pin enabled (radial cuts, 4.02 / 3.5 mm nitinol). */
function laserWithPin(holeDiameter = 1.75): Project {
  const p = LASER_DEMO();
  p.segments[0] = { ...p.segments[0], tipFeature: { ...p.segments[0].tipFeature, enabled: true, holeDiameter } };
  return p;
}

interface Walk {
  cuts: { start: Pt; path: Pt[]; arcs: { s: Pt; e: Pt; c: Pt; cw: boolean }[] }[];
  lines: string[];
}

/** Minimal AcuNav interpreter: rapid → start of a cut, G1/G2/G3 inside M96…M97. */
function walk(gcode: string): Walk {
  const lines = gcode.split('\r\n').filter((l) => l.length > 0);
  const out: Walk = { cuts: [], lines };
  let pos: Pt = { x: 0, y: 0 };
  let cut: Walk['cuts'][number] | null = null;
  const num = (l: string, k: string) => {
    const m = l.match(new RegExp(`${k}(-?\\d+(?:\\.\\d+)?)`));
    return m ? Number(m[1]) : null;
  };
  for (const l of lines) {
    if (l.startsWith('(')) continue;
    if (l.startsWith('G0 ')) {
      pos = { x: num(l, 'X')!, y: num(l, 'Y')! };
    } else if (l === 'M96') {
      cut = { start: pos, path: [pos], arcs: [] };
    } else if (l === 'M97') {
      out.cuts.push(cut!);
      cut = null;
    } else if (/^G1 /.test(l)) {
      pos = { x: num(l, 'X')!, y: num(l, 'Y')! };
      cut?.path.push(pos);
    } else if (/^G[23] /.test(l)) {
      const e = { x: num(l, 'X')!, y: num(l, 'Y')! };
      const c = { x: pos.x + num(l, 'I')!, y: pos.y + num(l, 'J')! };
      cut?.arcs.push({ s: pos, e, c, cw: l.startsWith('G2') });
      // sample the arc for path checks
      const a0 = Math.atan2(pos.y - c.y, pos.x - c.x);
      let a1 = Math.atan2(e.y - c.y, e.x - c.x);
      const cw = l.startsWith('G2');
      if (cw && a1 >= a0 - 1e-12) a1 -= 2 * Math.PI;
      if (!cw && a1 <= a0 + 1e-12) a1 += 2 * Math.PI;
      const r = Math.hypot(pos.x - c.x, pos.y - c.y);
      for (let k = 1; k <= 64; k++) {
        const a = a0 + ((a1 - a0) * k) / 64;
        cut?.path.push({ x: c.x + r * Math.cos(a), y: c.y + r * Math.sin(a) });
      }
      pos = e;
    }
  }
  return out;
}

const distToPolyline = (p: Pt, poly: Pt[]) => {
  let best = Infinity;
  for (let i = 0; i < poly.length - 1; i++) {
    const a = poly[i];
    const b = poly[i + 1];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)));
  }
  return best;
};

describe('Preco RT1000 / AcuNav II program format', () => {
  const [outer] = patternsFor(LASER_DEMO());
  const prog = tubeToRt1000Gcode(outer, { g53X: -15, g53Z: -53.709, g53V: 11.7 }, { cutType: 'radial' });
  const code = prog.gcode.split('\r\n').filter((l) => l && !l.startsWith('('));

  it('uses the converter header, cylindrical interpolation on the tube radius and footer', () => {
    expect(code.slice(0, 7)).toEqual([
      'G90 G21',
      'G07.1A',
      'G53 X-15 Z-53.709 V11.7',
      'G90 G92 X0 Y0 Z0 V0',
      'G64',
      'M66',
      'G07.1A2.01',
    ]);
    expect(code.slice(-3)).toEqual(['M67', 'G07.1A', 'M30']);
    expect(prog.gcode).not.toMatch(/G07\.1Y/);
    expect(prog.gcode).not.toMatch(/G53[^\r\n]*Y/);
  });

  it('wraps every cut in M74 / G4 / L6 / M96 / L5 … M97 / M75, with no F or Z words', () => {
    const n = prog.stats.cuts;
    expect(n).toBe(outer.cuts.length);
    expect(code.filter((l) => l === 'M96').length).toBe(n);
    expect(code.filter((l) => l === 'M97').length).toBe(n);
    for (let i = 0; i < code.length; i++) {
      if (code[i] !== 'M74') continue;
      expect(code[i - 1]).toMatch(/^G0 X-?\d+\.\d{4} Y-?\d+\.\d{4}$/);
      expect(code.slice(i, i + 5)).toEqual(['M74', 'G4X0.2', 'L6', 'M96', 'L5']);
    }
    for (const l of code) {
      if (/^G[0-3] /.test(l)) expect(l).not.toMatch(/[FZA]/);
    }
    expect(prog.gcode).not.toMatch(/-0\.0000/);
    expect(/^[\x20-\x7e\r\n]*$/.test(prog.gcode)).toBe(true);
  });

  it('emits each notch as one closed, kerf-compensated window in arc-length Y', () => {
    const w = walk(prog.gcode);
    const k = DEFAULT_RT1000_OPTIONS.kerf;
    const notches = outer.cuts.filter((c) => c.kind === 'notch');
    expect(w.cuts.length).toBe(notches.length);
    for (const c of w.cuts) {
      const last = c.path[c.path.length - 1];
      expect(Math.hypot(last.x - c.start.x, last.y - c.start.y)).toBeLessThan(1e-9);
    }
    // the first cut is the notch nearest the distal tip (X0 at the tip)
    const tipNotch = notches[notches.length - 1];
    const xs = w.cuts[0].path.map((p) => p.x);
    const ys = w.cuts[0].path.map((p) => p.y);
    expect(Math.min(...xs)).toBeCloseTo(outer.length - tipNotch.z1 + k / 2, 3);
    expect(Math.max(...xs) - Math.min(...xs)).toBeCloseTo(tipNotch.z1 - tipNotch.z0 - k, 3);
    expect(Math.max(...ys) - Math.min(...ys)).toBeCloseTo(tipNotch.width - k, 3);
    // Y0 on the notch centre
    expect((Math.max(...ys) + Math.min(...ys)) / 2).toBeCloseTo(0, 3);
  });

  it('can place X0 at the proximal end and skip kerf compensation', () => {
    const p = tubeToRt1000Gcode(outer, { xOrigin: 'proximal', kerfCompensation: false });
    const w = walk(p.gcode);
    const firstNotch = outer.cuts.filter((c) => c.kind === 'notch')[0];
    expect(Math.min(...w.cuts[0].path.map((q) => q.x))).toBeCloseTo(firstNotch.z0, 3);
    expect(Math.max(...w.cuts[0].path.map((q) => q.x))).toBeCloseTo(firstNotch.z1, 3);
  });

  it('appends a 360° + overlap parting cut at the far end of the tube', () => {
    const p = tubeToRt1000Gcode(outer, { partingCut: true, partingOverlap: 0.35 });
    const lines = p.gcode.split('\r\n');
    const i = lines.indexOf('(360 deg Parting Ring)');
    expect(i).toBeGreaterThan(0);
    const g0 = lines[i + 1].match(/^G0 X(\S+) Y(\S+)$/)!;
    expect(g0[1]).toBe(outer.length.toFixed(4));
    const y0 = Number(g0[2]);
    const g1 = lines.slice(i).find((l) => l.startsWith('G1 '))!;
    expect(g1).toBe(`G1 X${outer.length.toFixed(4)} Y${(y0 + 2 * Math.PI * outer.radius + 0.35).toFixed(4)}`);
  });

  it('flags chord-notch designs as not laser-equivalent', () => {
    expect(tubeToRt1000Gcode(outer, {}, { cutType: 'chord' }).warnings.join(' ')).toMatch(/chord/i);
    expect(prog.warnings).toEqual([]);
  });
});

describe('cross-pin hole arcs follow the exact unrolled hole', () => {
  it('approximates the stretched intersection curve with G2 arcs within tolerance', () => {
    // 1.75 mm pin through the 3.5 mm inner tube: the unrolled hole is ≈4 % wider around the tube than
    // axially, far outside a single circle at 0.005 mm.
    const [, inner] = patternsFor(laserWithPin(1.75));
    expect(inner.holes.length).toBe(2);
    const tol = 0.005;
    const prog = tubeToRt1000Gcode(inner, { arcTolerance: tol });
    const w = walk(prog.gcode);
    const k = DEFAULT_RT1000_OPTIONS.kerf;
    const holeCuts = w.cuts.filter((c) => c.arcs.length > 0);
    expect(holeCuts.length).toBe(2);
    const circ = 2 * Math.PI * inner.radius;
    const uRef = inner.cuts.find((c) => c.kind === 'notch')!.uCenter;
    const wrap = (u: number) => ((((u + circ / 2) % circ) + circ) % circ) - circ / 2;
    const centres = inner.holes.map((h) => ({ x: inner.length - h.z, y: wrap(h.u - uRef) }));
    for (const c of holeCuts) {
      expect(c.arcs.length).toBeGreaterThan(1);
      expect(c.arcs.length).toBeLessThan(40);
      for (const a of c.arcs) {
        // start and end lie on the same circle after 4-decimal rounding
        const rs = Math.hypot(a.s.x - a.c.x, a.s.y - a.c.y);
        const re = Math.hypot(a.e.x - a.c.x, a.e.y - a.c.y);
        expect(Math.abs(rs - re)).toBeLessThan(2e-4);
        expect(a.cw).toBe(true);
      }
      // closed
      const last = c.arcs[c.arcs.length - 1].e;
      expect(Math.hypot(last.x - c.start.x, last.y - c.start.y)).toBeLessThan(1e-9);
      // every point of the emitted path is within tolerance of the exact (kerf-offset) curve
      const xs = c.path.map((p) => p.x);
      const ys = c.path.map((p) => p.y);
      const ctr = centres.reduce((a, b) => (Math.hypot(b.x - c.start.x, b.y - c.start.y) < Math.hypot(a.x - c.start.x, a.y - c.start.y) ? b : a));
      const exact = exactHoleCurve(ctr.x, ctr.y, 1.75 / 2 - k / 2, inner.radius, 4000);
      let worst = 0;
      for (const p of c.path) worst = Math.max(worst, distToPolyline(p, exact));
      expect(worst).toBeLessThan(tol + 2e-4);
      // and the hole really is wider around the tube than along it
      expect(Math.max(...ys) - Math.min(...ys)).toBeGreaterThan(1.02 * (Math.max(...xs) - Math.min(...xs)));
    }
    // the two openings are 180° (half a circumference) apart
    const centreY = holeCuts.map((c) => {
      const ys = c.path.map((p) => p.y);
      return (Math.max(...ys) + Math.min(...ys)) / 2;
    });
    const dy = Math.abs(centreY[0] - centreY[1]);
    expect(Math.abs(dy - Math.PI * inner.radius)).toBeLessThan(1e-3);
  });

  it('uses a single full-circle G2 when one circle is within tolerance, or two halves when asked', () => {
    const [, inner] = patternsFor(laserWithPin(1.75));
    const one = tubeToRt1000Gcode(inner, { arcTolerance: 0.1 });
    expect(one.stats.holeArcCounts).toEqual([1, 1]);
    const w = walk(one.gcode).cuts.find((c) => c.arcs.length > 0)!;
    const a = w.arcs[0];
    expect(a.e).toEqual(a.s);
    const split = tubeToRt1000Gcode(inner, { arcTolerance: 0.1, splitFullCircles: true });
    expect(split.stats.holeArcCounts).toEqual([2, 2]);
  });

  it('fitArcChain reproduces a true circle with a few arcs and stays continuous', () => {
    const pts: Pt[] = [];
    for (let i = 0; i <= 360; i++) {
      const a = Math.PI - (i * 2 * Math.PI) / 360;
      pts.push({ x: 5 + Math.cos(a), y: Math.sin(a) });
    }
    const moves = fitArcChain(pts, 1e-6);
    expect(moves.every((m) => m.kind === 'arc')).toBe(true);
    expect(moves.length).toBeLessThanOrEqual(3);
    const last = moves[moves.length - 1];
    expect(last.x).toBeCloseTo(4, 9);
    expect(last.y).toBeCloseTo(0, 9);
  });
});

describe('transmission slots', () => {
  it('cuts a slot no wider than the kerf as one pass along its centreline', () => {
    const p = PRINTED_DEMO();
    const idx = p.segments.findIndex((s) => s.transmission.pattern !== 'solid');
    const seg = p.segments[idx];
    p.segments[idx] = { ...seg, transmission: { ...seg.transmission, kerf: 0.025 } };
    const pats = patternsFor(p, idx);
    const pat = pats.find((q) => q.cuts.some((c) => c.kind === 'transmission'))!;
    const prog = tubeToRt1000Gcode(pat, { kerf: 0.025 });
    const slots = prog.cuts.filter((c) => c.kind === 'transmission');
    expect(slots.length).toBe(pat.cuts.filter((c) => c.kind === 'transmission').length);
    for (const s of slots) {
      expect(s.moves.length).toBe(1);
      expect(s.moves[0].x).toBeCloseTo(s.start.x, 9);
    }
  });

  it('outlines a slot wider than the kerf and keeps it in one piece across the seam', () => {
    const p = PRINTED_DEMO();
    const idx = p.segments.findIndex((s) => s.transmission.pattern !== 'solid');
    const pats = patternsFor(p, idx);
    const pat = pats.find((q) => q.cuts.some((c) => c.kind === 'transmission'))!;
    const prog = tubeToRt1000Gcode(pat, { kerf: 0.1 });
    const slots = prog.cuts.filter((c) => c.kind === 'transmission');
    // no seam splitting: one machine cut per designed slot, even though `regions` splits some at u = 0
    expect(slots.length).toBe(pat.cuts.filter((c) => c.kind === 'transmission').length);
    expect(pat.regions.filter((r) => r.kind === 'transmission').length).toBeGreaterThanOrEqual(slots.length);
    for (const s of slots) expect(s.moves.length).toBe(5);
  });
});

describe('cut ordering', () => {
  it('cuts the same windows with far less rotation and keeps Y within about a turn', () => {
    const p = PRINTED_DEMO();
    const idx = p.segments.findIndex((s) => s.transmission.pattern !== 'solid');
    const pat = patternsFor(p, idx).find((q) => q.cuts.some((c) => c.kind === 'transmission'))!;
    const circ = pat.circumference;
    const { cuts } = tubeMachineCuts(pat, { ...DEFAULT_RT1000_OPTIONS, kerf: 0.1 });
    // baseline: the old X-then-Y order with every cut wrapped into one turn
    const wrapCut = (c: MachineCut): MachineCut => {
      const dy = Math.round(c.start.y / circ) * circ;
      return { ...c, start: { x: c.start.x, y: c.start.y - dy }, moves: c.moves.map((m) => (m.kind === 'arc' ? { ...m, y: m.y - dy, cy: m.cy - dy } : { ...m, y: m.y - dy })) };
    };
    const minX = (c: MachineCut) => Math.min(c.start.x, ...c.moves.map((m) => m.x));
    const naive = cuts.map(wrapCut).sort((a, b) => (Math.abs(minX(a) - minX(b)) > 1e-6 ? minX(a) - minX(b) : a.start.y - b.start.y));
    const before = travelStats(naive);
    const after = travelStats(cuts);
    expect(after.pierces).toBe(before.pierces);
    expect(after.cutLength).toBeCloseTo(before.cutLength, 6);
    expect(after.rapidY).toBeLessThan(0.75 * before.rapidY);
    // same set of windows, up to whole turns around the tube
    const sig = (c: MachineCut) => {
      const w = wrapCut(c);
      return [w.start.x, ((w.start.y % circ) + circ) % circ, ...w.moves.map((m) => m.x)].map((v) => v.toFixed(3)).join(',');
    };
    expect(cuts.map(sig).sort()).toEqual(naive.map(sig).sort());
    // cuts still go from the tip outward, and Y never drifts far
    for (let i = 1; i < cuts.length; i++) expect(minX(cuts[i])).toBeGreaterThanOrEqual(minX(cuts[i - 1]) - 1e-6);
    const ys = cuts.flatMap((c) => [c.start.y, ...c.moves.map((m) => m.y)]);
    expect(Math.max(...ys.map(Math.abs))).toBeLessThan(2.5 * circ);
  });

  it('orderCuts keeps an already-ordered single row', () => {
    const mk = (y: number): MachineCut => ({ label: '', kind: 'transmission', start: { x: 1, y }, moves: [{ kind: 'line', x: 1, y: y + 1 }] });
    const out = orderCuts([mk(0), mk(5), mk(10)], 40);
    expect(out.map((c) => c.start.y)).toEqual([0, 5, 10]);
  });
});

describe('X never backtracks between cuts (tube holder clearance)', () => {
  const projects: [string, Project][] = [
    ['laser demo + pin', laserWithPin(1.75)],
    ['printed demo', PRINTED_DEMO()],
  ];
  for (const [name, project] of projects) {
    it(`${name}: rapids only move forward in X; within a cut X goes back by at most that window's own length`, () => {
      const result = designProject(project);
      for (const seg of project.segments) {
        const res = result.segments.find((s) => s.segmentId === seg.id);
        if (!res) continue;
        for (const pat of buildLaserPatterns(seg, res, true)) {
          for (const xOrigin of ['tip', 'proximal'] as const) {
            const prog = tubeToRt1000Gcode(pat, { xOrigin, partingCut: true });
            let x = 0;
            let cutStartX = 0;
            let cutMaxX = 0;
            for (const l of prog.gcode.split('\r\n')) {
              const m = l.match(/^G([0-3]) X(-?[\d.]+)/);
              if (!m) continue;
              const nx = Number(m[2]);
              if (m[1] === '0') {
                expect(nx).toBeGreaterThanOrEqual(x - 1e-3);
                cutStartX = nx;
                cutMaxX = nx;
              } else {
                cutMaxX = Math.max(cutMaxX, nx);
                expect(nx).toBeGreaterThanOrEqual(cutStartX - 1e-3);
              }
              x = nx;
            }
            expect(cutMaxX).toBeGreaterThan(0);
          }
        }
      }
    });
  }
});

describe('displayed cut count', () => {
  it('matches the G-code pierces even when windows cross the 0°/360° seam', () => {
    const p = PRINTED_DEMO();
    p.segments.forEach((_seg, i) => {
      for (const pat of patternsFor(p, i)) {
        const prog = tubeToRt1000Gcode(pat, {});
        expect(patternCutCount(pat)).toBe(prog.stats.cuts);
        expect(pat.meta.cutCount).toBe(prog.stats.cuts);
      }
    });
    // the outer-tube notches straddle the seam, so the drawn outlines outnumber the cuts
    const outer = patternsFor(p, 0)[0];
    expect(outer.regions.length).toBeGreaterThan(outer.cuts.length);
  });
});
