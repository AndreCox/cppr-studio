import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { LASER_DEMO, PAPER_NITINOL, PRINTED_DEMO, SINGLE_ARC } from '../src/core/defaults';
import { assembleRobot, designProject } from '../src/core/design/robot';
import initWasm, { solve_chain } from '../src/wasm/pkg/cppr_cosserat_wasm.js';
import {
  buildCosseratRequest,
  type CosseratFrame,
  type CosseratResult,
} from '../src/core/cosserat/solver';
import { buildCosseratAssembly } from '../src/core/cosserat/assembly';
import { sectionFor } from '../src/core/cosserat/compare';

interface SectionRequest {
  radius_outer_mm: number;
  radius_inner_mm: number;
  notch_length_mm: number;
  uncut_length_mm: number;
  notch_count: number;
  end_length_mm: number;
  cut_type?: 'chord' | 'radial';
  push_pull_mm: number;
  roll_before_deg: number;
  notch_depths_outer_mm: number[];
  notch_depths_inner_mm: number[];
  material: { youngs_modulus_pa: number; poisson_ratio: number; density_kg_m3: number };
  inner_material?: { youngs_modulus_pa: number; poisson_ratio: number; density_kg_m3: number };
}

describe('Cosserat bridge', () => {
  const project = PRINTED_DEMO();
  const result = designProject(project);

  it('maps designed sections into the rod-solver contract', () => {
    const { request, segmentIds } = buildCosseratRequest(project, result, {
      fraction: 1,
      gravityEnabled: false,
      planar: true,
    });
    const req = request as {
      sections: SectionRequest[];
      planar: boolean;
      gravity_enabled: boolean;
    };
    const enabled = project.segments.filter((s) => s.enabled);
    expect(segmentIds).toEqual(enabled.map((s) => s.id));
    expect(req.sections).toHaveLength(2);
    expect(req.planar).toBe(true);
    expect(req.gravity_enabled).toBe(false);
    expect(req.sections[0].radius_outer_mm).toBe(8);
    expect(req.sections[0].notch_count).toBe(12);
    expect(req.sections[0].notch_depths_outer_mm).toHaveLength(12);
    expect(req.sections[0].notch_depths_inner_mm).toHaveLength(12);
    expect(req.sections[0].push_pull_mm).toBeCloseTo(result.segments[0].qDesign, 8);
    expect(req.sections[1].roll_before_deg).toBe(90);
    expect(req.sections[0].material.youngs_modulus_pa).toBeGreaterThan(1e8);
    expect(req.sections[0].inner_material).toBeUndefined();

    const single = buildCosseratRequest(project, result, {
      fraction: 1,
      gravityEnabled: false,
      planar: true,
      onlySegmentId: enabled[0].id,
      centroidScale: 1.27,
    });
    const singleReq = single.request as { sections: unknown[]; centroid_scale?: number };
    expect(single.segmentIds).toEqual([enabled[0].id]);
    expect(singleReq.sections).toHaveLength(1);
    expect(singleReq.centroid_scale).toBe(1.27);
  });

  it('splits S-curve segments at curvature sign flips with a 180° roll and restores orientation for subsequent segments', () => {
    const sProject = SINGLE_ARC();
    const sResult = designProject(sProject);
    const { request, segmentIds } = buildCosseratRequest(sProject, sResult, {
      fraction: 1,
      gravityEnabled: false,
      planar: true,
    });
    const req = request as { sections: SectionRequest[] };
    expect(req.sections.length).toBeGreaterThanOrEqual(2);
    expect(segmentIds).toHaveLength(req.sections.length);
    expect(segmentIds.every((id) => id === sProject.segments[0].id)).toBe(true);
    expect(req.sections[0].roll_before_deg).toBe(180);
    expect(req.sections[1].roll_before_deg).toBe(180);

    const totalNotches = req.sections.reduce((acc, s) => acc + s.notch_count, 0);
    expect(totalNotches).toBe(sResult.segments[0].notches.length);
    const totalPushPull = req.sections.reduce((acc, s) => acc + s.push_pull_mm, 0);
    expect(totalPushPull).toBeCloseTo(sResult.segments[0].qDesign, 8);

    // Per-sub-section notch_length_mm matches each contiguous run's mean h.
    let offset = 0;
    for (const sec of req.sections) {
      const runNotches = sResult.segments[0].notches.slice(offset, offset + sec.notch_count);
      const expectedMeanH = runNotches.reduce((a, n) => a + n.h, 0) / runNotches.length;
      expect(sec.notch_length_mm).toBeCloseTo(expectedMeanH, 8);
      offset += sec.notch_count;
    }

    // A follow-up segment after an S-curve restores the accumulated 180° flip.
    const distal = { ...PRINTED_DEMO().segments[1], rollDeg: 90 };
    const multi = { ...sProject, segments: [PAPER_NITINOL(), distal] };
    const multiRes = designProject(multi);
    const builtMulti = buildCosseratRequest(multi, multiRes, {
      fraction: 1,
      gravityEnabled: false,
      planar: false,
    });
    const multiReq = builtMulti.request as { sections: SectionRequest[] };
    const distalIdx = builtMulti.segmentIds.indexOf(distal.id);
    expect(distalIdx).toBeGreaterThanOrEqual(2);
    // Cumulative roll before the distal positive-curvature segment includes its 180° physical backbone alignment + distal.rollDeg.
    const cumRoll = multiReq.sections
      .slice(0, distalIdx + 1)
      .reduce((acc, s) => acc + s.roll_before_deg, 0);
    expect(((cumRoll % 360) + 360) % 360).toBeCloseTo(270, 8);
  });

  it('sends native radial cut_type and raw arc depths to the Cosserat solver', () => {
    const laser = LASER_DEMO();
    const laserRes = designProject(laser);
    const { request } = buildCosseratRequest(laser, laserRes, {
      fraction: 1,
      gravityEnabled: false,
      planar: true,
    });
    const req = request as { sections: SectionRequest[]; curvature_modes: number };
    expect(req.curvature_modes).toBe(5);
    const sec = req.sections[0];
    expect(sec.cut_type).toBe('radial');
    expect(sec.end_length_mm).toBe(0);
    laserRes.segments[0].notches.forEach((notch, i) => {
      expect(sec.notch_depths_outer_mm[i]).toBeCloseTo(notch.gOuter, 9);
      expect(sec.notch_depths_inner_mm[i]).toBeCloseTo(notch.gInner, 9);
    });
  });

  it('sends raw outer material and inner_material when tube materials differ', () => {
    const mixed = PRINTED_DEMO();
    mixed.segments[0] = {
      ...mixed.segments[0],
      safetyFactor: 1,
      outerTube: { ...mixed.segments[0].outerTube, materialId: 'nylon910' },
      innerTube: { ...mixed.segments[0].innerTube, materialId: 'petg' },
    };
    const mixedRes = designProject(mixed);
    expect(mixedRes.segments[0].ok).toBe(true);
    const { request, segmentIds } = buildCosseratRequest(mixed, mixedRes, {
      fraction: 1,
      gravityEnabled: false,
      planar: true,
    });
    expect(segmentIds[0]).toBe(mixed.segments[0].id);
    const req = request as { sections: SectionRequest[] };
    const sec = req.sections[0];
    const nylon = mixed.materials.find((m) => m.id === 'nylon910')!;
    const petg = mixed.materials.find((m) => m.id === 'petg')!;
    expect(sec.material).toEqual({
      youngs_modulus_pa: nylon.E * 1e6,
      poisson_ratio: nylon.nu,
      density_kg_m3: nylon.density * 1000,
    });
    expect(sec.inner_material).toEqual({
      youngs_modulus_pa: petg.E * 1e6,
      poisson_ratio: petg.nu,
      density_kg_m3: petg.density * 1000,
    });
  });

  it('places notch frames and tips in the renderer assembly', () => {
    const frame = (sMm: number, z: number): CosseratFrame => ({
      sMm,
      pose: [
        [1, 0, 0, 0],
        [0, 1, 0, 0],
        [0, 0, 1, z],
        [0, 0, 0, 1],
      ],
      centroidOffsetMm: 0,
    });
    const segmentId = project.segments[0].id;
    const cosserat: CosseratResult = {
      ok: true,
      converged: true,
      iterations: 3,
      residual: 1e-9,
      solveTimeMs: 5,
      message: null,
      centerline: [
        [0, 0, 0],
        [0, 0, 40],
        [10, 0, 80],
      ],
      tip: [10, 0, 80],
      segmentIds: [segmentId],
      sections: [
        {
          centerline: [
            [0, 0, 0],
            [0, 0, 40],
            [10, 0, 80],
          ],
          leader: [frame(0, 0), frame(5, 5), frame(10, 10)],
          follower: [],
        },
      ],
    };
    const assembly = buildCosseratAssembly(project, result, cosserat);
    expect(assembly.worldSegments).toHaveLength(1);
    expect(assembly.worldSegments[0].segmentId).toBe(segmentId);
    expect(assembly.worldSegments[0].points).toHaveLength(3);
    expect(assembly.worldSegments[0].tip).toEqual([10, 0, 80]);
    expect(assembly.worldSegments[0].notches.length).toBe(result.segments[0].notches.length);
    expect(assembly.worldShape).toHaveLength(3);
    expect(assembly.worldShape.at(-1)).toEqual([10, 0, 80]);
  });

  it('stitches split sub-sections back into one segment for assembly and comparison', () => {
    const frame = (sMm: number, x: number, z: number): CosseratFrame => ({
      sMm,
      pose: [
        [1, 0, 0, x],
        [0, 1, 0, 0],
        [0, 0, 1, z],
        [0, 0, 0, 1],
      ],
      centroidOffsetMm: 0,
    });
    const segmentId = project.segments[0].id;
    const cosserat: CosseratResult = {
      ok: true,
      converged: true,
      iterations: 4,
      residual: 1e-9,
      solveTimeMs: 6,
      message: null,
      centerline: [
        [0, 0, 0],
        [5, 0, 40],
        [0, 0, 80],
      ],
      tip: [0, 0, 80],
      segmentIds: [segmentId, segmentId],
      sections: [
        {
          centerline: [
            [0, 0, 0],
            [5, 0, 40],
          ],
          leader: [frame(0, 0, 0), frame(40, 5, 40)],
          follower: [],
        },
        {
          centerline: [
            [5, 0, 40],
            [0, 0, 80],
          ],
          leader: [frame(0, 5, 40), frame(40, 0, 80)],
          follower: [],
        },
      ],
    };
    const assembly = buildCosseratAssembly(project, result, cosserat);
    expect(assembly.worldSegments).toHaveLength(1);
    expect(assembly.worldSegments[0].points).toEqual([
      [0, 0, 0],
      [5, 0, 40],
      [0, 0, 80],
    ]);
    const stitched = sectionFor(cosserat, segmentId);
    expect(stitched?.centerline).toHaveLength(3);
    expect(stitched?.leader.map((f) => f.sMm)).toEqual([0, 40, 80]);
  });
});

