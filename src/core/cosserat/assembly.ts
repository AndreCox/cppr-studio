import type { Project, RobotResult } from '../types';
import { quatFromMat, type RobotAssembly } from '../design/robot';
import { stitchCosseratSections, type CosseratFrame, type CosseratResult, type CosseratSectionResult } from './solver';

function frameMatrix(frame: CosseratFrame, flipDeg = 0): [number, number, number, number, number, number, number, number, number] {
  const p = frame.pose;
  const s = Math.abs(flipDeg) > 90 ? -1 : 1;
  return [s * p[0][0], s * p[0][1], p[0][2], s * p[1][0], s * p[1][1], p[1][2], s * p[2][0], s * p[2][1], p[2][2]];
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

/** Frame position on the shared CPPR centreline (removes the centroid offset). */
function centerlinePosition(frame: CosseratFrame): [number, number, number] {
  const p = frame.pose;
  const d = frame.centroidOffsetMm;
  return [p[0][3] - p[0][0] * d, p[1][3] - p[1][0] * d, p[2][3] - p[2][0] * d];
}

function frameAt(frames: CosseratFrame[], sMm: number): CosseratFrame | null {
  if (frames.length === 0) return null;
  let best = frames[0];
  let bestDistance = Math.abs(best.sMm - sMm);
  for (const frame of frames) {
    const distance = Math.abs(frame.sMm - sMm);
    if (distance < bestDistance) {
      best = frame;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Adapts the rod solver output to the renderer's assembly structure. Notch
 * rings are placed at each designed notch arc length using the solved leader
 * frame, so they follow the actual 3D bend rather than the planar prediction.
 *
 * When a segment was split into multiple same-sign sub-sections (e.g. an
 * S-curve), consecutive sections with the same `segmentId` are stitched back
 * into a single world segment so 3D mesh deformation stays 1-to-1 with app
 * segments.
 */
export function buildCosseratAssembly(
  project: Project,
  result: RobotResult,
  cosserat: CosseratResult,
): RobotAssembly {
  const enabled = project.segments.filter((s) => s.enabled);
  const worldSegments: RobotResult['worldSegments'] = [];
  const worldShape: [number, number, number][] = [];
  let totalLength = 0;

  const grouped: { segmentId: string; sections: CosseratSectionResult[] }[] = [];
  cosserat.sections.forEach((section, index) => {
    const segmentId = cosserat.segmentIds[index];
    if (!segmentId) return;
    const prev = grouped[grouped.length - 1];
    if (prev && prev.segmentId === segmentId) {
      prev.sections.push(section);
    } else {
      grouped.push({ segmentId, sections: [section] });
    }
  });

  grouped.forEach(({ segmentId, sections }) => {
    const section = stitchCosseratSections(sections);
    const cfg = enabled.find((s) => s.id === segmentId);
    const res = result.segments.find((r) => r.segmentId === segmentId);
    if (!section || !cfg || !res || section.centerline.length < 2) return;
    const points = section.centerline;
    const notches = res.notches.map((notch) => {
      const frame = frameAt(section.leader, notch.zCenter);
      if (!frame) {
        const p = points[Math.min(points.length - 1, Math.max(0, Math.round((notch.zCenter / Math.max(1e-6, res.activeTubeLength)) * (points.length - 1))))];
        return { position: p, quaternion: [0, 0, 0, 1] as [number, number, number, number], h: notch.h };
      }
      return {
        position: centerlinePosition(frame),
        quaternion: quatFromMat(frameMatrix(frame)),
        h: notch.h,
      };
    });
    const frames = notches.map((notch) => ({ position: notch.position, quaternion: notch.quaternion }));
    const baseFrame = section.leader[0];
    const flipDeg = cosserat.initialFlipDeg?.[segmentId] ?? section.initialFlipDeg ?? 0;
    worldSegments.push({
      segmentId,
      points,
      tip: points[points.length - 1],
      base: baseFrame
        ? { position: points[0], quaternion: quatFromMat(frameMatrix(baseFrame, flipDeg)) }
        : { position: points[0], quaternion: [0, 0, 0, 1] },
      frames,
      notches,
    });
    if (worldShape.length === 0) worldShape.push(...points);
    else worldShape.push(...points.slice(1));
    totalLength += section.leader.length > 0
      ? section.leader[section.leader.length - 1].sMm
      : polylineLength(points);
  });

  if (cosserat.centerline.length > 0) {
    // The chain centreline includes the inter-section connectors and is the
    // authoritative full-robot curve for fitting and overlays.
    worldShape.length = 0;
    worldShape.push(...cosserat.centerline);
  }
  return { worldShape, worldSegments, totalLength };
}
