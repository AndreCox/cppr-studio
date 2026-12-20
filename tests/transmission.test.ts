import { describe, expect, it } from 'vitest';
import { PRINTED_DEMO, PAPER_NITINOL, defaultShape, makeSegment } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import {
  effectiveTransmissionPattern,
  planeMod180,
  planarMisalignmentDeg,
  transmissionDesign,
  upstreamBendPlanesDeg,
} from '../src/core/fab/transmission';
import { assembleRobot } from '../src/core/design/robot';
import { normalizeProject } from '../src/state/useProject';
import { tubeToRt1000Gcode } from '../src/core/export/gcodeRt1000';
import type { Project, SegmentConfig } from '../src/core/types';
import { estimateTransmissionStiffness, optimizeTransmission } from '../src/core/fab/transmissionOpt';
import { MATERIALS, findMaterial } from '../src/core/materials';
import { buildLaserPatterns } from '../src/core/fab/patterns';
import { buildSegmentTubes } from '../src/core/fab/build';

describe('transmission pattern geometry', () => {
  const cfg = PRINTED_DEMO().segments[1];
  const d = transmissionDesign(cfg, 'outer');

  it('uses multiple short staggered circumferential slots per revolution', () => {
    expect(d.meta.pattern).toBe('discrete');
    expect(d.meta.slotsPerRev).toBe(4);
    // n=4, alpha=30, beta=20 -> S = (180 - 30 + 3*20)/4 = 52.5 deg, W = S - 2*beta = 12.5 deg
    expect(d.meta.slotAngleDeg).toBeCloseTo(52.5, 5);
    expect(d.meta.postDeg).toBeCloseTo(30, 5);
    expect(d.meta.bridgeDeg).toBeCloseTo(12.5, 5);
    expect(d.meta.segments).toBeGreaterThan(10);
    expect(d.meta.levels).toBe(3);
    // no slot is a nearly-full-circle band any more
    for (const c of d.cuts) {
      expect(c.angleSpan).toBeLessThan(Math.PI * 0.5);
      expect(c.angleSpan).toBeGreaterThan(0.2);
    }
  });

  it('staggers consecutive rows within each segment while preserving continuous posts', () => {
    const zVals = Array.from(new Set(d.cuts.map((c) => Number(c.z0.toFixed(6))))).sort((a, b) => a - b);
    const row0 = d.cuts.filter((c) => Math.abs(c.z0 - zVals[0]) < 1e-6);
    const row1 = d.cuts.filter((c) => Math.abs(c.z0 - zVals[1]) < 1e-6);
    expect(row0).toHaveLength(4);
    expect(row1).toHaveLength(4);
    const deg = (r: number) => (r * 180) / Math.PI;
    const shift = d.meta.slotAngleDeg - 20; // S - beta = 32.5 deg
    const expectedShift = row0[0].angleCenter + (shift * Math.PI) / 180;
    const minDiff = Math.min(
      ...row1.map((c) => {
        const diff = Math.abs(c.angleCenter - expectedShift) % (2 * Math.PI);
        return Math.min(diff, 2 * Math.PI - diff);
      }),
    );
    expect(deg(minDiff)).toBeLessThan(1e-4);

    // Posts centred at 0° and 180° (half-width α/2 = 15°) stay completely uncut across all rows of segment 0
    const seg0Rows = zVals.slice(0, d.meta.levels);
    for (const postCenter of [0, Math.PI]) {
      for (const zr of seg0Rows) {
        const row = d.cuts.filter((c) => Math.abs(c.z0 - zr) < 1e-6);
        for (const c of row) {
          let dist = Math.abs(c.angleCenter - postCenter) % (2 * Math.PI);
          if (dist > Math.PI) dist = 2 * Math.PI - dist;
          expect(dist - c.angleSpan / 2).toBeGreaterThanOrEqual((15 - 1e-4) * (Math.PI / 180));
        }
      }
    }
  });

  it('conserves the circumference of each row', () => {
    const rowZ = d.cuts[0].z0;
    const row = d.cuts.filter((c) => Math.abs(c.z0 - rowZ) < 1e-9);
    expect(row).toHaveLength(4);
    const slots = row.reduce((a, c) => a + c.angleSpan, 0);
    // In staggered Fig. 4 rows: 2α + n·W + (n-2)·β = 2π - n·S (each row has α + (S-β) at posts, (n-2) interior bridges W)
    const remaining = 2 * Math.PI - slots;
    const n = d.meta.slotsPerRev;
    const alpha = (d.meta.postDeg * Math.PI) / 180;
    const W = (d.meta.bridgeDeg * Math.PI) / 180;
    const S = (d.meta.slotAngleDeg * Math.PI) / 180;
    const beta = (S - W) / 2;
    const expectedRemaining = 2 * alpha + (n - 2) * W + 2 * (S - beta);
    expect(remaining).toBeCloseTo(expectedRemaining, 6);
  });

  it('warns when the solid inter-segment gap is below 15% of tube OD', () => {
    const thinGap = makeSegment({
      outerTube: { od: 10, wall: 1, materialId: 'nylon910' },
      transmission: { ...cfg.transmission, gap: 0.5 }, // 5% of OD
    });
    const td = transmissionDesign(thinGap, 'outer');
    expect(td.notes.join(' ')).toMatch(/15%|warp/i);
  });

  it('keeps a solid proximal lead-in and fits within the transmission length', () => {
    expect(d.meta.leadIn).toBeGreaterThan(0);
    expect(Math.min(...d.cuts.map((c) => c.z0))).toBeGreaterThanOrEqual(d.meta.leadIn - 1e-9);
    expect(Math.max(...d.cuts.map((c) => c.z1))).toBeLessThanOrEqual(cfg.transmission.length + 1e-9);
  });

  it('reports a printable minimum feature for the printed demo', () => {
    expect(d.meta.minFeature).toBeGreaterThanOrEqual(0.4);
  });

  it('warns when the transmission features are laser-scale only', () => {
    const laser = makeSegment({
      transmission: { ...cfg.transmission, kerf: 0.08, pitch: 0.35, levels: 6, cutsPerRev: 6, separationDeg: 15, overlapDeg: 15 },
    });
    const ld = transmissionDesign(laser, 'outer');
    expect(ld.meta.minFeature).toBeLessThan(0.4);
    expect(ld.notes.join(' ')).toMatch(/FDM|0\.4 mm/);
  });
});

