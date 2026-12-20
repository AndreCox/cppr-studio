import { describe, expect, it } from 'vitest';
import { PRINTED_DEMO, defaultShape, makeSegment } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import { cardanPlaneRecurrence, resolveCornerRadius, transmissionDesign } from '../src/core/fab/transmission';
import { estimateTransmissionStiffness } from '../src/core/fab/transmissionOpt';
import { buildLaserPatterns, patternToDxf, patternToSvg, regionOutline, roundedRectOutline } from '../src/core/fab/patterns';
import { buildSegmentTubes } from '../src/core/fab/build';
import { expandRoundedNotch } from '../src/core/fab/tubeMesh';
import { tubeToRt1000Gcode } from '../src/core/export/gcodeRt1000';
import { MATERIALS, findMaterial } from '../src/core/materials';
import { normalizeProject } from '../src/state/useProject';
import type { Project, SegmentConfig } from '../src/core/types';

const DEG = Math.PI / 180;
type P = { u: number; z: number };

/** Orthogonal oval transmission on a nitinol pair whose inner tube is OD 5.001 / wall 0.239. */
const ovalSeg = (tx: Partial<SegmentConfig['transmission']> = {}): SegmentConfig => {
  const base = makeSegment({
    outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
    innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
    shape: defaultShape('constant', 0.02),
  });
  return {
    ...base,
    transmission: {
      ...base.transmission,
      length: 40,
      pattern: 'cardan_oval',
      innerPattern: 'same',
      kerf: 1.4,
      pitch: 2.2,
      separationDeg: 10,
      riffleDeg: 90,
      cutsPerRev: 2,
      cornerRadius: 0,
      maxCurvature: 0.02,
      ...tx,
    },
  };
};

const segmentsIntersect = (a: P, b: P, c: P, d: P) => {
  const o = (p: P, q: P, r: P) => (q.u - p.u) * (r.z - p.z) - (q.z - p.z) * (r.u - p.u);
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
  return ((d1 > 1e-12 && d2 < -1e-12) || (d1 < -1e-12 && d2 > 1e-12)) && ((d3 > 1e-12 && d4 < -1e-12) || (d3 < -1e-12 && d4 > 1e-12));
};

const isSimple = (poly: P[]) => {
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      if (segmentsIntersect(poly[i], poly[(i + 1) % n], poly[j], poly[(j + 1) % n])) return false;
    }
  }
  return true;
};

const area = (poly: P[]) => {
  let s = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    s += a.u * b.z - b.u * a.z;
  }
  return s / 2;
};

const openEdges = (mesh: { positions: number[]; triangles: number[] }) => {
  const directed = new Map<string, number>();
  const undirected = new Set<string>();
  const q = mesh.positions;
  const key = (i: number) => `${q[i * 3].toFixed(4)},${q[i * 3 + 1].toFixed(4)},${q[i * 3 + 2].toFixed(4)}`;
  for (let t = 0; t < mesh.triangles.length; t += 3) {
    const k = [0, 1, 2].map((j) => key(mesh.triangles[t + j]));
    for (let e = 0; e < 3; e++) {
      const a = k[e];
      const b = k[(e + 1) % 3];
      directed.set(`${a}->${b}`, (directed.get(`${a}->${b}`) ?? 0) + 1);
      undirected.add(a < b ? `${a}|${b}` : `${b}|${a}`);
    }
  }
  let open = 0;
  for (const ek of undirected) {
    const [a, b] = ek.split('|');
    if ((directed.get(`${a}->${b}`) ?? 0) !== 1 || (directed.get(`${b}->${a}`) ?? 0) !== 1) open++;
  }
  return open;
};

