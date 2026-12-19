import type { Project, RobotResult } from '../types';
import { solveCosserat, type CosseratOptions, type CosseratResult } from './solver';

export interface TipForce {
  /** Force magnitude in newtons. */
  magnitude: number;
  /** World-frame azimuth about +Z, degrees from +X. */
  azimuthDeg: number;
  /** World-frame elevation from the XY plane, degrees. */
  elevationDeg: number;
}

export interface ProjectedTipForce {
  /** Unit direction of the modelled force, or `[0, 0, 0]` when zero in-plane. */
  forceUnit: [number, number, number];
  /** World-frame force vector actually applied to the solver, N. */
  forceVector: [number, number, number];
  /** Magnitude of the modelled force vector, N (`F * cos(theta)` in planar mode). */
  appliedMagnitude: number;
  /** Norm of the projected unit direction (`cos(theta)` in planar mode, `1` in 3D). */
  inPlaneScale: number;
}

export interface TipStiffnessResult {
  force: TipForce;
  forceUnit: [number, number, number];
  forceVector: [number, number, number];
  baseline: CosseratResult;
  loaded: CosseratResult;
  baselineTip: [number, number, number];
  loadedTip: [number, number, number];
  displacement: [number, number, number];
  displacementMagnitude: number;
  /** Angle between the applied force and the tip displacement, degrees. */
  deflectionAngleDeg: number;
  /** Secant stiffness along the applied force: F / (Δ · n). Null for zero force or negative response. */
  effectiveStiffness: number | null;
  /** Directional compliance along the applied force: (Δ · n) / F = 1 / effectiveStiffness. */
  directionalCompliance: number | null;
  /** F / |Δ|. */
  overallStiffness: number | null;
  /** Overall compliance |Δ| / F = 1 / overallStiffness. */
  compliance: number | null;
  /** Change in the distal tip frame orientation, degrees. */
  tipRotationDeg: number;
  solveTimeMs: number;
  converged: boolean;
  message: string | null;
}

const rad = (deg: number) => (deg * Math.PI) / 180;

export function tipForceUnit(force: Pick<TipForce, 'azimuthDeg' | 'elevationDeg'>): [number, number, number] {
  const az = rad(force.azimuthDeg);
  const el = rad(force.elevationDeg);
  return [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)];
}

export function tipForceVector(force: TipForce): [number, number, number] {
  const [x, y, z] = tipForceUnit(force);
  const m = Math.max(0, force.magnitude);
  return [x * m, y * m, z * m];
}

/**
 * World roll of the common bending plane of a chain of segments, or null when
 * the segments do not share one plane.
 *
 * Segment rolls are relative: each one rotates about the tip axis of the
 * previous segment (robot.ts composes `Q · rotZ(roll)`, and the Cosserat chain
 * applies `roll_before_deg` the same way). Bending about the local Y axis keeps
 * that axis fixed, so the whole chain stays in the first segment's plane exactly
 * when every later segment's relative roll is a multiple of 180°.
 */
export function coplanarPlaneRollDeg(relativeRollsDeg: number[]): number | null {
  if (relativeRollsDeg.length === 0) return 0;
  const onPlane = relativeRollsDeg.slice(1).every((r) => {
    const m = ((r % 180) + 180) % 180;
    return m < 1e-6 || 180 - m < 1e-6;
  });
  return onPlane ? relativeRollsDeg[0] : null;
}

/**
 * Resolves the world-frame tip force applied to the Cosserat solver.
 *
 * In planar 2D mode the reduction only carries the base bending plane (world X–Z),
 * so the requested force is projected orthogonally onto `[ux, 0, uz]` without
 * renormalizing: the in-plane component has magnitude `F * cos(theta)` rather than
 * silently applying the full off-plane magnitude `F`.
 */
export function projectTipForce(
  force: TipForce,
  plan2d: boolean,
  planeRollDeg: number | null = 0,
): ProjectedTipForce {
  const magnitude = Math.max(0, force.magnitude);
  const rawUnit = tipForceUnit(force);
  let projected: [number, number, number];
  if (plan2d && planeRollDeg !== null) {
    const phi = rad(planeRollDeg);
    const cx = Math.cos(phi);
    const sy = Math.sin(phi);
    const inPlane = rawUnit[0] * cx + rawUnit[1] * sy;
    projected = [inPlane * cx, inPlane * sy, rawUnit[2]];
  } else {
    projected = rawUnit;
  }
  const inPlaneScale = Math.hypot(...projected);
  if (inPlaneScale <= 1e-9) {
    return {
      forceUnit: [0, 0, 0],
      forceVector: [0, 0, 0],
      appliedMagnitude: 0,
      inPlaneScale: 0,
    };
  }
  const forceUnit: [number, number, number] = [
    projected[0] / inPlaneScale,
    projected[1] / inPlaneScale,
    projected[2] / inPlaneScale,
  ];
  const forceVector: [number, number, number] = [
    projected[0] * magnitude,
    projected[1] * magnitude,
    projected[2] * magnitude,
  ];
  return {
    forceUnit,
    forceVector,
    appliedMagnitude: magnitude * inPlaneScale,
    inPlaneScale,
  };
}

