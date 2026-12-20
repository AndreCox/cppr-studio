import { sectionProps } from '../geometry/section';
import { buildTubeMesh, meshToStlBinary, meshVolume, meshesToStlBinary, type Mesh, type MeshNotch } from './tubeMesh';
import { transmissionDesign } from './transmission';
import {
  baseCollarAngles,
  buildBaseCollar,
  buildTipExtension,
  getTipCollarAngles,
  mergeMeshes,
  resolveBaseHole,
  resolveTipFeature,
  type ResolvedBaseHole,
} from './tipFeature';
import type { CutType } from '../types';
import type { SegmentConfig, SegmentResult } from '../types';

const TAU = Math.PI * 2;
export const norm2pi = (a: number) => {
  let r = a % TAU;
  if (r < 0) r += TAU;
  return r;
};

export interface TubeBuild {
  label: string;
  mesh: Mesh;
  notchCount: number;
  transmissionCuts: number;
  /** number of mm added at the distal tip for the cross-pin collar */
  tipExtension: number;
  totalLength: number;
  od: number;
  id: number;
  /** Actual cut list in the tube's local z coordinate, for the CAD STEP export. */
  cuts: MeshNotch[];
  /** Proximal mounting cross-pin hole, if enabled on this tube and it fits. */
  baseHole?: ResolvedBaseHole | null;
}

/** z of the first cut on a tube (Infinity if uncut). */
export const firstCutZ = (cuts: { zCenter: number; h: number }[]): number =>
  cuts.reduce((m, c) => Math.min(m, c.zCenter - c.h / 2), Infinity);

/**
 * Tube mesh with an optional proximal mounting-hole collar over [0, collarLength]: the body
 * is meshed from collarLength up with an exact bottom ring and stitched to the collar.
 */
function tubeMeshWithBase(
  geom: { od: number; id: number },
  cutType: CutType,
  notches: MeshNotch[],
  totalLength: number,
  topOpts: { omitTopCap?: boolean; extraTopAngles?: number[] },
  base: ResolvedBaseHole | null,
): Mesh {
  if (!base) return buildTubeMesh(geom, cutType, notches, totalLength, topOpts);
  const L = base.collarEnd;
  const ring = baseCollarAngles(base, geom);
  let merged = buildBaseCollar(base, geom);
  if (base.collarStart > 1e-9) {
    // plain solid tube from the proximal end up to the collar
    merged = mergeMeshes(buildTubeMesh(geom, cutType, [], base.collarStart, { omitTopCap: true, extraTopAngles: ring }), merged);
  }
  const body = buildTubeMesh(
    geom,
    cutType,
    notches.map((n) => ({ ...n, zCenter: n.zCenter - L })),
    totalLength - L,
    { ...topOpts, omitBottomCap: true, extraBottomAngles: ring },
  );
  for (let i = 2; i < body.positions.length; i += 3) body.positions[i] += L;
  merged = mergeMeshes(merged, body);
  return { ...merged, volume: meshVolume(merged) };
}

export interface SegmentFab {
  outer: TubeBuild;
  inner: TubeBuild;
  /** z coordinate where the outer tube's active (notched) section starts */
  activeStart: number;
  /** outer active start including the solid extension */
  outerActiveStart: number;
  /** z coordinate where the inner tube's active section starts (includes the handle extension) */
  innerActiveStart: number;
  /** solid proximal extension of the inner tube, mm */
  innerExtension: number;
  /** solid proximal extension of the outer tube, mm */
  outerExtension: number;
  leadIn: number;
  /** outer tube total length (transmission + active) */
  totalLength: number;
  /** inner tube total length (handle extension + transmission + active) */
  innerTotalLength: number;
}

/**
 * Exact transmission slot notches in mesh coordinates (zero angular quantization).
 */
function transmissionMeshNotches(
  cfg: SegmentConfig,
  tube: 'outer' | 'inner',
  radius: number,
): MeshNotch[] {
  const design = transmissionDesign(cfg, tube);
  return design.cuts.map((c) => ({
    zCenter: 0.5 * (c.z0 + c.z1),
    h: c.z1 - c.z0,
    g: (radius * c.angleSpan) / 2,
    cutAngle: c.angleCenter,
    cutType: 'radial' as const,
    ...((c.cornerRadius ?? 0) > 0 ? { cornerRadius: c.cornerRadius } : {}),
  }));
}

