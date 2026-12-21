import { describe, expect, it } from 'vitest';
import { PRINTED_DEMO, makeSegment } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import { buildSegmentTubes } from '../src/core/fab/build';
import { meshVolume } from '../src/core/fab/tubeMesh';
import type { SegmentConfig } from '../src/core/types';

const openEdges = (mesh: { positions: number[]; triangles: number[] }) => {
  const directed = new Map<string, number>();
  const undirected = new Set<string>();
  const q = mesh.positions;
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

describe('transmission cut edges on the fill angles', () => {
  it('keeps the complete tube watertight when cut edges land exactly on fill angles', () => {
    // A fine discrete transmission whose slot edges (6 per rev, 68.75° riffle) fall exactly on
    // the 5° fill angles: those fill angles must stay in bands where the cut is absent.
    const base = makeSegment({
      outerTube: { od: 8, wall: 0.2, materialId: 'nitinol' },
      innerTube: { od: 6.9, wall: 0.2, materialId: 'nitinol' },
      cutType: 'radial',
    });
    const cfg: SegmentConfig = {
      ...base,
      transmission: {
        ...base.transmission,
        length: 200,
        pattern: 'discrete',
        innerPattern: 'same',
        cutsPerRev: 6,
        kerf: 0.08,
        pitch: 0.35,
        separationDeg: 15,
        overlapDeg: 15,
        levels: 6,
        gap: 0,
        riffleDeg: 68.75,
        maxCurvature: 0.02,
      },
    };
    const res = designProject({ ...PRINTED_DEMO(), segments: [cfg] }).segments[0];
    const tubes = buildSegmentTubes(cfg, res, { includeTransmission: true });
    for (const t of ['outer', 'inner'] as const) {
      const m = tubes[t].mesh;
      expect(openEdges(m), t).toBe(0);
      expect(Math.abs(meshVolume(m) - m.volume)).toBeLessThan(1e-6 * Math.abs(m.volume) + 1e-6);
    }
  });
});
