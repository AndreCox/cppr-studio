import init, { solve_chain } from '../../wasm/pkg/cppr_cosserat_wasm.js';
import type { Material, NotchResult, Project, RobotResult, SegmentConfig, SegmentResult } from '../types';
import { findMaterial } from '../materials';

export type SolverMode = 'analytic' | 'cosserat';

export interface CosseratFrame {
  sMm: number;
  pose: [[number, number, number, number], [number, number, number, number], [number, number, number, number], [number, number, number, number]];
  centroidOffsetMm: number;
}

export interface CosseratSectionResult {
  centerline: [number, number, number][];
  leader: CosseratFrame[];
  follower: CosseratFrame[];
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
  sections: CosseratSectionResult[];
  /** Enabled app segment ID for each entry in `sections` (repeated when a segment splits at an inflection). */
  segmentIds: string[];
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

interface RawSection {
  centerline: [number, number, number][];
  leader: RawFrame[];
  follower: RawFrame[];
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
  sections: RawSection[];
}

interface MaterialPayload {
  youngs_modulus_pa: number;
  poisson_ratio: number;
  density_kg_m3: number;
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
  };
}

/**
 * Converts a radial-cut arc length `g = R * theta` (in `[0, pi * R]`) into the
 * equivalent chord-cut depth `R * (1 - cos(theta))` (clamped to `[0, 2 * R]`).
 *
 * `cosserat-wasm` only implements chord-cut cross-sections, whose depth lives
 * in `[0, 2 * R]`. Projecting the radial cut edge `x = R * cos(theta)` onto
 * the chord depth axis preserves the outer-surface cut plane and guarantees a
 * valid chord depth in `[0, 2 * R]`.
 */
export function radialArcToChordDepth(arcLengthMm: number, radiusMm: number): number {
  if (!(radiusMm > 0) || !(arcLengthMm > 0)) return 0;
  const theta = Math.max(0, Math.min(Math.PI, arcLengthMm / radiusMm));
  const depth = radiusMm * (1 - Math.cos(theta));
  return Math.max(0, Math.min(2 * radiusMm, depth));
}