export function buildSegmentTubes(
  cfg: SegmentConfig,
  res: SegmentResult,
  opts: { includeTransmission?: boolean } = {},
): SegmentFab {
  const fullTube = opts.includeTransmission !== false;
  const T = fullTube ? Math.max(0, cfg.transmission.length) : 0;
  const coupler = cfg.transmission.coupler;
  const solidEnd = Math.max(0, coupler?.length ?? 0);
  const solidOuter = fullTube && coupler?.enabled && (coupler.tubes === 'outer' || coupler.tubes === 'both') ? solidEnd : 0;
  const solidInner = fullTube && coupler?.enabled && (coupler.tubes === 'inner' || coupler.tubes === 'both') ? solidEnd : 0;
  const outerExtension = fullTube ? Math.max(0, cfg.outerExtension || 0) + solidOuter : 0;
  const innerExtension = fullTube ? Math.max(0, cfg.innerExtension || 0) + solidInner : 0;
  const leadIn = Math.min(3, Math.max(0.5, (res.notches[0]?.c ?? 1) / 2));
  const activeStart = T + leadIn;
  const totalLength = activeStart + res.activeTubeLength;
  const outerActiveStart = outerExtension + activeStart;
  const innerActiveStart = innerExtension + activeStart;
  const outerTotalLength = outerExtension + totalLength;
  const innerTotalLength = innerExtension + totalLength;

  const outerGeom = { od: cfg.outerTube.od, id: cfg.outerTube.od - 2 * cfg.outerTube.wall };
  const innerGeom = { od: cfg.innerTube.od, id: cfg.innerTube.od - 2 * cfg.innerTube.wall };

  // Rounded notch corners (radial cuts; g is the half arc on the outer surface).
  const notchRound = (h: number, g: number): { cornerRadius?: number } => {
    const rc = Math.min(Math.max(0, cfg.notchCornerRadius ?? 0), h / 2, g);
    return cfg.cutType === 'radial' && rc > 1e-6 ? { cornerRadius: rc } : {};
  };
  const outerNotches: MeshNotch[] = res.notches
    .filter((n) => n.gOuter > 1e-6)
    .map((n) => ({
      zCenter: outerActiveStart + n.zCenter,
      h: n.h,
      g: n.gOuter,
      cutAngle: norm2pi(n.phiOuter - Math.PI),
      cutType: cfg.cutType,
      ...notchRound(n.h, n.gOuter),
    }));
  const innerNotches: MeshNotch[] = res.notches
    .filter((n) => n.gInner > 1e-6)
    .map((n) => ({
      zCenter: innerActiveStart + n.zCenter,
      h: n.h,
      g: n.gInner,
      cutAngle: norm2pi(n.phiInner - Math.PI),
      cutType: cfg.cutType,
      ...notchRound(n.h, n.gInner),
    }));

  // transmissionMeshNotches returns [] when that tube's effective pattern is solid
  const outerTx = fullTube
    ? transmissionMeshNotches(cfg, 'outer', outerGeom.od / 2).map((n) => ({ ...n, zCenter: n.zCenter + outerExtension }))
    : [];
  const innerTx = fullTube
    ? transmissionMeshNotches(cfg, 'inner', innerGeom.od / 2).map((n) => ({ ...n, zCenter: n.zCenter + innerExtension }))
    : [];

  const outerTipResolved = resolveTipFeature(cfg.tipFeature, outerGeom, outerTotalLength);
  const innerTipResolved = resolveTipFeature(cfg.tipFeature, innerGeom, innerTotalLength);
  const outerCollarAngles = outerTipResolved ? getTipCollarAngles(cfg, outerGeom, outerTotalLength) : [];
  const innerCollarAngles = innerTipResolved ? getTipCollarAngles(cfg, innerGeom, innerTotalLength) : [];

  // The mounting hole is only meaningful on the full tube (its real proximal end).
  const outerBaseHole = fullTube
    ? resolveBaseHole(cfg, 'outer', firstCutZ([...outerNotches, ...outerTx]), outerTotalLength)
    : null;
  const innerBaseHole = fullTube
    ? resolveBaseHole(cfg, 'inner', firstCutZ([...innerNotches, ...innerTx]), innerTotalLength)
    : null;
  const outerBase = tubeMeshWithBase(outerGeom, cfg.cutType, [...outerNotches, ...outerTx], outerTotalLength, {
    omitTopCap: !!outerTipResolved,
    extraTopAngles: outerCollarAngles,
  }, outerBaseHole);
  const innerBase = tubeMeshWithBase(innerGeom, cfg.cutType, [...innerNotches, ...innerTx], innerTotalLength, {
    omitTopCap: !!innerTipResolved,
    extraTopAngles: innerCollarAngles,
  }, innerBaseHole);
  const outerExt = outerTipResolved
    ? buildTipExtension(cfg, outerGeom, outerTotalLength, { omitBottomCap: true })
    : null;
  const innerExt = innerTipResolved
    ? buildTipExtension(cfg, innerGeom, innerTotalLength, { omitBottomCap: true })
    : null;
  const outerMesh = outerExt ? mergeMeshes(outerBase, outerExt) : outerBase;
  const innerMesh = innerExt ? mergeMeshes(innerBase, innerExt) : innerBase;
  const outerTipExtension = outerTipResolved ? outerTipResolved.extension : 0;
  const innerTipExtension = innerTipResolved ? innerTipResolved.extension : 0;

  return {
    outer: {
      label: `${cfg.name} · outer tube`,
      mesh: outerMesh,
      notchCount: outerNotches.length,
      transmissionCuts: outerTx.length,
      tipExtension: outerTipExtension,
      totalLength: outerTotalLength + outerTipExtension,
      od: outerGeom.od,
      id: outerGeom.id,
      cuts: [...outerNotches, ...outerTx],
      baseHole: outerBaseHole,
    },
    inner: {
      label: `${cfg.name} · inner tube${innerExtension > 0 ? ` (+${innerExtension} mm handle)` : ''}`,
      mesh: innerMesh,
      notchCount: innerNotches.length,
      transmissionCuts: innerTx.length,
      tipExtension: innerTipExtension,
      totalLength: innerTotalLength + innerTipExtension,
      od: innerGeom.od,
      id: innerGeom.id,
      cuts: [...innerNotches, ...innerTx],
      baseHole: innerBaseHole,
    },
    activeStart,
    outerActiveStart,
    innerActiveStart,
    outerExtension,
    innerExtension,
    leadIn,
    totalLength: outerTotalLength + outerTipExtension,
    innerTotalLength: innerTotalLength + innerTipExtension,
  };
}