describe('Cosserat length & pose parity with Analytic model', () => {
  const polyLen = (pts: [number, number, number][]) => {
    let s = 0;
    for (let i = 1; i < pts.length; i++) {
      s += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1], pts[i][2] - pts[i - 1][2]);
    }
    return s;
  };

  it('matches Analytic centerline arc length and tip pose on SINGLE_ARC and PRINTED_DEMO', async () => {
    const wasmBytes = fs.readFileSync('src/wasm/pkg/cppr_cosserat_wasm_bg.wasm');
    await initWasm({ module_or_path: wasmBytes });

    for (const proj of [SINGLE_ARC(), PRINTED_DEMO()]) {
      const res = designProject(proj);
      const ana = assembleRobot(proj, res.segments, { fraction: 1 });
      const { request } = buildCosseratRequest(proj, res, {
        fraction: 1,
        gravityEnabled: false,
        planar: true,
      });
      const raw = JSON.parse(solve_chain(JSON.stringify(request))) as {
        converged: boolean;
        centerline: [number, number, number][];
        tip: [number, number, number];
      };
      expect(raw.converged).toBe(true);
      const anaLen = polyLen(ana.worldShape);
      const cosLen = polyLen(raw.centerline);
      expect(Math.abs(cosLen - anaLen)).toBeLessThan(0.5);

      const anaTip = ana.worldShape[ana.worldShape.length - 1];
      const tipDiff = Math.hypot(
        raw.tip[0] - anaTip[0],
        raw.tip[1] - anaTip[1],
        raw.tip[2] - anaTip[2],
      );
      expect(tipDiff).toBeLessThan(1.5);
    }
  });
});

describe('tip stiffness request', () => {
  it('passes a world-frame tip wrench to the solver', () => {
    const project = PRINTED_DEMO();
    const result = designProject(project);
    const built = buildCosseratRequest(project, result, {
      fraction: 1,
      gravityEnabled: false,
      planar: false,
      tipLoadWorld: [0, 0, 0, 0.1, 0, 0],
    });
    expect((built.request as { tip_load_world: number[] }).tip_load_world).toEqual([0, 0, 0, 0.1, 0, 0]);
  });
});
