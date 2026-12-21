import type { SegmentConfig, TipFeatureConfig } from '../types';
import type { Mesh } from './tubeMesh';

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const norm2pi = (a: number) => {
  let r = a % TAU;
  if (r < 0) r += TAU;
  return r;
};

export interface ResolvedTipFeature {
  enabled: true;
  extension: number;
  holeDiameter: number;
  holeDistance: number;
  angleDeg: number;
  angleRad: number;
  z0: number;
  z1: number;
  zH: number;
}

/**
 * Canonical tip cross-pin parameter resolver shared by STL meshing, laser
 * pattern unrolling, CAD STEP export, and length accounting.
 */
export function resolveTipFeature(
  tipFeature: TipFeatureConfig | undefined,
  tube: { od: number; id: number },
  tipZ = 0,
): ResolvedTipFeature | null {
  if (!tipFeature?.enabled) return null;
  const holeDiameter = clamp(tipFeature.holeDiameter, 1, 8);
  const r = holeDiameter / 2;
  let extension = clamp(tipFeature.extension, 2, 40);
  const holeDistance = clamp(
    tipFeature.holeDistance,
    r + 0.6,
    Math.max(r + 0.6, extension - r - 0.6),
  );
  extension = Math.max(extension, holeDistance + r + 0.6);
  const z0 = tipZ;
  const z1 = tipZ + extension;
  const zH = z1 - holeDistance;
  if (zH - r < tipZ + 0.4) return null;
  void tube;
  return {
    enabled: true,
    extension,
    holeDiameter,
    holeDistance,
    angleDeg: tipFeature.angleDeg,
    angleRad: (tipFeature.angleDeg * Math.PI) / 180,
    z0,
    z1,
    zH,
  };
}

const OGRID_M = 12; // 4 * 12 = 48 segments around each cross-pin hole bore
const OGRID_K = 4;  // radial transition rings in each O-grid
const STRIP_S = 24; // angular segments along each solid side strip

function collarPartition(resolved: ResolvedTipFeature, tube: { od: number; id: number }) {
  const R = tube.od / 2;
  const a = Math.max(0.3, tube.id / 2);
  const rMesh = Math.min(resolved.holeDiameter / 2, a * 0.94);
  const phiMax = Math.asin(clamp(rMesh / a, 0, 0.94));
  const phiBox = Math.min(Math.PI * 0.44, Math.max(phiMax * 1.15, Math.PI / 4));
  return { R, a, rMesh, phiBox };
}

/**
 * Returns the exact normalized angular stations at `z = tipZ` used by the
 * analytical tip collar so `buildTubeMesh` can stitch seamlessly onto it.
 */
export function getTipCollarAngles(
  cfg: SegmentConfig,
  tube: { od: number; id: number },
  tipZ: number,
): number[] {
  const res = resolveTipFeature(cfg.tipFeature, tube, tipZ);
  if (!res) return [];
  return crossPinCollarAngles(res, tube);
}

/** Angular stations of a cross-pin collar's end rings (independent of z). */
export function crossPinCollarAngles(res: ResolvedTipFeature, tube: { od: number; id: number }): number[] {
  const { phiBox } = collarPartition(res, tube);
  const theta0 = res.angleRad;
  const localAngles: number[] = [];

  const pushSpan = (start: number, end: number, steps: number) => {
    for (let i = 0; i < steps; i++) {
      localAngles.push(start + ((end - start) * i) / steps);
    }
  };
  pushSpan(-phiBox, phiBox, OGRID_M);
  pushSpan(phiBox, Math.PI - phiBox, STRIP_S);
  pushSpan(Math.PI - phiBox, Math.PI + phiBox, OGRID_M);
  pushSpan(Math.PI + phiBox, TAU - phiBox, STRIP_S);

  const uniq: number[] = [];
  for (const phi of localAngles) {
    const ang = norm2pi(phi + theta0);
    if (!uniq.some((x) => Math.abs(x - ang) < 1e-7 || Math.abs(x - ang - TAU) < 1e-7 || Math.abs(ang - x - TAU) < 1e-7)) {
      uniq.push(ang);
    }
  }
  uniq.sort((p, q) => p - q);
  return uniq;
}

interface Vec3 { x: number; y: number; z: number }

class TipBuilder {
  positions: number[] = [];
  triangles: number[] = [];

  private add(p: Vec3): number {
    const snap = (v: number) => (Math.abs(v) < 1e-9 ? 0 : v);
    this.positions.push(snap(p.x), snap(p.y), snap(p.z));
    return this.positions.length / 3 - 1;
  }