describe('orthogonal oval (Cardan) transmission', () => {
  const nitinol = findMaterial(MATERIALS, 'nitinol');

  it('round-trips through .cppr.json and loads older files without a corner radius', () => {
    const old = PRINTED_DEMO() as unknown as { segments: { transmission: Record<string, unknown> }[] };
    for (const s of old.segments) delete s.transmission.cornerRadius;
    const loaded = normalizeProject(JSON.parse(JSON.stringify(old)))!;
    for (const s of loaded.segments) {
      expect(s.transmission.cornerRadius).toBe(0);
      expect(s.transmission.pattern).not.toBe('cardan_oval');
    }

    const saved: Project = { ...PRINTED_DEMO(), segments: [ovalSeg({ cornerRadius: 0.35, innerPattern: 'cardan_oval' })] };
    const back = normalizeProject(JSON.parse(JSON.stringify(saved)))!;
    expect(back.segments[0].transmission).toEqual(saved.segments[0].transmission);
    expect(back.segments[0].transmission.pattern).toBe('cardan_oval');
    expect(back.segments[0].transmission.innerPattern).toBe('cardan_oval');
    expect(back.segments[0].transmission.cornerRadius).toBe(0.35);

    const bad = JSON.parse(JSON.stringify(saved));
    bad.segments[0].transmission.cornerRadius = -2;
    expect(normalizeProject(bad)!.segments[0].transmission.cornerRadius).toBe(0);
  });

  it('places two opposing rounded cutouts per ring, rotated 90° ring to ring', () => {
    const cfg = ovalSeg();
    const d = transmissionDesign(cfg, 'inner');
    const R = 5.001 / 2;
    const span = Math.PI - 10 * DEG;
    const rings = d.meta.segments;
    expect(rings).toBe(Math.floor((40 - 2 * 0.5 - 1.4) / 2.2) + 1);
    expect(d.cuts).toHaveLength(2 * rings);
    expect(d.meta.slotsPerRev).toBe(2);
    expect(d.meta.postDeg).toBeCloseTo(10, 9);
    expect(d.meta.slotAngleDeg).toBeCloseTo(170, 9);
    // auto corner radius = kerf / 2 (full stadium), since kerf / 2 < half the arc length
    expect(resolveCornerRadius(0, 1.4, R * span)).toBeCloseTo(0.7, 12);
    for (let i = 0; i < rings; i++) {
      const [a, b] = [d.cuts[2 * i], d.cuts[2 * i + 1]];
      const theta0 = ((i * 90) % 360) * DEG;
      expect(a.angleCenter).toBeCloseTo(theta0, 9);
      expect(b.angleCenter).toBeCloseTo((theta0 + Math.PI) % (2 * Math.PI), 9);
      expect(a.angleSpan).toBeCloseTo(span, 12);
      expect(a.cornerRadius).toBeCloseTo(0.7, 12);
      expect(a.z1 - a.z0).toBeCloseTo(1.4, 12);
      if (i > 0) expect(a.z0 - d.cuts[2 * i - 2].z0).toBeCloseTo(2.2, 9);
    }
    // a corner radius larger than the cutout allows is clamped; a small one is kept
    expect(transmissionDesign(ovalSeg({ cornerRadius: 5 }), 'inner').cuts[0].cornerRadius).toBeCloseTo(0.7, 12);
    expect(transmissionDesign(ovalSeg({ cornerRadius: 0.2 }), 'inner').cuts[0].cornerRadius).toBeCloseTo(0.2, 12);
    expect(cardanPlaneRecurrence(90)).toBe(2);
    expect(cardanPlaneRecurrence(0)).toBe(1);
  });

  it('gives valid closed, simple, non-overlapping cutout contours (OD 5.001, wall 0.239)', () => {
    const cfg = ovalSeg();
    const res = designProject({ ...PRINTED_DEMO(), segments: [cfg] }).segments[0];
    const pat = buildLaserPatterns(cfg, res, true).find((p) => p.tube === 'inner')!;
    const circ = pat.circumference;
    const tx = pat.regions.filter((r) => r.kind === 'transmission');
    const k = 1.4, rc = 0.7;
    const L = (Math.PI - 10 * DEG) * (5.001 / 2);

    // Whole-cutout outline: closed stadium of the right area, inside its box, simple.
    const whole = roundedRectOutline(0, L, 0, k, rc);
    expect(isSimple(whole)).toBe(true);
    expect(Math.abs(area(whole) - (L * k - (4 - Math.PI) * rc * rc))).toBeLessThan(0.01 * L * k);
    expect(area(whole)).toBeGreaterThan(0);

    // Every drawn piece (incl. seam-split ones) is simple, lies on the tube, and pieces in
    // the same z band never overlap circumferentially.
    for (const r of tx) {
      const poly = regionOutline(r);
      expect(poly.length).toBeGreaterThanOrEqual(3);
      expect(isSimple(poly)).toBe(true);
      expect(area(poly)).toBeGreaterThan(0);
      for (const pt of poly) {
        expect(pt.u).toBeGreaterThanOrEqual(-1e-9);
        expect(pt.u).toBeLessThanOrEqual(circ + 1e-9);
        expect(pt.z).toBeGreaterThanOrEqual(r.z0 - 1e-9);
        expect(pt.z).toBeLessThanOrEqual(r.z1 + 1e-9);
      }
    }
    for (let i = 0; i < tx.length; i++) {
      for (let j = i + 1; j < tx.length; j++) {
        const a = tx[i], b = tx[j];
        const zOverlap = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
        if (zOverlap <= 1e-9) continue;
        const uOverlap = Math.min(a.u1, b.u1) - Math.max(a.u0, b.u0);
        expect(uOverlap).toBeLessThanOrEqual(1e-9);
      }
    }
    // Hinges between the two cutouts of a ring: two gaps of R·10° at the outer surface.
    const ring0 = pat.cuts.filter((c) => c.kind === 'transmission').slice(0, 2);
    for (const c of ring0) expect(c.width).toBeCloseTo(L, 9);
    expect(ring0.every((c) => c.cornerRadius === rc)).toBe(true);

    // SVG / DXF carry the rounded outlines (many vertices, not 4-corner rectangles).
    const svg = patternToSvg([pat], 'oval', 'test');
    expect(svg).toMatch(/<path d="M [^"]*( L [^"]*){20,} Z"/);
    const dxf = patternToDxf([pat]);
    expect(dxf).toContain('LWPOLYLINE');
  });

  it('cuts each cutout as one closed line + arc path and builds a watertight mesh', () => {
    const cfg = ovalSeg();
    const res = designProject({ ...PRINTED_DEMO(), segments: [cfg] }).segments[0];
    const pat = buildLaserPatterns(cfg, res, true).find((p) => p.tube === 'inner')!;
    const d = transmissionDesign(cfg, 'inner');
    const prog = tubeToRt1000Gcode(pat, {});
    const txBlocks = prog.gcode.split('(Start of cut ').slice(1).filter((b) => b.includes('Transmission slot'));
    expect(txBlocks).toHaveLength(d.cuts.length);
    for (const block of txBlocks) {
      const body = block.split('\nG0 ')[0];
      expect((body.match(/^G2 /gm) ?? []).length).toBe(4);
      expect(body).not.toMatch(/^G3 /m);
    }

    const full = buildSegmentTubes(cfg, res, { includeTransmission: true });
    const noTx = buildSegmentTubes({ ...cfg, transmission: { ...cfg.transmission, pattern: 'solid' } }, res, { includeTransmission: true });
    const mesh = full.inner.mesh;
    expect(openEdges(mesh)).toBe(0);
    expect(mesh.volume).toBeGreaterThan(0);
    // Radial cut: removed volume = unrolled outer-surface area × (Ro² − Ri²) / (2 Ro).
    const Ro = 5.001 / 2, Ri = Ro - 0.239, k = 1.4, rc = 0.7;
    const L = (Math.PI - 10 * DEG) * Ro;
    const removed = d.cuts.length * (L * k - (4 - Math.PI) * rc * rc) * ((Ro * Ro - Ri * Ri) / (2 * Ro));
    const ratio = (noTx.inner.mesh.volume - mesh.volume) / removed;
    expect(ratio).toBeGreaterThan(0.99);
    expect(ratio).toBeLessThan(1.01);

    // STEP cut tools: the stacked sectors cover the cutout height exactly, without gaps.
    const steps = expandRoundedNotch({ zCenter: 10, h: 1.4, g: L / 2, cutAngle: 0, cutType: 'radial', cornerRadius: 0.7 }, 8);
    expect(steps.length).toBe(16);
    expect(steps[0].zCenter - steps[0].h / 2).toBeCloseTo(9.3, 12);
    expect(steps[steps.length - 1].zCenter + steps[steps.length - 1].h / 2).toBeCloseTo(10.7, 12);
    for (let i = 1; i < steps.length; i++) {
      expect(steps[i].zCenter - steps[i].h / 2).toBeCloseTo(steps[i - 1].zCenter + steps[i - 1].h / 2, 12);
    }
  });

  it('matches the planar hinge formulas for square cutouts and no riffle', () => {
    const cfg = ovalSeg({ riffleDeg: 0, cornerRadius: 1e-9 });
    const s = estimateTransmissionStiffness(cfg, 'inner', nitinol);
    const Ro = 5.001 / 2, Ri = Ro - 0.239, E = nitinol.E;
    const psi = 5 * DEG;
    const d4 = Ro ** 4 - Ri ** 4;
    const In = (d4 / 2) * (psi - Math.sin(psi) * Math.cos(psi));
    const I0 = (Math.PI * d4) / 4;
    const An = 2 * psi * (Ro * Ro - Ri * Ri);
    const A0 = Math.PI * (Ro * Ro - Ri * Ri);
    const k = 1.4, p = 2.2;
    const eiSoft = (E * p) / (k / In + (p - k) / I0);
    expect(s.eiRangeStar![0] * s.EI0).toBeCloseTo(eiSoft, -1);
    expect(s.AE / ((E * p) / (k / An + (p - k) / A0))).toBeCloseTo(1, 6);
    expect(s.hingeEffectiveLength!).toBeCloseTo(1.4, 2);
  });

  it('rounded roots shorten the compliant length and stiffen the hinge', () => {
    const square = estimateTransmissionStiffness(ovalSeg({ cornerRadius: 1e-9 }), 'inner', nitinol);
    const round = estimateTransmissionStiffness(ovalSeg(), 'inner', nitinol);
    expect(round.hingeEffectiveLength!).toBeLessThan(0.8 * 1.4);
    expect(round.EI).toBeGreaterThan(square.EI);
    expect(round.peakStrain).toBeGreaterThan(square.peakStrain);
    // A 90° riffle is exactly isotropic: the two orthogonal rings' compliances sum to Cn + Cs.
    expect(round.eiRangeStar![0] / round.eiStar).toBeCloseTo(1, 9);
    expect(round.eiRangeStar![1] / round.eiStar).toBeCloseTo(1, 9);
    const golden = estimateTransmissionStiffness(ovalSeg({ riffleDeg: 68.75 }), 'inner', nitinol);
    expect(golden.eiRangeStar![0]).toBeLessThan(golden.eiStar);
    expect(golden.eiRangeStar![1]).toBeGreaterThan(golden.eiStar);
  });

  it('EI falls monotonically as the separation narrows or kerf / pitch grows', () => {
    const ei = (tx: Partial<SegmentConfig['transmission']>) =>
      estimateTransmissionStiffness(ovalSeg(tx), 'inner', nitinol).EI;
    const seps = [40, 30, 20, 15, 10, 7, 5, 3];
    const bySep = seps.map((separationDeg) => ei({ separationDeg }));
    for (let i = 1; i < bySep.length; i++) expect(bySep[i]).toBeLessThan(bySep[i - 1]);

    for (const cornerRadius of [0, 0.3]) {
      const kerfs = [0.8, 1.0, 1.2, 1.4, 1.6, 1.8];
      const byKerf = kerfs.map((kerf) => ei({ kerf, pitch: 2.2, cornerRadius }));
      for (let i = 1; i < byKerf.length; i++) expect(byKerf[i]).toBeLessThan(byKerf[i - 1]);
      const pitches = [4, 3.2, 2.6, 2.2, 1.9, 1.6];
      const byPitch = pitches.map((pitch) => ei({ kerf: 1.4, pitch, cornerRadius }));
      for (let i = 1; i < byPitch.length; i++) expect(byPitch[i]).toBeLessThan(byPitch[i - 1]);
    }
  });

  it('flags hinges and rings narrower than the minimum backbone, and excess strain', () => {
    const run = (tx: Partial<SegmentConfig['transmission']>, extra: Partial<SegmentConfig> = {}) =>
      designProject({ ...PRINTED_DEMO(), segments: [{ ...ovalSeg(tx), ...extra }] }).segments[0];
    const ok = run({ maxCurvature: 0.008 }, { minBackbone: 0.2 });
    expect(ok.warnings.filter((w) => w.startsWith('Orthogonal oval'))).toEqual([]);
    expect(ok.info.some((s) => s.includes('orthogonal oval rings'))).toBe(true);

    const thin = run({ separationDeg: 3 }, { minBackbone: 0.2 });
    expect(thin.warnings.some((w) => w.includes('hinges are') && w.includes('minimum backbone'))).toBe(true);
    const tightRing = run({ pitch: 1.5 }, { minBackbone: 0.2 });
    expect(tightRing.warnings.some((w) => w.includes('solid rings are'))).toBe(true);
    const strained = run({ separationDeg: 60, maxCurvature: 0.06 }, { minBackbone: 0.2 });
    expect(strained.warnings.some((w) => w.includes('exceeds the') && w.includes('strain limit'))).toBe(true);
  });
});

describe('rounded active-notch corners', () => {
  it('cuts filleted notch windows, keeps the mesh watertight, and loads 0 for old files', () => {
    const base = makeSegment({
      outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
      innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
      shape: defaultShape('constant', 0.02),
      cutType: 'radial',
    });
    const cfg: SegmentConfig = { ...base, notchCornerRadius: 0.3, transmission: { ...base.transmission, pattern: 'solid', length: 10 } };
    const res = designProject({ ...PRINTED_DEMO(), segments: [cfg] }).segments[0];
    const pat = buildLaserPatterns(cfg, res, true)[0];
    const notches = pat.cuts.filter((c) => c.kind === 'notch');
    expect(notches.length).toBe(res.notches.length);
    for (const c of notches) expect(c.cornerRadius).toBeCloseTo(0.3, 12);
    const g = tubeToRt1000Gcode(pat, {}).gcode;
    const blocks = g.split('(Start of cut ').slice(1).filter((b) => b.startsWith(String(b.match(/^\d+/)?.[0])) && b.includes('Notch'));
    expect(blocks.length).toBe(notches.length);
    for (const b of blocks) expect((b.split('\nG0 ')[0].match(/^G2 /gm) ?? []).length).toBe(4);

    const tubes = buildSegmentTubes(cfg, res, { includeTransmission: true });
    const sharp = buildSegmentTubes({ ...cfg, notchCornerRadius: 0 }, res, { includeTransmission: true });
    expect(openEdges(tubes.outer.mesh)).toBe(0);
    expect(openEdges(tubes.inner.mesh)).toBe(0);
    // fillets leave material in the corners: (4 − π) r² of surface per notch (the mesh steps
    // each fillet in 6, so it holds ~95 % of that sliver; the G-code uses exact arcs)
    const Ro = 5.994 / 2, Ri = Ro - 0.254;
    const added = notches.length * (4 - Math.PI) * 0.09 * ((Ro * Ro - Ri * Ri) / (2 * Ro));
    expect((tubes.outer.mesh.volume - sharp.outer.mesh.volume) / added).toBeGreaterThan(0.9);
    expect((tubes.outer.mesh.volume - sharp.outer.mesh.volume) / added).toBeLessThan(1.05);

    const old = PRINTED_DEMO();
    expect(normalizeProject(JSON.parse(JSON.stringify(old)))!.segments[0].notchCornerRadius).toBe(0);
  });
});