function notchSign(notch: NotchResult): 1 | -1 {
  if (Math.abs(notch.kappaTarget) > 1e-12) {
    return notch.kappaTarget < 0 ? -1 : 1;
  }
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

/**
 * Computes an effective single-material payload for `cosserat-wasm` when outer
 * and inner tube materials differ: Young's modulus and Poisson's ratio are
 * weighted by second moment of area (preserving combined flexural rigidity
 * `E_o * I_o + E_i * I_i`), while density is weighted by solid cross-sectional
 * area (preserving mass per unit length).
 */
function effectiveSectionMaterial(
  cfg: SegmentConfig,
  runNotches: NotchResult[],
  matOuter: Material,
  matInner: Material,
): MaterialPayload {
  if (
    matOuter.E === matInner.E &&
    matOuter.nu === matInner.nu &&
    matOuter.density === matInner.density
  ) {
    return toMaterialPayload(matOuter);
  }
  const rO = cfg.outerTube.od / 2;
  const aO = Math.max(0, rO - cfg.outerTube.wall);
  const rI = cfg.innerTube.od / 2;
  const aI = Math.max(0, rI - cfg.innerTube.wall);

  const areaO = Math.max(0, Math.PI * (rO * rO - aO * aO));
  const areaI = Math.max(0, Math.PI * (rI * rI - aI * aI));
  const areaSum = areaO + areaI;

  const meanIO = mean(runNotches.map((n) => n.IOuter));
  const meanII = mean(runNotches.map((n) => n.IInner));
  const solidIO = Math.max(0, (Math.PI / 4) * (rO ** 4 - aO ** 4));
  const solidII = Math.max(0, (Math.PI / 4) * (rI ** 4 - aI ** 4));
  const wIO = meanIO + meanII > 1e-12 ? meanIO : solidIO;
  const wII = meanIO + meanII > 1e-12 ? meanII : solidII;
  const wISum = wIO + wII;

  const effE = wISum > 1e-12 ? (matOuter.E * wIO + matInner.E * wII) / wISum : matOuter.E;
  const effNu = wISum > 1e-12 ? (matOuter.nu * wIO + matInner.nu * wII) / wISum : matOuter.nu;
  const effDensity = areaSum > 1e-12 ? (matOuter.density * areaO + matInner.density * areaI) / areaSum : matOuter.density;

  return {
    youngs_modulus_pa: effE * 1e6,
    poisson_ratio: effNu,
    density_kg_m3: effDensity * 1000,
  };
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
  return { centerline, leader, follower };
}

/**
 * Builds the JSON contract consumed by the Rust solver.
 *
 * - Segments with curvature sign flips (e.g. S-curves) are split into contiguous
 *   same-sign sub-sections separated by a 180° `roll_before_deg`, and any net
 *   180° flip at the end of a segment is compensated on the next segment.
 * - Radial-cut arc lengths (`g = R * theta`) are projected to equivalent chord
 *   depths `R * (1 - cos(theta))` in `[0, 2 * R]` for the chord-only WASM solver.
 * - Per-sub-section `notch_length_mm` and `uncut_length_mm` are averaged over
 *   each contiguous run.
 * - When inner and outer tube materials differ, `material` carries the I-weighted
 *   modulus/Poisson ratio and area-weighted density, and `inner_material` is
 *   included as an optional backward-compatible field.
 */
export function buildCosseratRequest(
  project: Project,
  result: RobotResult,
  opts: CosseratOptions,
): { request: unknown; segmentIds: string[] } {
  const sections: unknown[] = [];
  const segmentIds: string[] = [];
  let carriedFlipDeg = 0;

  for (const cfg of project.segments.filter((s) => s.enabled)) {
    if (opts.onlySegmentId && cfg.id !== opts.onlySegmentId) continue;
    const res: SegmentResult | undefined = result.segments.find((r) => r.segmentId === cfg.id);
    if (!res || res.notches.length === 0) continue;

    const runs = splitNotchRuns(res.notches);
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
      const endLength = rIdx === runs.length - 1 ? run.notches[n - 1].c : 0;

      const depthsOuter = run.notches.map((notch) =>
        cfg.cutType === 'radial' ? radialArcToChordDepth(notch.gOuter, rOuter) : notch.gOuter,
      );
      const depthsInner = run.notches.map((notch) =>
        cfg.cutType === 'radial' ? radialArcToChordDepth(notch.gInner, rInner) : notch.gInner,
      );

      let qShare: number;
      if (runs.length === 1) {
        qShare = res.qDesign;
      } else if (Math.abs(runQTotal) > 1e-12) {
        qShare = res.qDesign * (runQRaw[rIdx] / runQTotal);
      } else {
        qShare = res.qDesign * (n / res.notches.length);
      }

      const targetFlipDeg = run.sign < 0 ? 180 : 0;
      const rollBeforeDeg = rIdx === 0 ? cfg.rollDeg + targetFlipDeg - carriedFlipDeg : 180;
      carriedFlipDeg = targetFlipDeg;

      const material = effectiveSectionMaterial(cfg, run.notches, matOuter, matInner);
      const sectionPayload: Record<string, unknown> = {
        radius_outer_mm: rOuter,
        radius_inner_mm: rInner,
        wall_outer_mm: cfg.outerTube.wall,
        wall_inner_mm: cfg.innerTube.wall,
        notch_length_mm: notchLength,
        uncut_length_mm: uncut,
        notch_count: n,
        end_length_mm: endLength,
        notch_depths_outer_mm: depthsOuter,
        notch_depths_inner_mm: depthsInner,
        // The app's q is positive toward +X; the rod solver's push/pull has the
        // opposite sign convention, so negate it here.
        push_pull_mm: -qShare * opts.fraction,
        roll_before_deg: rollBeforeDeg,
        material,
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
      curvature_modes: opts.planar ? 2 : 3,
      torsion_modes: opts.planar ? 0 : 2,
      centroid_scale: opts.centroidScale ?? 1.0,
      tip_load_world: opts.tipLoadWorld ?? [0, 0, 0, 0, 0, 0],
    },
    segmentIds,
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
    sections: raw.sections.map((section) => ({
      centerline: section.centerline,
      leader: section.leader.map(mapFrame),
      follower: section.follower.map(mapFrame),
    })),
    segmentIds: built.segmentIds,
  };
}
