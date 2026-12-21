import { describe, expect, it } from 'vitest';
import { PRINTED_DEMO } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import { tubeLengths } from '../src/core/design/segment';
import { buildLaserPatterns } from '../src/core/fab/patterns';
import { buildSegmentTubes } from '../src/core/fab/build';
import { convertExtensions, proximalLayout } from '../src/core/fab/layout';
import { normalizeProject } from '../src/state/useProject';
import { buildAssemblyStepInputs } from '../src/core/export/stepOcct';
import { upstreamSpan } from '../src/core/fab/layout';
import type { Project, SegmentConfig } from '../src/core/types';

/** Two-segment demo; segment 2 gets a mounting hole and solid ends. */
const project = (patch: Partial<SegmentConfig> = {}, tx: Partial<SegmentConfig['transmission']> = {}): Project => {
  const p = PRINTED_DEMO();
  const s2 = p.segments[1];
  p.segments[1] = {
    ...s2,
    outerExtension: 30,
    innerExtension: 50,
    baseHole: { enabled: true, tubes: 'both', holeDiameter: 2, holeDistance: 6, innerHoleDistance: 8, angleDeg: 90 },
    ...patch,
    transmission: { ...s2.transmission, ...tx },
  };
  return p;
};

const fab = (p: Project) => {
  const r = designProject(p);
  const cfg = p.segments[1];
  const res = r.segments[1];
  return { r, cfg, res, tubes: buildSegmentTubes(cfg, res, { includeTransmission: true }), pats: buildLaserPatterns(cfg, res, true) };
};

const firstTxZ = (pat: ReturnType<typeof buildLaserPatterns>[number]) =>
  Math.min(...pat.cuts.filter((c) => c.kind === 'transmission').map((c) => c.z0));

describe('extensions measured from the robot base', () => {
  it('old files and the default keep tube-end extensions', () => {
    const p = project();
    const raw = JSON.parse(JSON.stringify(p));
    delete raw.segments[1].extensionFrom;
    expect(normalizeProject(raw)!.segments[1].extensionFrom).toBe('tube');
  });

  it('switching reference keeps every tube end and cut in place', () => {
    const p = project();
    const a = fab(p);
    expect(a.res.baseOffset).toBeCloseTo(upstreamSpan(p.segments[0], a.r.segments[0]), 9);
    const conv = convertExtensions(a.cfg, a.res, 'base');
    const q = project({ ...conv, extensionFrom: 'base' });
    const b = fab(q);
    expect(tubeLengths(b.cfg, b.res).outer).toBeCloseTo(tubeLengths(a.cfg, a.res).outer, 2);
    expect(tubeLengths(b.cfg, b.res).inner).toBeCloseTo(tubeLengths(a.cfg, a.res).inner, 2);
    expect(b.tubes.outerActiveStart).toBeCloseTo(a.tubes.outerActiveStart, 2);
    expect(b.tubes.innerActiveStart).toBeCloseTo(a.tubes.innerActiveStart, 2);
    // and back again
    expect(convertExtensions(b.cfg, b.res, 'tube').outerExtension).toBeCloseTo(30, 3);
    expect(convertExtensions(b.cfg, b.res, 'tube').innerExtension).toBeCloseTo(50, 3);
  });

  it('a longer transmission moves its pattern back, not the tube ends', () => {
    const p = project();
    const a0 = fab(p);
    const conv = convertExtensions(a0.cfg, a0.res, 'base');
    const T = p.segments[1].transmission.length;
    const a = fab(project({ ...conv, extensionFrom: 'base' }, { pattern: 'brickwork' }));
    const b = fab(project({ ...conv, extensionFrom: 'base' }, { pattern: 'brickwork', length: T + 5 }));
    // same tube lengths and the same notch positions in tube coordinates
    expect(tubeLengths(b.cfg, b.res).outer).toBeCloseTo(tubeLengths(a.cfg, a.res).outer, 6);
    expect(tubeLengths(b.cfg, b.res).inner).toBeCloseTo(tubeLengths(a.cfg, a.res).inner, 6);
    expect(b.tubes.outerActiveStart).toBeCloseTo(a.tubes.outerActiveStart, 6);
    // 5 mm less solid behind the transmission, so the pattern reaches 5 mm further back
    expect(b.tubes.outerExtension).toBeCloseTo(a.tubes.outerExtension - 5, 6);
    expect(proximalLayout(b.cfg, b.res).txBehindBase).toBeCloseTo(proximalLayout(a.cfg, a.res).txBehindBase + 5, 6);
    expect(firstTxZ(b.pats[0])).toBeLessThan(firstTxZ(a.pats[0]) - 4);
    // the mounting holes stay where they were, measured from each tube end
    expect(b.tubes.outer.baseHole?.zH).toBe(6);
    expect(b.tubes.inner.baseHole?.zH).toBe(8);
  });

  it('puts every tube end the entered distance behind the base in the STEP assembly', () => {
    const p = project({ extensionFrom: 'base', outerExtension: 150, innerExtension: 170 });
    // a tip collar on segment 1: segment 2 has to pass through it as well
    p.segments[0] = { ...p.segments[0], extensionFrom: 'base', outerExtension: 150, innerExtension: 170, tipFeature: { ...p.segments[0].tipFeature, enabled: true } };
    const r = designProject(p);
    expect(r.segments[1].baseOffset).toBeGreaterThan(p.segments[0].activeLength + 1);
    const rows = p.segments.map((cfg, i) => ({ cfg, res: r.segments[i], full: buildSegmentTubes(cfg, r.segments[i], { includeTransmission: true }) }));
    const parts = buildAssemblyStepInputs(rows);
    // the robot base is where segment 1's bending section starts
    const z = (i: number) => parts[i].zOffset ?? 0;
    const base = z(0) + rows[0].full.outerActiveStart;
    expect(base - z(0)).toBeCloseTo(150, 6); // segment 1 outer
    expect(base - z(1)).toBeCloseTo(170, 6); // segment 1 inner
    expect(base - z(2)).toBeCloseTo(150, 6); // segment 2 outer
    expect(base - z(3)).toBeCloseTo(170, 6); // segment 2 inner
  });

  it('warns and lengthens the tube when the transmission runs past the end set', () => {
    const p = project({ extensionFrom: 'base', outerExtension: 0, innerExtension: 0 });
    const T = p.segments[1].transmission.length;
    const f = fab(project({ extensionFrom: 'base', outerExtension: 0, innerExtension: 0 }, { length: T + 20 }));
    const lay = proximalLayout(f.cfg, f.res);
    expect(lay.overrun.outer && lay.overrun.inner).toBe(true);
    expect(lay.outer).toBe(0);
    expect(f.r.warnings.some((w) => w.includes('past the outer and inner tube end'))).toBe(true);
  });
});