function lastLeaderFrame(result: CosseratResult) {
  const section = result.sections[result.sections.length - 1];
  if (!section) return null;
  return section.leader[section.leader.length - 1] ?? null;
}

function tipRotationDeg(baseline: CosseratResult, loaded: CosseratResult): number {
  const a = lastLeaderFrame(baseline);
  const b = lastLeaderFrame(loaded);
  if (!a || !b) return 0;
  let trace = 0;
  for (let i = 0; i < 3; i++) {
    for (let k = 0; k < 3; k++) trace += a.pose[k][i] * b.pose[k][i];
  }
  return (Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) * 180) / Math.PI;
}

export interface TipStiffnessOptions {
  fraction: number;
  gravityEnabled: boolean;
  plan2d: boolean;
  force: TipForce;
}

/**
 * Solve the full 3D Cosserat chain twice: once without an external tip load,
 * and once with a world-frame point force at the distal tip. The difference is
 * the tip deflection from that force at the current actuation pose.
 */
export async function solveTipStiffness(
  project: Project,
  result: RobotResult,
  opts: TipStiffnessOptions,
): Promise<TipStiffnessResult> {
  const force = { ...opts.force, magnitude: Math.max(0, opts.force.magnitude) };
  const enabled = project.segments.filter((s) => s.enabled);
  const singleOrCoplanarRoll = coplanarPlaneRollDeg(enabled.map((s) => s.rollDeg));
  const { forceUnit, forceVector, appliedMagnitude } = projectTipForce(
    force,
    opts.plan2d,
    singleOrCoplanarRoll,
  );
  const base: CosseratOptions = {
    fraction: opts.fraction,
    gravityEnabled: opts.gravityEnabled,
    planar: opts.plan2d,
  };
  const baseline = await solveCosserat(project, result, base);
  const loaded = appliedMagnitude > 1e-12
    ? await solveCosserat(project, result, {
        ...base,
        tipLoadWorld: [0, 0, 0, forceVector[0], forceVector[1], forceVector[2]],
      })
    : baseline;

  const baselineTip = baseline.tip;
  const loadedTip = loaded.tip;
  const displacement: [number, number, number] = [
    loadedTip[0] - baselineTip[0],
    loadedTip[1] - baselineTip[1],
    loadedTip[2] - baselineTip[2],
  ];
  const displacementMagnitude = Math.hypot(...displacement);
  const along = displacement[0] * forceUnit[0] + displacement[1] * forceUnit[1] + displacement[2] * forceUnit[2];
  const deflectionAngleDeg = appliedMagnitude > 1e-12 && displacementMagnitude > 1e-9
    ? (Math.acos(Math.max(-1, Math.min(1, along / displacementMagnitude))) * 180) / Math.PI
    : 0;
  const effectiveStiffness = appliedMagnitude > 1e-12 && along > 1e-9 ? appliedMagnitude / along : null;
  const directionalCompliance = effectiveStiffness !== null ? 1 / effectiveStiffness : null;
  const overallStiffness = appliedMagnitude > 1e-12 && displacementMagnitude > 1e-9 ? appliedMagnitude / displacementMagnitude : null;
  const compliance = appliedMagnitude > 1e-12 && displacementMagnitude > 1e-9 ? displacementMagnitude / appliedMagnitude : null;
  const converged = baseline.converged && loaded.converged;
  const message = [baseline.message, loaded.message].filter(Boolean).join(' · ') || null;

  return {
    force,
    forceUnit,
    forceVector,
    baseline,
    loaded,
    baselineTip,
    loadedTip,
    displacement,
    displacementMagnitude,
    deflectionAngleDeg,
    effectiveStiffness,
    directionalCompliance,
    overallStiffness,
    compliance,
    tipRotationDeg: tipRotationDeg(baseline, loaded),
    solveTimeMs: baseline.solveTimeMs + loaded.solveTimeMs,
    converged,
    message,
  };
}
