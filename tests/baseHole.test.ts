import { describe, expect, it } from 'vitest';
import { PRINTED_DEMO, defaultShape, makeSegment } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import { buildLaserPatterns } from '../src/core/fab/patterns';
import { buildSegmentTubes } from '../src/core/fab/build';
import { tubeToStepInput } from '../src/core/export/stepOcct';
import { tubeToRt1000Gcode } from '../src/core/export/gcodeRt1000';
import { normalizeProject } from '../src/state/useProject';
import type { Project, SegmentConfig } from '../src/core/types';

const openEdges = (mesh: { positions: number[]; triangles: number[] }) => {
  const directed = new Map<string, number>();
  const undirected = new Set<string>();
  const q = mesh.positions;
  // 6 decimals: with OD 5.001, R·cos 240° = −1.25025 sits exactly on a 4-decimal rounding
  // boundary, so float noise would split one vertex into two keys.
  const key = (i: number) => `${q[i * 3].toFixed(6)},${q[i * 3 + 1].toFixed(6)},${q[i * 3 + 2].toFixed(6)}`;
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

/** Laser nitinol pair with a solid proximal end, a planar transmission and the tip pin. */
const seg = (bh: Partial<SegmentConfig['baseHole']> = {}, tx: Partial<SegmentConfig['transmission']> = {}): SegmentConfig => {
  const base = makeSegment({
    outerTube: { od: 5.994, wall: 0.254, materialId: 'nitinol' },
    innerTube: { od: 5.001, wall: 0.239, materialId: 'nitinol' },
    shape: defaultShape('constant', 0.02),
    cutType: 'radial',
    outerExtension: 20,
    innerExtension: 30,
  });
  return {
    ...base,
    tipFeature: { ...base.tipFeature, enabled: true },
    baseHole: { enabled: true, tubes: 'both', holeDiameter: 2, holeDistance: 5, angleDeg: 90, ...bh, innerHoleDistance: bh.innerHoleDistance ?? bh.holeDistance ?? 5 },
    transmission: {
      ...base.transmission,
      length: 40,
      pattern: 'planar',
      innerPattern: 'same',
      maxCurvature: 0.02,
      planar: { pitch: 5, windowLength: 2, postWidth: 0.5, planesDeg: [30] },
      ...tx,
    },
  };
};

const design = (cfg: SegmentConfig) => designProject({ ...PRINTED_DEMO(), segments: [cfg] }).segments[0];

describe('proximal mounting cross-pin hole', () => {
  it('loads older files with the hole off and round-trips saved settings', () => {
    const old = PRINTED_DEMO() as unknown as { segments: Record<string, unknown>[] };
    for (const s of old.segments) delete s.baseHole;
    const loaded = normalizeProject(JSON.parse(JSON.stringify(old)))!;
    for (const s of loaded.segments) expect(s.baseHole.enabled).toBe(false);
    const saved: Project = { ...PRINTED_DEMO(), segments: [seg({ tubes: 'inner', holeDiameter: 1.6, holeDistance: 7.5, angleDeg: -30 })] };
    const back = normalizeProject(JSON.parse(JSON.stringify(saved)))!;
    expect(back.segments[0].baseHole).toEqual(saved.segments[0].baseHole);
  });

  it('puts two openings 180° apart at the setback on each selected tube', () => {
    const cfg = seg();
    const res = design(cfg);
    for (const p of buildLaserPatterns(cfg, res, true)) {
      const base = p.holes.filter((h) => Math.abs(h.z - 5) < 1e-9);
      expect(base).toHaveLength(2);
      for (const h of base) expect(h.diameter).toBe(2);
      const us = base.map((h) => h.u / p.radius).sort((a, b) => a - b);
      expect(us[0]).toBeCloseTo(Math.PI / 2, 9);
      expect(us[1]).toBeCloseTo((3 * Math.PI) / 2, 9);
      // the tip pin holes are still there too
      expect(p.holes.length).toBe(4);
      const g = tubeToRt1000Gcode(p, {}).gcode;
      expect((g.match(/Cross-pin hole/g) ?? []).length).toBeGreaterThanOrEqual(4);
    }
    const outerOnly = seg({ tubes: 'outer' });
    const pats = buildLaserPatterns(outerOnly, design(outerOnly), true);
    expect(pats[0].holes.some((h) => Math.abs(h.z - 5) < 1e-9)).toBe(true);
    expect(pats[1].holes.some((h) => Math.abs(h.z - 5) < 1e-9)).toBe(false);
  });

  it('builds watertight tubes with the hole, removing about two bores of material', () => {
    const cfg = seg();
    const res = design(cfg);
    const withHole = buildSegmentTubes(cfg, res, { includeTransmission: true });
    const noHole = buildSegmentTubes({ ...cfg, baseHole: { ...cfg.baseHole, enabled: false } }, res, { includeTransmission: true });
    for (const [tube, Ro, t] of [['outer', 5.994 / 2, 0.254], ['inner', 5.001 / 2, 0.239]] as const) {
      const m = withHole[tube].mesh;
      expect(openEdges(m)).toBe(0);
      expect(m.volume).toBeGreaterThan(0);
      expect(withHole[tube].baseHole?.zH).toBe(5);
      const removed = noHole[tube].mesh.volume - m.volume;
      const approx = 2 * Math.PI * 1 * 1 * t * (1 + t / (2 * Ro)); // two bores through the wall
      expect(removed / approx).toBeGreaterThan(0.85);
      expect(removed / approx).toBeLessThan(1.15);
    }
    // a hole close to the end: the collar itself carries the proximal end face
    const nearEnd = seg({ holeDistance: 1.5 });
    const ne = buildSegmentTubes(nearEnd, design(nearEnd), { includeTransmission: true });
    expect(ne.outer.baseHole?.collarStart).toBe(0);
    expect(openEdges(ne.outer.mesh)).toBe(0);
    expect(openEdges(ne.inner.mesh)).toBe(0);
    // only the real proximal end gets the hole
    const active = buildSegmentTubes(cfg, res, { includeTransmission: false });
    expect(active.outer.baseHole).toBeNull();
    expect(openEdges(active.outer.mesh)).toBe(0);
    // also watertight with a solid transmission and no tip pin
    const plain = { ...cfg, tipFeature: { ...cfg.tipFeature, enabled: false }, transmission: { ...cfg.transmission, pattern: 'solid' as const } };
    const pt = buildSegmentTubes(plain, design(plain), { includeTransmission: true });
    expect(openEdges(pt.outer.mesh)).toBe(0);
    expect(openEdges(pt.inner.mesh)).toBe(0);
  });

  it('uses separate setbacks for the outer and inner tubes', () => {
    const cfg = seg({ holeDistance: 6, innerHoleDistance: 14 });
    const res = design(cfg);
    const [outer, inner] = buildLaserPatterns(cfg, res, true);
    expect(outer.holes.filter((h) => Math.abs(h.z - 6) < 1e-9)).toHaveLength(2);
    expect(inner.holes.filter((h) => Math.abs(h.z - 14) < 1e-9)).toHaveLength(2);
    expect(outer.holes.some((h) => Math.abs(h.z - 14) < 1e-9)).toBe(false);
    const tubes = buildSegmentTubes(cfg, res, { includeTransmission: true });
    expect(tubes.outer.baseHole?.zH).toBe(6);
    expect(tubes.inner.baseHole?.zH).toBe(14);
    expect(openEdges(tubes.outer.mesh)).toBe(0);
    expect(openEdges(tubes.inner.mesh)).toBe(0);
    // files saved with a single setback keep using it for both tubes
    const legacy = JSON.parse(JSON.stringify({ ...PRINTED_DEMO(), segments: [cfg] }));
    delete legacy.segments[0].baseHole.innerHoleDistance;
    expect(normalizeProject(legacy)!.segments[0].baseHole.innerHoleDistance).toBe(6);
  });

  it('raises a setback closer than the hole radius + 0.4 mm and says so', () => {
    const cfg = seg({ holeDiameter: 4, holeDistance: 0.5, innerHoleDistance: 5 });
    const r = designProject({ ...PRINTED_DEMO(), segments: [cfg] });
    const tubes = buildSegmentTubes(cfg, r.segments[0], { includeTransmission: true });
    expect(tubes.outer.baseHole?.zH).toBeCloseTo(2.4, 9);
    expect(tubes.inner.baseHole?.zH).toBe(5);
    expect(r.warnings.some((w) => w.includes('outer mounting hole setback raised from 0.5 to 2.4 mm'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('inner mounting hole setback raised'))).toBe(false);
  });

  it('passes the hole to the STEP export', () => {
    const cfg = seg({ holeDistance: 6 });
    const tubes = buildSegmentTubes(cfg, design(cfg), { includeTransmission: true });
    const step = tubeToStepInput('outer', tubes.outer, cfg.tipFeature);
    expect(step.extraHoles).toEqual([{ holeDiameter: 2, holeZ: 6, angleDeg: 90 }]);
    expect(step.tip?.holeDiameter).toBe(2);
  });

  it('skips and warns when the hole does not fit before the first cut', () => {
    const cfg = seg({ holeDistance: 25 }, { pattern: 'planar' });
    // outer: solid end is the 20 mm extension + planar margin, so a hole at 25 mm hits the windows
    const r = designProject({ ...PRINTED_DEMO(), segments: [cfg] });
    expect(r.warnings.some((w) => w.includes('Mounting cross-pin skipped on the outer tube'))).toBe(true);
    const tubes = buildSegmentTubes(cfg, r.segments[0], { includeTransmission: true });
    expect(tubes.outer.baseHole).toBeNull();
    expect(openEdges(tubes.outer.mesh)).toBe(0);
    // inner has a 30 mm solid end, so it still fits there
    expect(tubes.inner.baseHole?.zH).toBe(25);
    expect(openEdges(tubes.inner.mesh)).toBe(0);
  });
});