describe('laser pattern output for the transmission', () => {
  const project = PRINTED_DEMO();
  const result = designProject(project);
  const cfg = project.segments[1];
  const res = result.segments[1];
  const patterns = buildLaserPatterns(cfg, res, true);

  it('emits short slot rectangles, not giant wrapped bands', () => {
    for (const p of patterns) {
      const tx = p.regions.filter((r) => r.kind === 'transmission');
      expect(tx.length).toBeGreaterThan(100);
      const maxWidth = Math.max(...tx.map((r) => r.u1 - r.u0));
      expect(maxWidth / p.circumference).toBeLessThan(0.3);
      const minWidth = Math.min(...tx.map((r) => r.u1 - r.u0));
      expect(minWidth).toBeGreaterThan(0.05);
    }
  });

  it('has no overlapping slots within a row', () => {
    const p = patterns.find((x) => x.tube === 'outer')!;
    const byZ = new Map<number, { u0: number; u1: number }[]>();
    for (const r of p.regions.filter((x) => x.kind === 'transmission')) {
      const key = Math.round(r.z0 * 1000);
      const arr = byZ.get(key) ?? [];
      arr.push({ u0: r.u0, u1: r.u1 });
      byZ.set(key, arr);
    }
    for (const arr of byZ.values()) {
      arr.sort((a, b) => a.u0 - b.u0);
      for (let i = 1; i < arr.length; i++) {
        if (arr[i].u0 < arr[i - 1].u1 - 1e-6 && arr[i - 1].u1 < p.circumference - 1e-6) {
          // a wrapped slot produces one rectangle at each seam; ignore those
          expect(arr[i].u0).toBeGreaterThanOrEqual(arr[i - 1].u1 - 1e-6);
        }
      }
    }
  });
});

describe('printable transmission mesh', () => {
  const project = PRINTED_DEMO();
  const result = designProject(project);
  const cfg = project.segments[1];
  const res = result.segments[1];

  it('includes the transmission slots in the full-tube STL mesh', () => {
    const active = buildSegmentTubes(cfg, res, { includeTransmission: false });
    const full = buildSegmentTubes(cfg, res, { includeTransmission: true });
    expect(active.outer.transmissionCuts).toBe(0);
    expect(full.outer.transmissionCuts).toBeGreaterThan(100);
    expect(full.inner.transmissionCuts).toBeGreaterThan(100);
    expect(full.outer.mesh.triangles.length).toBeGreaterThan(active.outer.mesh.triangles.length * 2);
    expect(full.outer.totalLength).toBeGreaterThan(active.outer.totalLength);
  });

  it('is watertight with the transmission slots', () => {
    const full = buildSegmentTubes(cfg, res, { includeTransmission: true });
    const mesh = full.outer.mesh;
    const directed = new Map<string, number>();
    const undirected = new Set<string>();
    const q = mesh.positions;
    const key = (i: number) => {
      return `${q[i * 3].toFixed(4)},${q[i * 3 + 1].toFixed(4)},${q[i * 3 + 2].toFixed(4)}`;
    };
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
    expect(open).toBe(0);
    expect(mesh.volume).toBeGreaterThan(0);
  });

  it('works for the paper nitinol geometry too (solid transmission)', () => {
    const p = PAPER_NITINOL();
    const r = designProject({ ...PRINTED_DEMO(), segments: [p] });
    const fab = buildSegmentTubes(p, r.segments[0], { includeTransmission: true });
    expect(fab.outer.transmissionCuts).toBe(0);
    expect(fab.outer.mesh.triangles.length).toBeGreaterThan(100);
  });
});

describe('brickwork transmission', () => {
  it('generates staggered short slots and a printable mesh', () => {
    const cfg = makeSegment({
      transmission: {
        ...PRINTED_DEMO().segments[0].transmission,
        pattern: 'brickwork',
        cutsPerRev: 4,
        kerf: 0.6,
        pitch: 1.2,
        overlapDeg: 20,
      },
    });
    const d = transmissionDesign(cfg, 'outer');
    expect(d.cuts.length).toBeGreaterThan(20);
    for (const c of d.cuts) expect(c.angleSpan).toBeLessThan(Math.PI);
    const project = { ...PRINTED_DEMO(), segments: [cfg] };
    const res = designProject(project);
    const fab = buildSegmentTubes(cfg, res.segments[0], { includeTransmission: true });
    expect(fab.outer.transmissionCuts).toBe(d.cuts.length);
    expect(fab.outer.mesh.volume).toBeGreaterThan(0);
  });
});

