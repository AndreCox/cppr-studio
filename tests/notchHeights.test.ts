import { describe, expect, it } from 'vitest';
import { defaultSettings, defaultTransmission, makeSegment } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import { buildLaserPatterns } from '../src/core/fab/patterns';
import { cloneMaterials } from '../src/core/materials';
import { normalizeProject } from '../src/state/useProject';

const heights = [6, 5.5, 5, 4.5, 4, 3.5, 3, 2.5];
const ring = 2;

function project(notchLengths: unknown) {
  return normalizeProject({
    version: 1,
    name: 'Per-notch heights',
    author: 'test',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    materials: cloneMaterials(),
    settings: defaultSettings(),
    segments: [
      makeSegment({
        id: 'seg-1',
        name: 'Section 1',
        activeLength: heights.reduce((a, b) => a + b, 0) + heights.length * ring,
        notches: heights.length,
        outerTube: { od: 6.9, wall: 0.23, materialId: 'nitinol' },
        innerTube: { od: 6.0, wall: 0.254, materialId: 'nitinol' },
        cutType: 'radial',
        firstNotchLockout: false,
        transmission: { ...defaultTransmission(), length: 0, pattern: 'solid' },
        customNotches: {
          gOuter: heights.map(() => 6),
          gInner: heights.map(() => 5),
          qDesign: -1,
          notchLength: 4.25,
          uncutLength: ring,
          notchLengths,
          phiOuter: 0,
        } as never,
      }),
    ],
  })!;
}

describe('imported per-notch heights', () => {
  it('cuts each notch at its own height with equal rings between them', () => {
    const p = project(heights);
    expect(p.segments[0].customNotches?.notchLengths).toEqual(heights);
    const r = designProject(p);
    expect(r.errors).toEqual([]);
    const seg = r.segments[0];
    expect(seg.notches.map((n) => n.h)).toEqual(heights);
    expect(seg.activeTubeLength).toBeCloseTo(p.segments[0].activeLength, 9);
    const windows = buildLaserPatterns(p.segments[0], seg, false)[0].cuts
      .filter((c) => c.kind === 'notch')
      .sort((a, b) => a.z0 - b.z0);
    expect(windows.map((w) => w.z1 - w.z0)).toEqual(heights.map((h) => expect.closeTo(h, 9)));
    for (let k = 1; k < windows.length; k++) expect(windows[k].z0 - windows[k - 1].z1).toBeCloseTo(ring, 9);
    // equal depths carry equal curvature, so the taller notch turns further at the same strain
    const first = seg.notches[0];
    const last = seg.notches[heights.length - 1];
    expect(first.kappaDesign).toBeCloseTo(last.kappaDesign, 9);
    expect(Math.abs(first.kappaDesign * first.l)).toBeGreaterThan(2 * Math.abs(last.kappaDesign * last.l));
    expect(first.strainMax).toBeCloseTo(last.strainMax, 9);
  });

  it('ignores a height list of the wrong length or with bad values', () => {
    expect(project(heights.slice(1)).segments[0].customNotches?.notchLengths).toBeUndefined();
    expect(project([...heights.slice(1), -1]).segments[0].customNotches?.notchLengths).toBeUndefined();
    const r = designProject(project(undefined));
    expect(r.segments[0].notches.every((n) => n.h === 4.25)).toBe(true);
  });
});

describe('imported schedules report the bent notch length', () => {
  it('sets l from h and the solved curvature, as the exact model does', () => {
    const seg = designProject(project(heights)).segments[0];
    for (const n of seg.notches) {
      expect(Math.abs(n.kappaDesign)).toBeGreaterThan(1e-4);
      // the outer neutral axis keeps length h, so l / h = kappaOuter / kappa
      expect(n.l).toBeCloseTo((n.h * n.kappaOuter) / n.kappaDesign, 9);
      expect(Math.abs(n.l - n.h)).toBeGreaterThan(1e-3);
    }
  });
});