  addTri(a: Vec3, b: Vec3, c: Vec3, hint: Vec3) {
    const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
    const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    if (nx * hint.x + ny * hint.y + nz * hint.z < 0) {
      [b, c] = [c, b];
    }
    this.triangles.push(this.add(a), this.add(b), this.add(c));
  }

  addQuad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, hint: Vec3) {
    this.addTri(a, b, c, hint);
    this.addTri(a, c, d, hint);
  }

  finish(): Mesh {
    let volume = 0;
    const P = this.positions;
    for (let t = 0; t < this.triangles.length; t += 3) {
      const ia = this.triangles[t] * 3;
      const ib = this.triangles[t + 1] * 3;
      const ic = this.triangles[t + 2] * 3;
      const ax = P[ia], ay = P[ia + 1], az = P[ia + 2];
      const bx = P[ib], by = P[ib + 1], bz = P[ib + 2];
      const cx = P[ic], cy = P[ic + 1], cz = P[ic + 2];
      volume +=
        (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
    }
    return { positions: this.positions, triangles: this.triangles, volume };
  }
}

/**
 * Exact analytical straight collar with a smooth diametric cross-pin hole.
 *
 * Uses a 4-quadrant O-grid around both 180°-apart circular openings on the
 * outer and inner cylindrical walls, joined by ruled circular bore quads and
 * closed end annuli. Zero voxelization, zero z-fighting, zero internal caps.
 */
export function buildTipExtension(
  cfg: SegmentConfig,
  tube: { od: number; id: number },
  tipZ: number,
  opts: { omitBottomCap?: boolean } = {},
): Mesh | null {
  const res = resolveTipFeature(cfg.tipFeature, tube, tipZ);
  if (!res) return null;
  return buildCrossPinCollar(res, tube, opts);
}

