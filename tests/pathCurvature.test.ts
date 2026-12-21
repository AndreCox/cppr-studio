import { describe, expect, it } from 'vitest';
import { makeSegment, newProject } from '../src/core/defaults';
import { designProject } from '../src/core/design/robot';
import {
  AUTO_PATH_KAPPA_MARGIN,
  autoPathCurvatures,
  withAutoPathCurvatures,
} from '../src/core/fab/pathCurvature';
import { normalizeProject } from '../src/state/useProject';
import type { Project } from '../src/core/types';

function twoSections(auto: boolean | undefined, kappa = 0.02): Project {
  const base = newProject();
  const s1 = base.segments[0];
  const s2 = makeSegment({ name: 'Segment 2' });
  const tr = { ...s2.transmission, maxCurvature: kappa } as typeof s2.transmission;
  if (auto === undefined) delete tr.maxCurvatureAuto;
  else tr.maxCurvatureAuto = auto;
  return { ...base, segments: [s1, { ...s2, transmission: tr }] };
}

const peakOf = (p: Project) => {
  const r = designProject(p).segments[0];
  return Math.max(...r.notches.map((n) => Math.abs(n.kappaTarget)), ...(r.designState?.kappas ?? []).map(Math.abs));
};

describe('automatic Max Path κ', () => {
  it('sizes the transmission from the upstream peak notch curvature', () => {
    const p = twoSections(true);
    const result = designProject(p);
    const values = autoPathCurvatures(p, result);
    expect(values.has(p.segments[0].id)).toBe(false); // nothing upstream of the first section
    const v = values.get(p.segments[1].id)!;
    const peak = peakOf(p);
    expect(peak).toBeGreaterThan(0);
    expect(v).toBeGreaterThanOrEqual(peak * AUTO_PATH_KAPPA_MARGIN - 1e-9);
    expect(v).toBeLessThan(peak * AUTO_PATH_KAPPA_MARGIN + 0.001 + 1e-9); // rounded up to a whole 1/m

    const next = withAutoPathCurvatures(p, values);
    expect(next.segments[1].transmission.maxCurvature).toBeCloseTo(v, 12);
    expect(withAutoPathCurvatures(next, values)).toBe(next); // settles: no update loop
  });

  it('leaves a manual value alone but warns when it is below the upstream bend', () => {
    const p = twoSections(false, 0.001);
    const result = designProject(p);
    expect(autoPathCurvatures(p, result).size).toBe(0);
    expect(withAutoPathCurvatures(p, new Map([[p.segments[1].id, 0.05]]))).toBe(p);
    expect(result.warnings.some((w) => w.includes('Max Path κ is 1.0 1/m'))).toBe(true);

    const high = twoSections(false, 0.5);
    expect(designProject(high).warnings.some((w) => w.includes('Max Path κ is'))).toBe(false);
  });

  it('auto designs use the resolved value even before it is written back', () => {
    const p = twoSections(true, 0.0001);
    expect(designProject(p).warnings.some((w) => w.includes('Max Path κ is'))).toBe(false);
  });

  it('turns on for projects saved without the flag', () => {
    const p = normalizeProject(JSON.parse(JSON.stringify(twoSections(undefined))))!;
    expect(p.segments[1].transmission.maxCurvatureAuto).toBe(true);
    const manual = normalizeProject(JSON.parse(JSON.stringify(twoSections(false))))!;
    expect(manual.segments[1].transmission.maxCurvatureAuto).toBe(false);
  });
});
