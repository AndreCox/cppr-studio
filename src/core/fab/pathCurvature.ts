import type { Project, RobotResult, SegmentResult } from '../types';

/** Margin applied to the upstream peak notch curvature when Max Path κ is automatic. */
export const AUTO_PATH_KAPPA_MARGIN = 1.12;

/** Peak |κ| over a designed segment's notches (target and achieved at the design actuation), 1/mm. */
function peakNotchCurvature(res: SegmentResult): number {
  let peak = 0;
  for (const n of res.notches) peak = Math.max(peak, Math.abs(n.kappaTarget));
  for (const k of res.designState?.kappas ?? []) if (Number.isFinite(k)) peak = Math.max(peak, Math.abs(k));
  return peak;
}

/**
 * Largest curvature a segment's transmission is bent through: the peak notch curvature of every
 * enabled segment upstream of it, 1/mm. `upstream` holds the results of those segments, in order.
 * Returns null for the first enabled segment (its transmission runs behind the base, through no
 * bending section).
 */
export function upstreamPeakCurvature(upstream: SegmentResult[]): number | null {
  if (upstream.length === 0) return null;
  return upstream.reduce((a, r) => Math.max(a, peakNotchCurvature(r)), 0);
}

/** The automatic Max Path κ for a given upstream peak: margin applied, rounded up to a whole 1/m. */
export function autoPathCurvature(peak: number): number {
  return Math.ceil(peak * AUTO_PATH_KAPPA_MARGIN * 1000 - 1e-6) / 1000;
}

/** Whether a segment's Max Path κ follows the upstream design (the default). */
export const pathCurvatureIsAuto = (tr: { maxCurvatureAuto?: boolean }): boolean => tr.maxCurvatureAuto !== false;

/**
 * Automatic Max Path κ per segment id for `designed` (the project `result` was designed from),
 * for every enabled segment after the first whose value is automatic.
 */
export function autoPathCurvatures(designed: Project, result: RobotResult): Map<string, number> {
  const out = new Map<string, number>();
  const enabled = designed.segments.filter((s) => s.enabled);
  enabled.forEach((s, k) => {
    if (!pathCurvatureIsAuto(s.transmission)) return;
    const peak = upstreamPeakCurvature(result.segments.slice(0, k));
    if (peak !== null && result.segments.length >= k) out.set(s.id, autoPathCurvature(peak));
  });
  return out;
}

/**
 * `project` with the automatic Max Path κ values written in. Returns `project` itself when
 * nothing changes, so it can be used as a state updater without looping.
 */
export function withAutoPathCurvatures(project: Project, values: Map<string, number>): Project {
  let changed = false;
  const segments = project.segments.map((s) => {
    const v = values.get(s.id);
    if (v === undefined || !pathCurvatureIsAuto(s.transmission) || Math.abs(s.transmission.maxCurvature - v) < 1e-9) return s;
    changed = true;
    return { ...s, transmission: { ...s.transmission, maxCurvature: v } };
  });
  return changed ? { ...project, segments } : project;
}