export interface StlPart {
  label: string;
  fileName: string;
  content: Uint8Array;
  triangles: number;
  bytes: number;
}

/** One STL per tube (recommended for printing). */
export function buildStlParts(
  parts: { cfg: SegmentConfig; res: SegmentResult; fab: SegmentFab }[],
): StlPart[] {
  const out: StlPart[] = [];
  for (const { cfg, fab } of parts) {
    const slug = cfg.name.replace(/[^a-zA-Z0-9_-]+/g, '_');
    for (const tube of [fab.outer, fab.inner]) {
      const kind = tube === fab.outer ? 'outer' : 'inner';
      const content = meshToStlBinary(tube.mesh, tube.label, tube.od / 2);
      out.push({
        label: tube.label,
        fileName: `cppr_${slug}_${kind}.stl`,
        content,
        triangles: tube.mesh.triangles.length / 3,
        bytes: content.byteLength,
      });
    }
  }
  return out;
}

/** All tubes laid out side by side on one print plate. */
export function buildAssemblyStl(
  parts: { cfg: SegmentConfig; res: SegmentResult; fab: SegmentFab }[],
  projectName: string,
  bedWidth = 200,
  bedHeight = 200,
): {
  content: Uint8Array;
  layout: { label: string; x: number; y: number; width: number; height: number; fits: boolean }[];
  overflow: boolean;
} {
  const meshes: { mesh: Mesh; offsetX: number; offsetY: number; radius: number }[] = [];
  const layout: { label: string; x: number; y: number; width: number; height: number; fits: boolean }[] = [];
  let x = 2;
  let y = 2;
  let rowH = 0;
  let overflow = false;
  for (const { fab } of parts) {
    for (const tube of [fab.outer, fab.inner]) {
      const width = tube.od;
      if (x + width + 2 > bedWidth && x > 2) {
        x = 2;
        y += rowH + 4;
        rowH = 0;
      }
      const fits = x + width <= bedWidth && y + tube.totalLength <= bedHeight;
      if (!fits) overflow = true;
      meshes.push({ mesh: tube.mesh, offsetX: x + width / 2, offsetY: y, radius: tube.od / 2 });
      layout.push({ label: tube.label, x, y, width, height: tube.totalLength, fits });
      x += width + 4;
      rowH = Math.max(rowH, tube.totalLength);
    }
  }
  return {
    content: meshesToStlBinary(meshes, projectName, { printOrientation: true }),
    layout,
    overflow,
  };
}

export function tubeSectionSummary(cfg: SegmentConfig, res: SegmentResult) {
  const outerGeom = { od: cfg.outerTube.od, id: cfg.outerTube.od - 2 * cfg.outerTube.wall };
  const innerGeom = { od: cfg.innerTube.od, id: cfg.innerTube.od - 2 * cfg.innerTube.wall };
  const n = res.notches[res.notches.length - 1];
  if (!n) return null;
  const secO = sectionProps(outerGeom, cfg.cutType, n.gOuter);
  const secI = sectionProps(innerGeom, cfg.cutType, n.gInner);
  return { secO, secI };
}
