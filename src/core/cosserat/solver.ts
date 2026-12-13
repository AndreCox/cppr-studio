import init, { solve_chain } from '../../wasm/pkg/cppr_cosserat_wasm.js';
import type { Material, NotchResult, Project, RobotResult, SegmentResult } from '../types';
import { findMaterial } from '../materials';

export type SolverMode = 'analytic' | 'cosserat';

export interface CosseratFrame {
  sMm: number;
  pose: [[number, number, number, number], [number, number, number, number], [number, number, number, number], [number, number, number, number]];
  centroidOffsetMm: number;
}

export interface CosseratNotchStrain {
  notchIndex: number;
  kappaCenterlinePerM: number;
  kappaOuterPerM: number;
  kappaInnerPerM: number;
  outerBackbone: number;
  outerCut: number;
  innerBackbone: number;
  innerCut: number;
  maxStrain: number;
  utilization: number;
}

export interface CosseratSectionStrain {
  notches: CosseratNotchStrain[];
  maxStrain: number;
  maxUtilization: number;
}

export interface CosseratSectionResult {
  centerline: [number, number, number][];
  leader: CosseratFrame[];
  follower: CosseratFrame[];
  strain?: CosseratSectionStrain;
  /** Initial 180° flip applied to the first sub-section when starting with negative curvature. */
  initialFlipDeg?: number;
}

export interface CosseratResult {
  ok: boolean;
  converged: boolean;
  iterations: number;
  residual: number;
  solveTimeMs: number;
  message: string | null;
  centerline: [number, number, number][];
  tip: [number, number, number];
  maxStrain?: number;
  maxStrainUtilization?: number;
  sections: CosseratSectionResult[];
  /** Enabled app segment ID for each entry in `sections` (repeated when a segment splits at an inflection). */
  segmentIds: string[];
  /** Initial flip angle in degrees (0 or 180) per segment ID. */
  initialFlipDeg?: Record<string, number>;
}

export interface CosseratOptions {
  /** Actuation preview fraction; 1 = the design push/pull. */
  fraction: number;
  gravityEnabled: boolean;
  /**
   * Use the paper's planar (2D) reduction. This converges reliably and is the
   * right model for the app's planar notch schedules; full 3D is available for
   * out-of-plane loads but is slower and can need more iterations.
   */
  planar: boolean;
  /** The paper's printed-prototype calibration factor for the kinematic offsets. */
  centroidScale?: number;
  /** Compare a single section instead of the assembled chain. */
  onlySegmentId?: string;
  /** World-frame wrench `[mx, my, mz, fx, fy, fz]` applied at the distal tip. */
  tipLoadWorld?: [number, number, number, number, number, number];
}

interface RawFrame {
  s_mm: number;
  pose: CosseratFrame['pose'];
  centroid_offset_mm: number;
}

interface RawNotchStrain {
  notch_index: number;
  kappa_centerline_per_m: number;
  kappa_outer_per_m: number;
  kappa_inner_per_m: number;
  outer_backbone: number;
  outer_cut: number;
  inner_backbone: number;
  inner_cut: number;
  max_strain: number;
  utilization: number;
}

interface RawSectionStrain {
  notches: RawNotchStrain[];
  max_strain: number;
  max_utilization: number;
}

interface RawSection {
  centerline: [number, number, number][];
  leader: RawFrame[];
  follower: RawFrame[];
  strain?: RawSectionStrain;
}

interface RawResult {
  ok: boolean;
  converged: boolean;
  iterations: number;
  residual: number;
  solve_time_ms: number;
  message: string | null;
  centerline: [number, number, number][];
  tip: [number, number, number];
  max_strain?: number;
  max_strain_utilization?: number;
  sections: RawSection[];
}

interface MaterialPayload {
  youngs_modulus_pa: number;
  poisson_ratio: number;
  density_kg_m3: number;
  strain_limit: number;
}

interface NotchRun {
  sign: 1 | -1;
  notches: NotchResult[];
}

function mean(values: number[]): number {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
}

function toMaterialPayload(material: Material): MaterialPayload {
  return {
    youngs_modulus_pa: material.E * 1e6,
    poisson_ratio: material.nu,
    density_kg_m3: material.density * 1000,
    strain_limit: material.strainLimit,
  };
}

function notchSign(notch: NotchResult): 1 | -1 {
  return Math.abs(notch.phiOuter) < Math.PI / 2 ? -1 : 1;
}

/**
 * Splits a segment's notches into contiguous same-sign curvature runs so that
 * inflections (such as S-curves) are modelled as sub-sections separated by a
 * 180° roll in `cosserat-wasm`. Zero-depth straight notches stay with the
 * active run to avoid spurious sub-sections.
 */