describe('per-tube transmission patterns', () => {
  const base = PRINTED_DEMO().segments[1];
  const cfg = { ...base, transmission: { ...base.transmission, pattern: 'solid' as const, innerPattern: 'discrete' as const } };
  const project = { ...PRINTED_DEMO(), segments: [cfg] };
  const res = designProject(project).segments[0];

  it('uses the effective pattern for each tube', () => {
    expect(effectiveTransmissionPattern(cfg, 'outer')).toBe('solid');
    expect(effectiveTransmissionPattern(cfg, 'inner')).toBe('discrete');
    expect(transmissionDesign(cfg, 'outer').cuts).toHaveLength(0);
    expect(transmissionDesign(cfg, 'inner').cuts.length).toBeGreaterThan(0);
  });

  it('builds a solid outer tube and a patterned inner tube', () => {
    const fab = buildSegmentTubes(cfg, res, { includeTransmission: true });
    expect(fab.outer.transmissionCuts).toBe(0);
    expect(fab.inner.transmissionCuts).toBeGreaterThan(0);
    expect(fab.outer.totalLength).toBeCloseTo(fab.inner.totalLength - cfg.innerExtension, 5);
    const patterns = buildLaserPatterns(cfg, res, true);
    expect(patterns.find((p) => p.tube === 'outer')!.regions.filter((r) => r.kind === 'transmission')).toHaveLength(0);
    expect(patterns.find((p) => p.tube === 'inner')!.regions.filter((r) => r.kind === 'transmission').length).toBeGreaterThan(0);
  });

  it('makes the printed demo proximal pair solid and the distal pair flexible', () => {
    const p = PRINTED_DEMO();
    expect(effectiveTransmissionPattern(p.segments[0], 'outer')).toBe('solid');
    expect(effectiveTransmissionPattern(p.segments[0], 'inner')).toBe('solid');
    expect(effectiveTransmissionPattern(p.segments[1], 'outer')).toBe('discrete');
    expect(effectiveTransmissionPattern(p.segments[1], 'inner')).toBe('discrete');
  });

  it('warns when a distal pair has a solid transmission', () => {
    const distalSolid = { ...PRINTED_DEMO().segments[1], transmission: { ...PRINTED_DEMO().segments[1].transmission, pattern: 'solid' as const, innerPattern: 'same' as const } };
    const result = designProject({ ...PRINTED_DEMO(), segments: [PRINTED_DEMO().segments[0], distalSolid] });
    expect(result.warnings.join(' ')).toMatch(/distal.*solid|solid transmission/i);
  });

  it('honours a riffle angle of 0° (un-riffled segments)', () => {
    const seg = makeSegment();
    const base = { ...seg.transmission, pattern: 'discrete' as const, length: 120 };
    const flat = transmissionDesign({ ...seg, transmission: { ...base, riffleDeg: 0 } }, 'outer');
    const riffled = transmissionDesign({ ...seg, transmission: { ...base, riffleDeg: 68.75 } }, 'outer');
    expect(flat.meta.segments).toBeGreaterThan(1);
    const anglesOf = (d: typeof flat) => {
      const bySeg = new Map<number, Set<string>>();
      const segLen = d.meta.segmentLength + d.meta.gap;
      for (const c of d.cuts) {
        const k = Math.floor((c.z0 - d.meta.leadIn + 1e-6) / segLen);
        const a = (((c.angleCenter % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)).toFixed(4);
        if (!bySeg.has(k)) bySeg.set(k, new Set());
        bySeg.get(k)!.add(a);
      }
      return [...bySeg.values()].map((v) => [...v].sort().join(','));
    };
    const flatSets = anglesOf(flat);
    expect(new Set(flatSets).size).toBe(1);
    expect(new Set(anglesOf(riffled)).size).toBeGreaterThan(1);
  });

  it('warns when a hand-entered gap limits curvature below the requirement', () => {
    const seg = makeSegment();
    const d = transmissionDesign(
      { ...seg, transmission: { ...seg.transmission, pattern: 'discrete' as const, gap: 10, maxCurvature: 0.05 } },
      'outer',
    );
    expect(d.meta.achievableCurvature).toBeLessThan(0.05);
    expect(d.notes.some((n) => /solid gap limits achievable curvature/i.test(n))).toBe(true);
  });

  it('checks auto gap feasibility, pitch < 1.02*kerf, axial rib minFeature, and non-4 brickwork', () => {
    const seg = makeSegment();
    const tight = {
      ...seg,
      transmission: {
        ...seg.transmission,
        pattern: 'discrete' as const,
        gap: 0,
        maxCurvature: 0.5, // far exceeds achievable curvature -> gap = 0 infeasible warning
        pitch: 0.4,
        kerf: 0.395, // pitch < 1.02 * kerf
      },
    };
    const dTight = transmissionDesign(tight, 'outer');
    expect(dTight.notes.some((n) => /limits achievable curvature|below the requested/i.test(n))).toBe(true);
    expect(dTight.meta.achievableCurvature).toBeLessThan(tight.transmission.maxCurvature);
    expect(dTight.notes.some((n) => /pitch/i.test(n))).toBe(true);
    expect(dTight.meta.minFeature).toBeCloseTo(dTight.meta.pitch - dTight.meta.kerf, 5);

    const brick6 = {
      ...seg,
      transmission: {
        ...seg.transmission,
        pattern: 'brickwork' as const,
        cutsPerRev: 6,
        pitch: 0.5,
        kerf: 0.1,
        overlapDeg: 10,
      },
    };
    const dBrick = transmissionDesign(brick6, 'outer');
    expect(dBrick.meta.slotsPerRev).toBe(6);
    expect(dBrick.meta.minFeature).toBeGreaterThan(0);
  });
});

describe('transmission stiffness model and auto-optimizer', () => {
  const nitinol = findMaterial(MATERIALS, 'nitinol');

  it('flags impossible pattern geometry as invalid instead of a solid tube', () => {
    const seg = makeSegment();
    const bad = {
      ...seg,
      transmission: { ...seg.transmission, pattern: 'discrete' as const, innerPattern: 'same' as const, separationDeg: 120, cutsPerRev: 30, overlapDeg: 10 },
    };
    const s = estimateTransmissionStiffness(bad, 'outer', nitinol);
    expect(s.invalid).toBe(true);
    expect(s.strainStatus).toBe('error');
    expect(s.eiStar).toBe(0);
    expect(s.aeStar).toBe(0);
    expect(s.gjStar).toBe(0);
  });

  it('reports solid baseline as 100% and locks brickwork EI* = AE*', () => {
    const solid = makeSegment({
      transmission: { ...makeSegment().transmission, pattern: 'solid', innerPattern: 'same' },
    });
    const s = estimateTransmissionStiffness(solid, 'outer', nitinol);
    expect(s.eiStar).toBeCloseTo(1, 6);
    expect(s.aeStar).toBeCloseTo(1, 6);
    expect(s.gjStar).toBeCloseTo(1, 6);

    const brick = makeSegment({
      outerTube: { od: 3.3, wall: 0.13, materialId: 'nitinol' },
      innerTube: { od: 2.84, wall: 0.11, materialId: 'nitinol' },
      transmission: {
        ...makeSegment().transmission,
        pattern: 'brickwork',
        cutsPerRev: 6,
        kerf: 0.08,
        pitch: 0.35,
        overlapDeg: 15,
      },
    });
    const b = estimateTransmissionStiffness(brick, 'outer', nitinol);
    expect(b.eiStar).toBeCloseTo(b.aeStar, 8);
    expect(b.decouplingRatio).toBeCloseTo(1, 6);
    expect(b.eiStar).toBeGreaterThan(0);
    expect(b.eiStar).toBeLessThan(0.1);
  });

  it('matches Dang et al. Table II ballpark and decoupling trend for Tube 1 and Tube 2', () => {
    const arm1 = makeSegment({
      outerTube: { od: 3.3, wall: 0.13, materialId: 'nitinol' },
      innerTube: { od: 2.84, wall: 0.11, materialId: 'nitinol' },
      transmission: {
        ...makeSegment().transmission,
        pattern: 'discrete',
        cutsPerRev: 6,
        levels: 6,
        kerf: 0.08,
        pitch: 0.2,
        separationDeg: 4.5,
        overlapDeg: 14.9,
        gap: 0,
        riffleDeg: 68.75,
        maxCurvature: 0.02,
      },
    });
    const t1 = estimateTransmissionStiffness(arm1, 'outer', nitinol);
    expect(t1.eiStar).toBeGreaterThan(0.006);
    expect(t1.eiStar).toBeLessThan(0.02);
    expect(t1.aeStar / t1.eiStar).toBeGreaterThan(2.5);
    expect(t1.gjStar).toBeGreaterThan(0.1);
    expect(t1.gjStar).toBeLessThan(0.25);

    const arm2 = {
      ...arm1,
      transmission: {
        ...arm1.transmission,
        pitch: 0.22,
        separationDeg: 18,
        overlapDeg: 16.6,
      },
    };
    const t2 = estimateTransmissionStiffness(arm2, 'inner', nitinol);
    expect(t2.eiStar).toBeGreaterThan(0.01);
    expect(t2.eiStar).toBeLessThan(0.045);
    expect(t2.aeStar / t2.eiStar).toBeGreaterThan(2.0);
    expect(t2.gjStar).toBeGreaterThan(0.1);
    expect(t2.gjStar).toBeLessThan(0.28);
  });

  it('shows monotonic stiffness response to pitch, separation angle, and overlap', () => {
    const base = makeSegment({
      outerTube: { od: 3.3, wall: 0.13, materialId: 'nitinol' },
      innerTube: { od: 2.84, wall: 0.11, materialId: 'nitinol' },
      transmission: {
        ...makeSegment().transmission,
        pattern: 'discrete',
        cutsPerRev: 6,
        levels: 6,
        kerf: 0.08,
        pitch: 0.22,
        separationDeg: 12,
        overlapDeg: 14,
        gap: 0,
        maxCurvature: 0.02,
      },
    });
    const sBase = estimateTransmissionStiffness(base, 'outer', nitinol);
    const sWideAlpha = estimateTransmissionStiffness(
      { ...base, transmission: { ...base.transmission, separationDeg: 20 } },
      'outer',
      nitinol,
    );
    const sHighBeta = estimateTransmissionStiffness(
      { ...base, transmission: { ...base.transmission, overlapDeg: 18 } },
      'outer',
      nitinol,
    );
    const sHighPitch = estimateTransmissionStiffness(
      { ...base, transmission: { ...base.transmission, pitch: 0.30 } },
      'outer',
      nitinol,
    );
    expect(sWideAlpha.aeStar).toBeGreaterThan(sBase.aeStar);
    expect(sWideAlpha.eiStar).toBeGreaterThan(sBase.eiStar);
    expect(sHighBeta.eiStar).toBeLessThan(sBase.eiStar);
    expect(sHighPitch.eiStar).toBeGreaterThan(sBase.eiStar);
  });

  it('optimizes Dang Arm 1 nitinol tubes with high AE*/EI* decoupling and golden riffle', () => {
    const seg = makeSegment({
      outerTube: { od: 3.3, wall: 0.13, materialId: 'nitinol' },
      innerTube: { od: 2.84, wall: 0.11, materialId: 'nitinol' },
      transmission: { ...makeSegment().transmission, pattern: 'brickwork', maxCurvature: 0.02 },
    });
    const res = optimizeTransmission(seg, MATERIALS, { pattern: 'discrete' });
    expect(res.process).toBe('laser');
    expect(res.pattern).toBe('discrete');
    expect(res.patch.pattern).toBe('discrete');
    expect(res.patch.riffleDeg).toBeCloseTo(68.75, 2);
    expect(res.outer.eiStar).toBeLessThanOrEqual(res.targetEiStar + 1e-4);
    expect(res.outer.decouplingRatio).toBeGreaterThan(2.5);
    expect(res.outer.gjStar).toBeGreaterThan(0.1);
    expect(res.brickworkBaseline).toBeDefined();
    expect(res.outer.decouplingRatio).toBeGreaterThan(res.brickworkBaseline!.decouplingRatio);
  });

  it('adapts parameters to material modulus and strain limit (Stainless 304 vs Nitinol)', () => {
    const nitSeg = makeSegment({
      outerTube: { od: 3.3, wall: 0.13, materialId: 'nitinol' },
      innerTube: { od: 2.84, wall: 0.11, materialId: 'nitinol' },
      transmission: { ...makeSegment().transmission, pattern: 'discrete', maxCurvature: 0.02 },
    });
    const ssSeg = makeSegment({
      outerTube: { od: 3.3, wall: 0.13, materialId: 'stainless304' },
      innerTube: { od: 2.84, wall: 0.11, materialId: 'stainless304' },
      transmission: { ...makeSegment().transmission, pattern: 'discrete', maxCurvature: 0.02 },
    });
    const optNit = optimizeTransmission(nitSeg, MATERIALS);
    const optSs = optimizeTransmission(ssSeg, MATERIALS);
    expect(optSs.targetEiStar).toBeLessThanOrEqual(optNit.targetEiStar);
    expect(optSs.patch.separationDeg!).toBeLessThanOrEqual(optNit.patch.separationDeg!);
    // Nitinol meets its 2 % post-strain limit; a solid 3.3 mm stainless tube already strains
    // κ·R = 3.3 % at 20 1/m (limit 0.4 %), so no pattern fits and the result must say so.
    expect(optNit.outer.postStrain).toBeLessThanOrEqual(optNit.outer.strainAllowable);
    expect(optSs.outer.strainStatus).toBe('error');
    expect(optSs.notes.some((n) => /post strain .* exceeds allowable/i.test(n))).toBe(true);
  });

  it('sizes the auto gap with Eq. (1) of Dang et al.: u_max = 8c / L², L = 2·Lb + g', () => {
    const seg = makeSegment();
    const cfg = { ...seg, transmission: { ...seg.transmission, pattern: 'discrete' as const, gap: 0, maxCurvature: 0.02 } };
    const { meta } = transmissionDesign(cfg, 'outer');
    const c = (cfg.outerTube.od - 2 * cfg.outerTube.wall - cfg.innerTube.od) / 2;
    const L = Math.sqrt((8 * c) / 0.02);
    expect(meta.gap).toBeCloseTo(L - 2 * meta.segmentLength, 6);
    expect(meta.achievableCurvature).toBeCloseTo(0.02, 9);
    const est = estimateTransmissionStiffness(cfg, 'outer', findMaterial(MATERIALS, cfg.outerTube.materialId));
    expect(est.gap).toBeCloseTo(meta.gap, 6);
    expect(est.achievableCurvature).toBeCloseTo(0.02, 9);
  });

  it('targets ~5 % of a soft host section without clamping to a stiffer transmission', () => {
    const seg = makeSegment({
      outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
      innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
      transmission: { ...makeSegment().transmission, length: 87, pattern: 'discrete', maxCurvature: 0.029 },
    });
    const hostEI = 12000; // compliant notched host section, N·mm²
    const opt = optimizeTransmission(seg, MATERIALS, { hostEI });
    expect(opt.relaxedTarget).toBe(false);
    expect((opt.outer.EI + opt.inner.EI) / hostEI).toBeLessThan(0.1);
    expect(opt.outer.postStrain).toBeLessThanOrEqual(opt.outer.strainAllowable * 1.15);
    const tubed = { ...seg, transmission: { ...seg.transmission, ...opt.patch } };
    expect(transmissionDesign(tubed, 'outer').meta.slotCount).toBeLessThan(700);
  });

  it('auto-detects FDM for PRINTED_DEMO distal tubes and builds a watertight STL', () => {
    const project = PRINTED_DEMO();
    const distal = project.segments[1];
    const opt = optimizeTransmission(distal, project.materials);
    expect(opt.process).toBe('fdm');
    expect(opt.outer.minFeature).toBeGreaterThanOrEqual(0.4);
    expect(opt.inner.minFeature).toBeGreaterThanOrEqual(0.4);

    const updated = { ...distal, transmission: { ...distal.transmission, ...opt.patch } };
    const designed = designProject({ ...project, segments: [project.segments[0], updated] });
    const fab = buildSegmentTubes(updated, designed.segments[1], { includeTransmission: true });
    expect(fab.outer.transmissionCuts).toBeGreaterThan(20);
    expect(fab.outer.mesh.volume).toBeGreaterThan(0);
  });

  it('preserves per-tube solid/flex assignment and relaxes unreachable targets gracefully', () => {
    const seg = makeSegment({
      outerTube: { od: 3.3, wall: 0.13, materialId: 'nitinol' },
      innerTube: { od: 2.84, wall: 0.11, materialId: 'nitinol' },
      transmission: { ...makeSegment().transmission, pattern: 'solid', innerPattern: 'brickwork', maxCurvature: 0.02 },
    });
    const opt = optimizeTransmission(seg, MATERIALS, { pattern: 'discrete', targetEiStar: 0.0001 });
    expect(opt.patch.pattern).toBe('solid');
    expect(opt.patch.innerPattern).toBe('discrete');
    expect(opt.relaxedTarget).toBe(true);
    expect(opt.notes.length).toBeGreaterThan(0);
    expect(opt.inner.eiStar).toBeGreaterThan(0);
    expect(opt.inner.eiStar).toBeLessThan(0.05);
  });

  it('keeps laser kerf realistic and rib strain safe on 6 mm / 5 mm distal nitinol tubes', () => {
    const seg2 = makeSegment({
      outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
      innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
      transmission: {
        ...makeSegment().transmission,
        length: 85.1,
        pattern: 'discrete',
        innerPattern: 'same',
        maxCurvature: 0.02,
      },
    });
    const hostEI = 51745;
    const opt = optimizeTransmission(seg2, MATERIALS, { hostEI });
    expect(opt.process).toBe('laser');
    expect(opt.patch.kerf!).toBeLessThanOrEqual(0.12);
    expect(opt.outer.EI + opt.inner.EI).toBeLessThan(0.15 * hostEI);
    expect(opt.outer.postStrain).toBeLessThanOrEqual(0.021);
    expect(opt.inner.postStrain).toBeLessThanOrEqual(0.021);
    expect(opt.outer.ribStrain).toBeLessThanOrEqual(0.055);
    expect(opt.inner.ribStrain).toBeLessThanOrEqual(0.055);
    expect(opt.outer.decouplingRatio).toBeGreaterThan(5);
    expect(opt.outer.strainStatus).toBe('warn');
    expect(opt.inner.strainStatus).toBe('warn');
  });

  it('classifies bend strain status according to material limits', () => {
    const stainless = findMaterial(MATERIALS, 'stainless304');
    const highRibNitinol = makeSegment({
      outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
      innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
      transmission: {
        ...makeSegment().transmission,
        pattern: 'discrete',
        cutsPerRev: 4,
        levels: 8,
        kerf: 0.17,
        pitch: 0.32,
        separationDeg: 9.5,
        overlapDeg: 11,
        gap: 0,
        maxCurvature: 0.02,
      },
    });
    const nitHigh = estimateTransmissionStiffness(highRibNitinol, 'outer', nitinol);
    expect(nitHigh.ribStrain).toBeGreaterThan(0.06);
    expect(nitHigh.strainStatus).toBe('error');

    const ssSeg = {
      ...highRibNitinol,
      outerTube: { ...highRibNitinol.outerTube, materialId: 'stainless304' },
      transmission: {
        ...highRibNitinol.transmission,
        levels: 10,
        kerf: 0.10,
        pitch: 0.22,
        separationDeg: 8,
        overlapDeg: 13.5,
      },
    };
    const ssStiff = estimateTransmissionStiffness(ssSeg, 'outer', stainless);
    expect(ssStiff.ribStrainLimit).toBeCloseTo(stainless.strainLimit, 6);
    expect(ssStiff.peakStrain).toBeGreaterThan(stainless.strainLimit);
    expect(ssStiff.strainStatus).toBe('error');
  });
});

describe('planar notch transmission', () => {
  // Section-2-like nitinol pair running through a stiffer upstream section.
  const planarSeg = (planar: Partial<SegmentConfig['transmission']['planar']> = {}): SegmentConfig => {
    const base = makeSegment({
      outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
      innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
      shape: defaultShape('constant', 0.02),
    });
    return {
      ...base,
      transmission: {
        ...base.transmission,
        length: 87,
        pattern: 'planar',
        innerPattern: 'same',
        maxCurvature: 0.029,
        planar: { pitch: 6.4, windowLength: 2.1, postWidth: 0.4, planesDeg: [124.7], ...planar },
      },
    };
  };
  const nitinol = findMaterial(MATERIALS, 'nitinol');

  it('cuts a pair of opposing windows per station on the bend plane, the same on both tubes', () => {
    const cfg = planarSeg();
    for (const tube of ['outer', 'inner'] as const) {
      const d = transmissionDesign(cfg, tube);
      const R = (tube === 'outer' ? cfg.outerTube.od : cfg.innerTube.od) / 2;
      const stations = d.meta.segments;
      expect(stations).toBe(Math.floor((87 - 2 * Math.max(0.5, 4.3 / 2) - 2.1) / 6.4) + 1);
      expect(d.cuts).toHaveLength(2 * stations);
      expect(d.meta.slotCount).toBe(2 * stations);
      for (let i = 0; i < stations; i++) {
        const [a, b] = [d.cuts[2 * i], d.cuts[2 * i + 1]];
        expect(a.angleCenter).toBeCloseTo((124.7 * Math.PI) / 180, 9);
        expect(b.angleCenter).toBeCloseTo((304.7 * Math.PI) / 180, 9);
        expect(a.angleSpan).toBeCloseTo(Math.PI - 0.4 / R, 9);
        expect(a.z1 - a.z0).toBeCloseTo(2.1, 9);
        if (i > 0) expect(a.z0 - d.cuts[2 * i - 2].z0).toBeCloseTo(6.4, 9);
      }
      // centred in the transmission length
      expect(d.cuts[0].z0).toBeCloseTo(87 - d.cuts[d.cuts.length - 1].z1, 9);
      expect(d.meta.minFeature).toBeCloseTo(Math.min(0.4, (0.4 * (R - (tube === 'outer' ? 0.254 : 0.239))) / R), 9);
    }
    // Several planes: successive stations cycle through them.
    const two = transmissionDesign(planarSeg({ planesDeg: [0, 90] }), 'outer');
    expect(two.cuts[0].angleCenter).toBeCloseTo(0, 9);
    expect(two.cuts[2].angleCenter).toBeCloseTo(Math.PI / 2, 9);
    expect(two.cuts[4].angleCenter).toBeCloseTo(0, 9);
  });

  it('finds the upstream bending plane in the section frame and matches the 3D assembly', () => {
    const s1 = makeSegment({ rollDeg: -22.5, notches: 8, activeLength: 60, shape: defaultShape('constant', 0.02) });
    const s2 = { ...planarSeg(), id: 'seg-b', rollDeg: 55.3, activeLength: 50 };
    const s3 = { ...planarSeg(), id: 'seg-c', rollDeg: 30, activeLength: 40 };
    const project: Project = { ...PRINTED_DEMO(), segments: [s1, s2, s3] };
    expect(upstreamBendPlanesDeg(project, s1.id)).toEqual([]);
    const p2 = upstreamBendPlanesDeg(project, s2.id);
    expect(p2).toHaveLength(1);
    expect(p2[0]).toBeCloseTo(planeMod180(-55.3), 9);
    const p3 = upstreamBendPlanesDeg(project, s3.id);
    expect(p3.map((v) => +v.toFixed(6))).toEqual([planeMod180(-30), planeMod180(-85.3)].map((v) => +v.toFixed(6)));
    expect(planarMisalignmentDeg({ ...s2.transmission.planar, planesDeg: [p2[0] + 180] }, p2)).toBeCloseTo(0, 9);
    expect(planarMisalignmentDeg({ ...s2.transmission.planar, planesDeg: [p2[0] + 30] }, p2)).toBeCloseTo(30, 9);

    // In the assembled robot, the window direction of section 2 must lie in section 1's
    // bending plane: perpendicular to section 1's local y axis.
    const designed = designProject(project);
    const asm = assembleRobot(project, designed.segments);
    const rot = (q: number[], v: number[]) => {
      const [x, y, z, w] = q;
      const [vx, vy, vz] = v;
      const tx = 2 * (y * vz - z * vy), ty = 2 * (z * vx - x * vz), tz = 2 * (x * vy - y * vx);
      return [vx + w * tx + (y * tz - z * ty), vy + w * ty + (z * tx - x * tz), vz + w * tz + (x * ty - y * tx)];
    };
    const q1 = asm.worldSegments[0].base.quaternion;
    const q2 = asm.worldSegments[1].base.quaternion;
    const y1 = rot(q1, [0, 1, 0]);
    const th = (p2[0] * Math.PI) / 180;
    const d2 = rot(q2, [Math.cos(th), Math.sin(th), 0]);
    expect(Math.abs(y1[0] * d2[0] + y1[1] * d2[1] + y1[2] * d2[2])).toBeLessThan(1e-9);
  });

  it('models in-plane, out-of-plane, axial and torsional stiffness and post strain', () => {
    const cfg = planarSeg({ planesDeg: [0] });
    const st = estimateTransmissionStiffness(cfg, 'outer', nitinol);
    const Ro = 5.994 / 2, Ri = Ro - 0.254, psi = 0.4 / (2 * Ro);
    const d4 = Ro ** 4 - Ri ** 4;
    const In = (d4 / 2) * (psi - Math.sin(psi) * Math.cos(psi));
    const I0 = (Math.PI * d4) / 4;
    const eiEff = (nitinol.E * 6.4) / (2.1 / In + 4.3 / I0);
    expect(st.EI).toBeCloseTo(eiEff, 6);
    const strain = ((0.029 * eiEff) / (nitinol.E * In)) * Ro * Math.sin(psi);
    expect(st.postStrain).toBeCloseTo(strain, 9);
    expect(st.ribStrain).toBe(0);
    expect(st.eiStiffStar!).toBeGreaterThan(100 * st.eiStar);
    expect(st.aeStar).toBeGreaterThan(st.eiStar * 50);
    expect(st.postBucklingLoad!).toBeGreaterThan(100);
    // Longer windows: softer in torsion, lower strain.
    const longer = estimateTransmissionStiffness(planarSeg({ planesDeg: [0], windowLength: 4 }), 'outer', nitinol);
    expect(longer.gjStar).toBeLessThan(st.gjStar);
    expect(longer.postStrain).toBeLessThan(st.postStrain);
    // Capacity: windows close at Ln / (R·p).
    expect(transmissionDesign(cfg, 'outer').meta.achievableCurvature).toBeCloseTo(Math.min(2.1 / (Ro * 6.4), (8 * 0.2425) / 4.3 ** 2), 6);
  });

  it('optimizes to a few dozen windows within strain, stiffness, torsion and buckling limits', () => {
    const cfg = planarSeg();
    const hostEI = 15000;
    const opt = optimizeTransmission(cfg, MATERIALS, { pattern: 'planar', hostEI, planesDeg: [124.7], axialLoad: 7 });
    expect(opt.pattern).toBe('planar');
    expect(opt.relaxedTarget).toBe(false);
    expect(opt.patch.planar!.planesDeg).toEqual([124.7]);
    const tuned = { ...cfg, transmission: { ...cfg.transmission, ...opt.patch } };
    const d = transmissionDesign(tuned, 'outer');
    expect(d.meta.slotCount).toBeLessThanOrEqual(40);
    // the narrowest post (inner surface of a radial laser cut) still meets the 0.4 mm floor
    expect(d.meta.minFeature).toBeGreaterThanOrEqual(0.4 - 1e-9);
    expect(d.meta.achievableCurvature).toBeGreaterThanOrEqual(0.029);
    for (const st of [opt.outer, opt.inner]) {
      expect(st.postStrain).toBeLessThanOrEqual(0.9 * st.strainAllowable + 1e-9);
      expect(st.eiStar).toBeLessThanOrEqual(opt.targetEiStar + 1e-12);
      expect(st.gjStar).toBeGreaterThanOrEqual(0.01);
      expect(st.postBucklingLoad!).toBeGreaterThanOrEqual(21);
      expect(st.strainStatus).toBe('ok');
    }
    expect((opt.outer.EI + opt.inner.EI) / hostEI).toBeLessThan(0.11);
    // A lower torsion floor trades twist stiffness for fewer notches.
    const fewer = optimizeTransmission(cfg, MATERIALS, { pattern: 'planar', hostEI, planesDeg: [124.7], axialLoad: 7, minGjStar: 0.005 });
    const dFewer = transmissionDesign({ ...cfg, transmission: { ...cfg.transmission, ...fewer.patch } }, 'outer');
    expect(dFewer.meta.slotCount).toBeLessThan(d.meta.slotCount);
    expect(fewer.outer.gjStar).toBeLessThan(opt.outer.gjStar);
  });

  it('exports the windows to the laser G-code and a watertight mesh', () => {
    const project: Project = {
      ...PRINTED_DEMO(),
      segments: [
        makeSegment({ notches: 8, activeLength: 87, outerTube: { od: 8, wall: 0.328, materialId: 'nitinol' }, innerTube: { od: 6.9, wall: 0.23, materialId: 'nitinol' } }),
        { ...planarSeg(), id: 'seg-planar', rollDeg: 55.3, activeLength: 60, notches: 10 },
      ],
    };
    const res = designProject(project).segments[1];
    const cfg = project.segments[1];
    const d = transmissionDesign(cfg, 'outer');
    const pats = buildLaserPatterns(cfg, res, true);
    const txCuts = pats[0].cuts.filter((c) => c.kind === 'transmission');
    expect(txCuts).toHaveLength(d.cuts.length);
    for (const c of txCuts) expect(c.width).toBeCloseTo((Math.PI - 0.4 / 2.997) * 2.997, 6);
    const g = tubeToRt1000Gcode(pats[0], {});
    expect((g.gcode.match(/\(Start of cut \d+ - Transmission slot/g) ?? []).length).toBe(d.cuts.length);

    const full = buildSegmentTubes(cfg, res, { includeTransmission: true });
    const noTx = buildSegmentTubes({ ...cfg, transmission: { ...cfg.transmission, pattern: 'solid' } }, res, { includeTransmission: true });
    const mesh = full.outer.mesh;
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
    expect(open).toBe(0);
    // Removed volume = windows' annular sectors × window length.
    const Ro = 5.994 / 2, Ri = Ro - 0.254;
    const removed = d.cuts.reduce((acc, c) => acc + (c.angleSpan / 2) * (Ro * Ro - Ri * Ri) * (c.z1 - c.z0), 0);
    expect((noTx.outer.mesh.volume - mesh.volume) / removed).toBeGreaterThan(0.99);
    expect((noTx.outer.mesh.volume - mesh.volume) / removed).toBeLessThan(1.01);
  });

  it('fills planar defaults for older project files and keeps saved settings', () => {
    const old = PRINTED_DEMO() as unknown as { segments: { transmission: Record<string, unknown> }[] };
    for (const s of old.segments) delete s.transmission.planar;
    const loaded = normalizeProject(JSON.parse(JSON.stringify(old)))!;
    for (const s of loaded.segments) expect(s.transmission.planar.planesDeg).toEqual([0]);
    const saved = PRINTED_DEMO();
    saved.segments[1].transmission.planar = { pitch: 5, windowLength: 2, postWidth: 0.6, planesDeg: [120, 30] };
    const back = normalizeProject(JSON.parse(JSON.stringify(saved)))!;
    expect(back.segments[1].transmission.planar).toEqual({ pitch: 5, windowLength: 2, postWidth: 0.6, planesDeg: [120, 30] });
  });
});
