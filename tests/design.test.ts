import { describe, expect, it } from 'vitest';
import { designSegment } from '../src/core/design/segment';
import { PAPER_NITINOL, SINGLE_ARC, makeSegment, defaultShape } from '../src/core/defaults';
import { cloneMaterials } from '../src/core/materials';
import { sectionProps } from '../src/core/geometry/section';
import { compileDesiredCurve } from '../src/core/geometry/curve';
import { solveActuation, makeNotchPair } from '../src/core/model/mechanics';
import { designProject } from '../src/core/design/robot';
import { buildReportHtml, notchesCsv } from '../src/core/export/report';

const materials = cloneMaterials();

describe('nitinol paper validation design', () => {
  it('designs the S-curve with depths in the published range', () => {
    const cfg = PAPER_NITINOL();
    const res = designSegment(cfg, materials);
    expect(res.ok).toBe(true);
    expect(res.notches.length).toBe(10);
    // Published prototype: g_o 3.32–3.72, g_i 2.77–3.18, h 2.04–2.35
    const gos = res.notches.map((n) => n.gOuter);
    expect(Math.max(...gos)).toBeGreaterThan(3.4);
    expect(Math.min(...gos)).toBeGreaterThan(2.9);
    const hs = res.notches.map((n) => n.h);
    expect(Math.min(...hs)).toBeGreaterThan(1.7);
    expect(Math.max(...hs)).toBeLessThan(2.7);
    expect(res.qDesign).toBeGreaterThan(0);
    expect(res.designState?.converged).toBe(true);
    expect(res.rmsError).toBeLessThan(0.06);
    expect(res.rmsError).toBeGreaterThan(0);
  });

  it('round-trips a single notch through the forward kinematics', () => {
    const tubeO = { od: 4.02, id: 3.7 };
    const tubeI = { od: 3.5, id: 3.2 };
    const go = 3.7;
    const gi = 3.16;
    const kappa = 0.1;
    const secO = sectionProps(tubeO, 'chord', go);
    const secI = sectionProps(tubeI, 'chord', gi);
    const pair = makeNotchPair({
      index: 0, kappaTarget: kappa, gOuter: go, gInner: gi,
      h: 2.2, l: 1.9, c: 3.27, secOuter: secO, secInner: secI,
      EOuter: 60000, EInner: 60000,
    });
    const q = pair.d * pair.h * (kappa / (1 - pair.gammaOuter * kappa));
    const state = solveActuation([pair], q);
    expect(state.converged).toBe(true);
    expect(state.kappas[0]).toBeCloseTo(kappa, 5);
    const expectedTau =
      (60000 * secO.Iyy * (kappa / (1 + secO.gamma * kappa)) +
        60000 * secI.Iyy * (kappa / (1 - secI.gamma * kappa))) / pair.d;
    expect(state.tau).toBeCloseTo(expectedTau, 3);
    expect(state.shape[state.shape.length - 1].s).toBeCloseTo(2.2 / (1 + secO.gamma * kappa) + 3.27, 2);
  });

  it('reports infeasible designs with actionable errors', () => {
    const cfg = makeSegment({ shape: { kind: 'preset', preset: 'constant', kappaMax: 0.5, waypoints: [] } });
    const res = designSegment(cfg, materials);
    expect(res.ok === false || res.warnings.length > 0).toBe(true);
  });

  it('sets bucklingRatio to 0 with no buckling warnings for zero-curvature notches', () => {
    // Straight preset: every notch has zero curvature
    const straightCfg = makeSegment({
      shape: { kind: 'preset', preset: 'straight', kappaMax: 0, waypoints: [] },
    });
    const straightRes = designSegment(straightCfg, materials);
    expect(straightRes.ok).toBe(true);
    expect(straightRes.notches.length).toBeGreaterThan(0);
    for (const notch of straightRes.notches) {
      expect(notch.bucklingRatio).toBe(0);
      expect(notch.warnings.some((w) => /buckl/i.test(w))).toBe(false);
    }
    expect(straightRes.warnings.some((w) => /buckl/i.test(w))).toBe(false);

    // Odd-notch symmetric sCurve in direct fit mode: centre notch sits at the inflection (kappa = 0)
    const sCurveCfg = makeSegment({
      notches: 9,
      fitMode: 'direct',
      shape: { kind: 'preset', preset: 'sCurve', kappaMax: 0.042, waypoints: [] },
    });
    const sCurveRes = designSegment(sCurveCfg, materials);
    expect(sCurveRes.ok).toBe(true);
    const inflectionNotch = sCurveRes.notches[4];
    expect(Math.abs(inflectionNotch.kappaTarget)).toBeLessThan(1e-9);
    expect(inflectionNotch.bucklingRatio).toBe(0);
    expect(inflectionNotch.warnings.some((w) => /buckl/i.test(w))).toBe(false);
    expect(sCurveRes.warnings.some((w) => /buckl/i.test(w))).toBe(false);
  });

  it('weights outer and inner tube volumes by their respective material densities', () => {
    const cfg = makeSegment({
      outerTube: { od: 4.02, wall: 0.16, materialId: 'nitinol' },
      innerTube: { od: 3.5, wall: 0.15, materialId: 'aluminium6061' },
      strainLimitOverride: 0.02,
      shape: { kind: 'preset', preset: 'constant', kappaMax: 0.04, waypoints: [] },
    });
    const res = designSegment(cfg, materials);
    expect(res.ok).toBe(true);

    const matO = materials.find((m) => m.id === 'nitinol')!;
    const matI = materials.find((m) => m.id === 'aluminium6061')!;
    const outer = { od: cfg.outerTube.od, id: cfg.outerTube.od - 2 * cfg.outerTube.wall };
    const inner = { od: cfg.innerTube.od, id: cfg.innerTube.od - 2 * cfg.innerTube.wall };
    const n = Math.round(cfg.notches);
    const c = (cfg.activeLength * cfg.beta) / n;

    let outerVol = Math.PI * ((outer.od / 2) ** 2 - (outer.id / 2) ** 2) * n * c;
    let innerVol = Math.PI * ((inner.od / 2) ** 2 - (inner.id / 2) ** 2) * n * c;
    for (const r of res.notches) {
      outerVol += sectionProps(outer, cfg.cutType, r.gOuter).area * r.h;
      innerVol += sectionProps(inner, cfg.cutType, r.gInner).area * r.h;
    }

    const expectedMass = (outerVol * matO.density + innerVol * matI.density) / 1000;
    const unweightedAvgMass = ((outerVol + innerVol) * (matO.density + matI.density)) / 2 / 1000;
    expect(res.mass).toBeCloseTo(expectedMass, 6);
    expect(Math.abs(res.mass - unweightedAvgMass)).toBeGreaterThan(1e-3);
  });

  it('unwraps waypoint tangent angles smoothly beyond ±90° in retroflex curves', () => {
    const retroCurve = compileDesiredCurve({
      kind: 'waypoints',
      preset: 'retroflex',
      kappaMax: 0.08,
      waypoints: [
        { x: 0, z: 0 },
        { x: 0.12, z: 0.35 },
        { x: 0.45, z: 0.42 },
        { x: 0.55, z: 0.15 }, // bends backward past 90°!
        { x: 0.42, z: -0.05 }, // beyond ±90°!
      ],
    }, 60);
    for (let i = 1; i < retroCurve.samples.length; i++) {
      expect(Math.abs(retroCurve.samples[i].psi - retroCurve.samples[i - 1].psi)).toBeLessThan(0.5);
    }
  });

  it('computes finite Euler buckling margin for negative target curvature', () => {
    const negSeg = makeSegment({
      activeLength: 60,
      notches: 10,
      shape: defaultShape('constant', -0.045),
    });
    const res = designSegment(negSeg, materials);
    expect(res.ok).toBe(true);
    expect(res.notches.length).toBe(10);
    for (const n of res.notches) {
      expect(Number.isFinite(n.bucklingRatio)).toBe(true);
      expect(n.bucklingRatio).toBeGreaterThan(0);
    }
  });

  it('formats CSV curvature in 1/mm and report HTML without duplicate units', () => {
    const proj = SINGLE_ARC();
    const robot = designProject(proj);
    const html = buildReportHtml(proj, robot);
    expect(html).not.toMatch(/mm mm|mm°/);
    const csv = notchesCsv(proj, robot);
    const lines = csv.trim().split('\n');
    const header = lines[0].split(',');
    const kappaIdx = header.indexOf('kappa_target_1_per_mm');
    expect(kappaIdx).toBeGreaterThanOrEqual(0);
    const cols = lines[1].split(',');
    const kappaCsv = Number(cols[kappaIdx]);
    expect(kappaCsv).toBeCloseTo(robot.segments[0].notches[0].kappaTarget, 5);
  });
});