function splitNotchRuns(notches: NotchResult[]): NotchRun[] {
  const runs: NotchRun[] = [];
  for (const notch of notches) {
    const isStraightUncut =
      Math.abs(notch.kappaTarget) <= 1e-12 && notch.gOuter <= 1e-9 && notch.gInner <= 1e-9;
    if (isStraightUncut && runs.length > 0) {
      runs[runs.length - 1].notches.push(notch);
      continue;
    }
    const sign = notchSign(notch);
    const last = runs[runs.length - 1];
    if (last && last.sign === sign) {
      last.notches.push(notch);
    } else {
      runs.push({ sign, notches: [notch] });
    }
  }
  return runs;
}

function polylineLength(points: [number, number, number][]): number {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Math.hypot(
      points[i][0] - points[i - 1][0],
      points[i][1] - points[i - 1][1],
      points[i][2] - points[i - 1][2],
    );
  }
  return total;
}

/**
 * Stitches consecutive Cosserat sub-sections belonging to the same app segment
 * into a single continuous section, deduplicating junction points and offsetting
 * leader/follower arc lengths `sMm` by cumulative run length.
 */
export function stitchCosseratSections(sections: CosseratSectionResult[]): CosseratSectionResult | null {
  if (sections.length === 0) return null;
  if (sections.length === 1) return sections[0];
  const centerline: [number, number, number][] = [];
  const leader: CosseratFrame[] = [];
  const follower: CosseratFrame[] = [];
  let leaderOffset = 0;
  let followerOffset = 0;

  for (const section of sections) {
    if (section.centerline.length > 0) {
      if (centerline.length === 0) {
        centerline.push(...section.centerline);
      } else {
        const prev = centerline[centerline.length - 1];
        const first = section.centerline[0];
        const same = Math.hypot(first[0] - prev[0], first[1] - prev[1], first[2] - prev[2]) < 1e-6;
        centerline.push(...(same ? section.centerline.slice(1) : section.centerline));
      }
    }
    if (section.leader.length > 0) {
      const startIdx = leader.length > 0 && section.leader.length > 1 && section.leader[0].sMm <= 1e-9 ? 1 : 0;
      for (let i = startIdx; i < section.leader.length; i++) {
        const f = section.leader[i];
        leader.push({ ...f, sMm: f.sMm + leaderOffset });
      }
      leaderOffset += section.leader[section.leader.length - 1].sMm;
    } else {
      leaderOffset += polylineLength(section.centerline);
    }
    if (section.follower.length > 0) {
      const startIdx = follower.length > 0 && section.follower.length > 1 && section.follower[0].sMm <= 1e-9 ? 1 : 0;
      for (let i = startIdx; i < section.follower.length; i++) {
        const f = section.follower[i];
        follower.push({ ...f, sMm: f.sMm + followerOffset });
      }
      followerOffset += section.follower[section.follower.length - 1].sMm;
    } else {
      followerOffset += polylineLength(section.centerline);
    }
  }
  return {
    centerline,
    leader,
    follower,
    initialFlipDeg: sections[0].initialFlipDeg,
  };
}

/**
 * Builds the JSON contract consumed by the Rust solver.
 *
 * - Segments with curvature sign flips (e.g. S-curves) are split into contiguous
 *   same-sign sub-sections separated by a 180° `roll_before_deg`, and any net
 *   180° flip at the end of a segment is compensated on the next segment.
 * - Radial and chord notch depths (`gOuter`, `gInner`) and distinct `inner_material`
 *   properties are passed natively to `cosserat-wasm`.
 * - Per-sub-section `notch_length_mm` and `uncut_length_mm` are averaged over
 *   each contiguous run.
 */