/** Cross-pin collar mesh over [res.z0, res.z1] with the hole at res.zH. */
function buildCrossPinCollar(
  res: ResolvedTipFeature,
  tube: { od: number; id: number },
  opts: { omitBottomCap?: boolean; omitTopCap?: boolean } = {},
): Mesh {

  const { R, a, rMesh, phiBox } = collarPartition(res, tube);
  const { z0, z1, zH, angleRad: theta0 } = res;
  const nHole = 4 * OGRID_M;
  const b = new TipBuilder();

  const cylPoint = (rho: number, worldAng: number, z: number): Vec3 => ({
    x: rho * Math.cos(worldAng),
    y: rho * Math.sin(worldAng),
    z,
  });

  const rotHint = (hx: number, hy: number, hz: number): Vec3 => {
    const ct = Math.cos(theta0);
    const st = Math.sin(theta0);
    return { x: hx * ct - hy * st, y: hx * st + hy * ct, z: hz };
  };

  // Box perimeter coordinates (phi in [-phiBox, phiBox], z in [z0, z1]) for k = 0..nHole-1
  const boxCoord = (k: number): { phi: number; z: number } => {
    const idx = ((k % nHole) + nHole) % nHole;
    const q = Math.floor(idx / OGRID_M);
    const f = (idx % OGRID_M) / OGRID_M;
    if (q === 0) return { phi: phiBox, z: z0 + (z1 - z0) * f };
    if (q === 1) return { phi: phiBox - 2 * phiBox * f, z: z1 };
    if (q === 2) return { phi: -phiBox, z: z1 - (z1 - z0) * f };
    return { phi: -phiBox + 2 * phiBox * f, z: z0 };
  };

  const holeAlpha = (k: number) => -Math.PI / 4 + (TAU * k) / nHole;

  // Build both +X (sideSign = +1, angle = theta0 + phi) and -X (sideSign = -1, angle = theta0 + pi - phi)
  for (const sideSign of [1, -1] as const) {
    const toWorldAngle = (phi: number, snapBoundary: boolean): number => {
      const raw = sideSign > 0 ? theta0 + phi : theta0 + Math.PI - phi;
      return snapBoundary ? norm2pi(raw) : raw;
    };

    for (const [rho, outwardSign] of [[R, 1], [a, -1]] as const) {
      const ringGrid: { ang: number; rawAng: number; z: number }[][] = [];
      for (let t = 0; t <= OGRID_K; t++) {
        const u = t / OGRID_K;
        const isBoundary = t === OGRID_K;
        const ring: { ang: number; rawAng: number; z: number }[] = [];
        for (let k = 0; k < nHole; k++) {
          const al = holeAlpha(k);
          const yHole = rMesh * Math.cos(al);
          const zHole = zH + rMesh * Math.sin(al);
          const phiHole = Math.asin(clamp(yHole / rho, -0.999, 0.999));
          const bc = boxCoord(k);
          const phi = (1 - u) * phiHole + u * bc.phi;
          const z = (1 - u) * zHole + u * bc.z;
          const rawAng = sideSign > 0 ? theta0 + phi : theta0 + Math.PI - phi;
          ring.push({ ang: toWorldAngle(phi, isBoundary), rawAng, z });
        }
        ringGrid.push(ring);
      }

      for (let t = 0; t < OGRID_K; t++) {
        for (let k = 0; k < nHole; k++) {
          const kn = (k + 1) % nHole;
          const c00 = ringGrid[t][k];
          const c10 = ringGrid[t][kn];
          const c11 = ringGrid[t + 1][kn];
          const c01 = ringGrid[t + 1][k];
          const angMid = 0.25 * (c00.rawAng + c10.rawAng + c11.rawAng + c01.rawAng);
          const hint = {
            x: outwardSign * Math.cos(angMid),
            y: outwardSign * Math.sin(angMid),
            z: 0,
          };
          b.addQuad(
            cylPoint(rho, c00.ang, c00.z),
            cylPoint(rho, c10.ang, c10.z),
            cylPoint(rho, c11.ang, c11.z),
            cylPoint(rho, c01.ang, c01.z),
            hint,
          );
        }
      }
    }

    // Ruled circular bore wall between inner (a) and outer (R)
    for (let k = 0; k < nHole; k++) {
      const kn = (k + 1) % nHole;
      const a0 = holeAlpha(k);
      const a1 = holeAlpha(kn);
      const am = holeAlpha(k + 0.5);
      const y0 = rMesh * Math.cos(a0);
      const z0h = zH + rMesh * Math.sin(a0);
      const y1 = rMesh * Math.cos(a1);
      const z1h = zH + rMesh * Math.sin(a1);

      const pOut0 = cylPoint(R, toWorldAngle(Math.asin(clamp(y0 / R, -0.999, 0.999)), false), z0h);
      const pOut1 = cylPoint(R, toWorldAngle(Math.asin(clamp(y1 / R, -0.999, 0.999)), false), z1h);
      const pIn0 = cylPoint(a, toWorldAngle(Math.asin(clamp(y0 / a, -0.999, 0.999)), false), z0h);
      const pIn1 = cylPoint(a, toWorldAngle(Math.asin(clamp(y1 / a, -0.999, 0.999)), false), z1h);

      const hint = rotHint(0, -Math.cos(am), -Math.sin(am));
      b.addQuad(pIn0, pOut0, pOut1, pIn1, hint);
    }
  }

  // Two solid side strips connecting the +X and -X O-grid boxes
  for (const [startPhi, endPhi] of [
    [phiBox, Math.PI - phiBox],
    [Math.PI + phiBox, TAU - phiBox],
  ] as const) {
    for (let si = 0; si < STRIP_S; si++) {
      const p0 = startPhi + ((endPhi - startPhi) * si) / STRIP_S;
      const p1 = startPhi + ((endPhi - startPhi) * (si + 1)) / STRIP_S;
      const a0 = norm2pi(theta0 + p0);
      const a1 = norm2pi(theta0 + p1);
      const am = theta0 + 0.5 * (p0 + p1);

      for (let zi = 0; zi < OGRID_M; zi++) {
        const za = z0 + ((z1 - z0) * zi) / OGRID_M;
        const zb = z0 + ((z1 - z0) * (zi + 1)) / OGRID_M;

        b.addQuad(
          cylPoint(R, a0, za),
          cylPoint(R, a1, za),
          cylPoint(R, a1, zb),
          cylPoint(R, a0, zb),
          { x: Math.cos(am), y: Math.sin(am), z: 0 },
        );
        b.addQuad(
          cylPoint(a, a0, za),
          cylPoint(a, a1, za),
          cylPoint(a, a1, zb),
          cylPoint(a, a0, zb),
          { x: -Math.cos(am), y: -Math.sin(am), z: 0 },
        );
      }
    }
  }

  // End annuli (top always; bottom only when standalone, omitted when stitched to base tube)
  const capAngles = crossPinCollarAngles(res, tube);
  const rings: [number, number][] = [];
  if (!opts.omitBottomCap) rings.push([z0, -1]);
  if (!opts.omitTopCap) rings.push([z1, 1]);
  for (const [zc, sign] of rings) {
    const hint = { x: 0, y: 0, z: sign };
    for (let i = 0; i < capAngles.length; i++) {
      const t0 = capAngles[i];
      const t1 = capAngles[(i + 1) % capAngles.length];
      b.addQuad(
        cylPoint(R, t0, zc),
        cylPoint(R, t1, zc),
        cylPoint(a, t1, zc),
        cylPoint(a, t0, zc),
        hint,
      );
    }
  }

  return b.finish();
}