export function buildCosseratRequest(
  project: Project,
  result: RobotResult,
  opts: CosseratOptions,
): { request: unknown; segmentIds: string[]; initialFlipDeg: Record<string, number> } {
  const sections: unknown[] = [];
  const segmentIds: string[] = [];
  const initialFlipDeg: Record<string, number> = {};
  let carriedFlipDeg = 0;

  for (const cfg of project.segments.filter((s) => s.enabled)) {
    if (opts.onlySegmentId && cfg.id !== opts.onlySegmentId) continue;
    const res: SegmentResult | undefined = result.segments.find((r) => r.segmentId === cfg.id);
    if (!res || res.notches.length === 0) continue;

    const runs = splitNotchRuns(res.notches);
    initialFlipDeg[cfg.id] = runs[0].sign > 0 ? 180 : 0;
    const rOuter = cfg.outerTube.od / 2;
    const rInner = cfg.innerTube.od / 2;
    const matOuter = findMaterial(project.materials, cfg.outerTube.materialId);
    const matInner = findMaterial(project.materials, cfg.innerTube.materialId);
    const hasDistinctInnerMaterial = cfg.innerTube.materialId !== cfg.outerTube.materialId;

    const runQRaw = runs.map((run) =>
      run.notches.reduce((acc, notch) => acc + notch.d * notch.h * notch.kappaOuter, 0),
    );
    const runQTotal = runQRaw.reduce((a, b) => a + b, 0);

    for (let rIdx = 0; rIdx < runs.length; rIdx++) {
      const run = runs[rIdx];
      const n = run.notches.length;
      const notchLength = mean(run.notches.map((notch) => notch.h));
      const uncut = mean(run.notches.map((notch) => notch.c));

      const depthsOuter = run.notches.map((notch) => notch.gOuter);
      const depthsInner = run.notches.map((notch) => notch.gInner);

      let qShare: number;
      if (runs.length === 1) {
        qShare = res.qDesign;
      } else if (Math.abs(runQTotal) > 1e-12) {
        qShare = res.qDesign * (runQRaw[rIdx] / runQTotal);
      } else {
        qShare = res.qDesign * (n / res.notches.length);
      }

      // cosserat-wasm places the leader backbone on +Y_paper (+X_repo) at roll=0,
      // which matches negative curvature (phiOuter = 0). Positive curvature
      // (phiOuter = PI, outer backbone on -X_repo) requires a 180° base roll.
      const targetFlipDeg = run.sign > 0 ? 180 : 0;
      const rollBeforeDeg = rIdx === 0 ? cfg.rollDeg + targetFlipDeg - carriedFlipDeg : 180;
      carriedFlipDeg = targetFlipDeg;

      const sectionPayload: Record<string, unknown> = {
        radius_outer_mm: rOuter,
        radius_inner_mm: rInner,
        wall_outer_mm: cfg.outerTube.wall,
        wall_inner_mm: cfg.innerTube.wall,
        notch_length_mm: notchLength,
        uncut_length_mm: uncut,
        notch_count: n,
        end_length_mm: 0,
        cut_type: cfg.cutType,
        notch_depths_outer_mm: depthsOuter,
        notch_depths_inner_mm: depthsInner,
        // Positive q pulls the inner tube (delta_a = L - xk(0) > 0), matching solver.rs.
        push_pull_mm: qShare * opts.fraction,
        roll_before_deg: rollBeforeDeg,
        material: toMaterialPayload(matOuter),
      };
      if (hasDistinctInnerMaterial) {
        sectionPayload.inner_material = toMaterialPayload(matInner);
      }

      sections.push(sectionPayload);
      segmentIds.push(cfg.id);
    }
  }
  return {
    request: {
      sections,
      gravity_enabled: opts.gravityEnabled,
      gravity_m_s2: [0, 0, -9.81],
      planar: opts.planar,
      samples_per_notch: 6,
      curvature_modes: opts.planar ? 5 : 4,
      torsion_modes: opts.planar ? 0 : 2,
      centroid_scale: opts.centroidScale ?? 1.0,
      tip_load_world: opts.tipLoadWorld ?? [0, 0, 0, 0, 0, 0],
    },
    segmentIds,
    initialFlipDeg,
  };
}

let wasmReady: Promise<unknown> | null = null;

async function ensureWasm(): Promise<void> {
  if (!wasmReady) wasmReady = init();
  await wasmReady;
}

export async function solveCosserat(
  project: Project,
  result: RobotResult,
  opts: CosseratOptions,
): Promise<CosseratResult> {
  const built = buildCosseratRequest(project, result, opts);
  if (built.segmentIds.length === 0) {
    throw new Error('No designed segments to solve.');
  }
  await ensureWasm();
  const raw = JSON.parse(solve_chain(JSON.stringify(built.request))) as RawResult;
  const mapFrame = (frame: RawFrame): CosseratFrame => ({
    sMm: frame.s_mm,
    pose: frame.pose,
    centroidOffsetMm: frame.centroid_offset_mm,
  });
  return {
    ok: raw.ok,
    converged: raw.converged,
    iterations: raw.iterations,
    residual: raw.residual,
    solveTimeMs: raw.solve_time_ms,
    message: raw.message,
    centerline: raw.centerline,
    tip: raw.tip,
    maxStrain: raw.max_strain,
    maxStrainUtilization: raw.max_strain_utilization,
    sections: raw.sections.map((section, idx) => {
      const segId = built.segmentIds[idx];
      const isFirstOfSeg = segId ? built.segmentIds.indexOf(segId) === idx : false;
      const strain: CosseratSectionStrain | undefined = section.strain
        ? {
            maxStrain: section.strain.max_strain,
            maxUtilization: section.strain.max_utilization,
            notches: section.strain.notches.map((n) => ({
              notchIndex: n.notch_index,
              kappaCenterlinePerM: n.kappa_centerline_per_m,
              kappaOuterPerM: n.kappa_outer_per_m,
              kappaInnerPerM: n.kappa_inner_per_m,
              outerBackbone: n.outer_backbone,
              outerCut: n.outer_cut,
              innerBackbone: n.inner_backbone,
              innerCut: n.inner_cut,
              maxStrain: n.max_strain,
              utilization: n.utilization,
            })),
          }
        : undefined;
      return {
        centerline: section.centerline,
        leader: section.leader.map(mapFrame),
        follower: section.follower.map(mapFrame),
        strain,
        initialFlipDeg: isFirstOfSeg && segId ? built.initialFlipDeg[segId] ?? 0 : 0,
      };
    }),
    segmentIds: built.segmentIds,
    initialFlipDeg: built.initialFlipDeg,
  };
}