export interface ResolvedBaseHole {
  holeDiameter: number;
  /** hole centre distance from the proximal end (z = 0), mm */
  holeDistance: number;
  angleDeg: number;
  angleRad: number;
  /** hole centre z, mm (= holeDistance) */
  zH: number;
  /** solid collar mesh built around the hole: z ∈ [collarStart, collarEnd] */
  collarStart: number;
  collarEnd: number;
}

/**
 * Mounting cross-pin hole near the proximal end (z = 0) of one tube, or null when it is off,
 * not on this tube, or does not fit in the solid tube before the first cut (`firstCutZ`)
 * and within the tube length.
 */
/**
 * Hole centre distance from the proximal end that will actually be used: the setback asked
 * for, raised if needed so the hole's edge stays 0.4 mm clear of the tube end.
 */
export function baseHoleSetback(cfg: SegmentConfig, tube: 'outer' | 'inner'): { requested: number; used: number; raised: boolean } {
  const bh = cfg.baseHole;
  const r = clamp(bh?.holeDiameter ?? 0, 0.3, 8) / 2;
  const requested = tube === 'inner' ? (bh?.innerHoleDistance ?? bh?.holeDistance ?? 0) : (bh?.holeDistance ?? 0);
  const used = Math.max(r + 0.4, requested);
  return { requested, used, raised: used > requested + 1e-9 };
}

export function resolveBaseHole(
  cfg: SegmentConfig,
  tube: 'outer' | 'inner',
  firstCutZ = Infinity,
  tubeLength = Infinity,
): ResolvedBaseHole | null {
  const bh = cfg.baseHole;
  if (!bh?.enabled) return null;
  if (bh.tubes !== 'both' && bh.tubes !== tube) return null;
  const holeDiameter = clamp(bh.holeDiameter, 0.3, 8);
  const r = holeDiameter / 2;
  const holeDistance = baseHoleSetback(cfg, tube).used;
  const limit = Math.min(firstCutZ, tubeLength);
  if (holeDistance + r + 0.1 > limit) return null;
  return {
    holeDiameter,
    holeDistance,
    angleDeg: bh.angleDeg,
    angleRad: (bh.angleDeg * Math.PI) / 180,
    zH: holeDistance,
    collarStart: Math.max(0, holeDistance - r - 0.6),
    collarEnd: Math.min(holeDistance + r + 0.6, limit),
  };
}

/** The base hole as a tip-style collar spec over [collarStart, collarEnd]. */
function baseAsCollar(res: ResolvedBaseHole): ResolvedTipFeature {
  return {
    enabled: true,
    extension: res.collarEnd - res.collarStart,
    holeDiameter: res.holeDiameter,
    holeDistance: res.collarEnd - res.zH,
    angleDeg: res.angleDeg,
    angleRad: res.angleRad,
    z0: res.collarStart,
    z1: res.collarEnd,
    zH: res.zH,
  };
}

/** End-ring angles of the base collar (both ends), for stitching the tube mesh to it. */
export function baseCollarAngles(res: ResolvedBaseHole, tube: { od: number; id: number }): number[] {
  return crossPinCollarAngles(baseAsCollar(res), tube);
}

/**
 * Short solid collar over [collarStart, collarEnd] with the mounting hole at zH. Its top is
 * open (the tube body is stitched on); its bottom is the tube's proximal end face when
 * collarStart = 0, otherwise open too (a plain tube piece is stitched below).
 */
export function buildBaseCollar(res: ResolvedBaseHole, tube: { od: number; id: number }): Mesh {
  return buildCrossPinCollar(baseAsCollar(res), tube, { omitTopCap: true, omitBottomCap: res.collarStart > 1e-9 });
}

export function mergeMeshes(a: Mesh, b: Mesh): Mesh {
  const offset = a.positions.length / 3;
  return {
    positions: [...a.positions, ...b.positions],
    triangles: [...a.triangles, ...b.triangles.map((i) => i + offset)],
    volume: a.volume + b.volume,
  };
}
