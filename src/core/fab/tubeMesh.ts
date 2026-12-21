import type { CutType } from '../types';
import type { TubeGeometry } from '../geometry/section';

export interface MeshNotch {
  /** Axial centre of the notch, mm */
  zCenter: number;
  /** Notch axial length, mm */
  h: number;
  /** Cut parameter (chord depth or radial arc depth), mm */
  g: number;
  /** Direction of the removed material in the cross-section, rad (0 = +X) */
  cutAngle: number;
  /** Optional per-notch cut profile (defaults to the tube's cutType) */
  cutType?: CutType;
  /**
   * Radial cuts only: fillet radius of the four corners of the window on the unrolled outer
   * surface, mm (oval / stadium cutouts). Absent or 0 = sharp rectangle.
   */
  cornerRadius?: number;
}

/** Smallest corner radius that is modelled as rounded (smaller ones are cut sharp). */
const MIN_ROUNDED_CORNER = 0.01;

/**
 * A rounded (oval / stadium) radial window as a stack of abutting exact radial sectors:
 * each corner fillet becomes `stepsPerCorner` steps whose half-arc follows the fillet at the
 * step's mid-angle, and the straight middle stays one full-width sector. Used for the mesh
 * and the STEP cut tools; the 2D pattern and G-code use the exact arcs.
 */
export function expandRoundedNotch(n: MeshNotch, stepsPerCorner = 6): MeshNotch[] {
  const h = n.h;
  const g = n.g;
  const rc = Math.min(n.cornerRadius ?? 0, h / 2, g);
  const base: MeshNotch = { zCenter: n.zCenter, h: n.h, g: n.g, cutAngle: n.cutAngle, cutType: n.cutType };
  if (!(rc > MIN_ROUNDED_CORNER) || (n.cutType && n.cutType !== 'radial')) return [base];
  const z0 = n.zCenter - h / 2;
  const z1 = n.zCenter + h / 2;
  const N = Math.max(1, Math.round(stepsPerCorner));
  const t = (k: number) => (k / N) * (Math.PI / 2);
  // distance from the window edge d = rc(1 − cos t), half-arc there = g − rc + rc·sin t
  const dist = (k: number) => rc * (1 - Math.cos(t(k)));
  const halfAt = (tm: number) => g - rc + rc * Math.sin(tm);
  const out: MeshNotch[] = [];
  const push = (za: number, zb: number, gg: number) => {
    if (zb - za > 1e-6) {
      out.push({ zCenter: (za + zb) / 2, h: zb - za, g: Math.max(1e-6, gg), cutAngle: n.cutAngle, cutType: 'radial' });
    }
  };
  for (let k = 0; k < N; k++) push(z0 + dist(k), z0 + dist(k + 1), halfAt(0.5 * (t(k) + t(k + 1))));
  push(z0 + rc, z1 - rc, g);
  for (let k = N - 1; k >= 0; k--) push(z1 - dist(k + 1), z1 - dist(k), halfAt(0.5 * (t(k) + t(k + 1))));
  return out.length ? out : [base];
}

export interface Mesh {
  positions: number[];
  triangles: number[];
  /** Signed volume, mm^3 (positive if the winding is outward) */
  volume: number;
}

interface Vec3 { x: number; y: number; z: number }
type V2 = { x: number; y: number };

const TAU = Math.PI * 2;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const norm2pi = (a: number) => {
  let r = a % TAU;
  if (r < 0) r += TAU;
  return r;
};
/** smallest absolute angular difference */
const angDist = (a: number, b: number) => {
  let d = norm2pi(a - b);
  if (d > Math.PI) d = TAU - d;
  return d;
};

class Builder {
  positions: number[] = [];
  triangles: number[] = [];
  private add(p: Vec3) {
    const snap = (v: number) => (Math.abs(v) < 1e-9 ? 0 : v);
    this.positions.push(snap(p.x), snap(p.y), snap(p.z));
    return this.positions.length / 3 - 1;
  }
  addTri(a: Vec3, b: Vec3, c: Vec3, hint?: Vec3) {
    if (hint) {
      const ux = b.x - a.x, uy = b.y - a.y, uz = b.z - a.z;
      const vx = c.x - a.x, vy = c.y - a.y, vz = c.z - a.z;
      const nx = uy * vz - uz * vy;
      const ny = uz * vx - ux * vz;
      const nz = ux * vy - uy * vx;
      const dot = nx * hint.x + ny * hint.y + nz * hint.z;
      if (dot < 0) [b, c] = [c, b];
    }
    this.triangles.push(this.add(a), this.add(b), this.add(c));
  }
  addQuad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, hint?: Vec3) {
    this.addTri(a, b, c, hint);
    this.addTri(a, c, d, hint);
  }
  /** Triangulate a planar 2D polygon and lift it to z. */
  addPolygon(poly: V2[], z: number, hint: Vec3) {
    const pts = poly.map((p) => ({ ...p }));
    if (pts.length < 3) return;
    if (signedArea(pts) < 0) pts.reverse();
    const idx = earClip(pts);
    for (const [i, j, k] of idx) {
      this.addTri(
        { x: pts[i].x, y: pts[i].y, z },
        { x: pts[j].x, y: pts[j].y, z },
        { x: pts[k].x, y: pts[k].y, z },
        hint,
      );
    }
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

function signedArea(pts: V2[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const q = pts[(i + 1) % pts.length];
    s += p.x * q.y - q.x * p.y;
  }
  return s / 2;
}

function pointInTriangle(p: V2, a: V2, b: V2, c: V2): boolean {
  const d1 = (p.x - b.x) * (a.y - b.y) - (a.x - b.x) * (p.y - b.y);
  const d2 = (p.x - c.x) * (b.y - c.y) - (b.x - c.x) * (p.y - c.y);
  const d3 = (p.x - a.x) * (c.y - a.y) - (c.x - a.x) * (p.y - a.y);
  const neg = d1 < 0 || d2 < 0 || d3 < 0;
  const pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

/** Ear-clipping triangulation for a simple CCW polygon. */
export function earClip(poly: V2[]): [number, number, number][] {
  const n = poly.length;
  const idx = Array.from({ length: n }, (_, i) => i);
  const out: [number, number, number][] = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const i0 = idx[(i + idx.length - 1) % idx.length];
      const i1 = idx[i];
      const i2 = idx[(i + 1) % idx.length];
      const a = poly[i0];
      const b = poly[i1];
      const c = poly[i2];
      const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      if (cross <= 1e-12) continue;
      let contains = false;
      for (const j of idx) {
        if (j === i0 || j === i1 || j === i2) continue;
        if (pointInTriangle(poly[j], a, b, c)) {
          contains = true;
          break;
        }
      }
      if (contains) continue;
      out.push([i0, i1, i2]);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (idx.length === 3) out.push([idx[0], idx[1], idx[2]]);
  return out;
}

/** Boundary of the material removed by a single notch, in the local cut frame. */
export function removedRegion(tube: TubeGeometry, cutType: CutType, gRaw: number, steps = 40): V2[] {
  const R = tube.od / 2;
  const a = Math.max(0, tube.id / 2);
  const g = clamp(gRaw, 0, cutType === 'chord' ? 2 * R : Math.PI * R);
  const arc = (radius: number, t0: number, t1: number, n: number): V2[] => {
    const pts: V2[] = [];
    for (let i = 0; i <= n; i++) {
      const t = t0 + ((t1 - t0) * i) / n;
      pts.push({ x: radius * Math.cos(t), y: radius * Math.sin(t) });
    }
    return pts;
  };
  if (cutType === 'radial') {
    const th = Math.min(Math.PI, g / R);
    return [
      ...arc(R, -th, th, steps),
      ...arc(a, th, -th, Math.max(8, steps >> 1)),
    ];
  }
  const c = R - g;
  if (c <= -R + 1e-9) return [];
  const thR = Math.acos(clamp(c / R, -1, 1));
  const outer = arc(R, -thR, thR, steps);
  if (c >= a || c <= -a) {
    return outer;
  }
  const thA = Math.acos(clamp(c / a, -1, 1));
  const inner = arc(a, thA, -thA, Math.max(8, steps >> 1));
  return [...outer, ...inner];
}

interface NotchGeom {
  z0: number;
  z1: number;
  cutAngle: number;
  thetaOuter: number;
  thetaInner: number | null;
  c: number;
  g: number;
  cutType: CutType;
  /** Rounded-window steps: shared id (0 = a plain notch) and whether to cap each end. */
  group?: number;
  capLo?: boolean;
  capHi?: boolean;
}

/** Ring angles within [start, start + span], in order (wrapping through 0). */
function pickArc(ring: number[], start: number, span: number): number[] {
  const s = norm2pi(start);
  const picked: { d: number; ang: number }[] = [];
  for (let k = 0; k < ring.length - 1; k++) {
    let d = norm2pi(ring[k] - s);
    if (d > TAU - 1e-6) d = 0;
    if (d <= span + 1e-6) picked.push({ d, ang: ring[k] });
  }
  picked.sort((p, q) => p.d - q.d);
  return picked.map((p) => p.ang);
}

function notchGeometry(tube: TubeGeometry, cutType: CutType, n: MeshNotch): NotchGeom {
  const R = tube.od / 2;
  const a = Math.max(0, tube.id / 2);
  const g = clamp(n.g, 0, cutType === 'chord' ? 2 * R : Math.PI * R);
  const cutAngle = norm2pi(n.cutAngle);
  if (cutType === 'radial') {
    const th = Math.min(Math.PI, g / R);
    return {
      z0: n.zCenter - n.h / 2,
      z1: n.zCenter + n.h / 2,
      cutAngle,
      thetaOuter: th,
      thetaInner: th,
      c: R * Math.cos(th),
      g,
      cutType: 'radial',
    };
  }
  const c = R - g;
  const thetaOuter = Math.acos(clamp(c / R, -1, 1));
  const thetaInner = c < a && c > -a ? Math.acos(clamp(c / a, -1, 1)) : null;
  return {
    z0: n.zCenter - n.h / 2,
    z1: n.zCenter + n.h / 2,
    cutAngle,
    thetaOuter,
    thetaInner,
    c,
    g,
    cutType: 'chord',
  };
}

function pushUniqueAngle(target: number[], ang: number) {
  const aa = norm2pi(ang);
  if (
    !target.some(
      (x) =>
        Math.abs(x - aa) < 1e-7 ||
        Math.abs(x - aa - TAU) < 1e-7 ||
        Math.abs(aa - x - TAU) < 1e-7,
    )
  ) {
    target.push(aa);
  }
}

function findRingIndex(ring: number[], target: number): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < ring.length; i++) {
    const d = Math.abs(ring[i] - target);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function sliceRing(ring: number[], t0: number, t1: number): number[] {
  const i0 = t0 <= 1e-9 ? 0 : findRingIndex(ring, t0);
  const i1 = t1 >= TAU - 1e-9 ? ring.length - 1 : findRingIndex(ring, t1);
  if (i1 <= i0) return [ring[i0], ring[Math.min(ring.length - 1, i0 + 1)]];
  return ring.slice(i0, i1 + 1);
}

/**
 * Solid mesh of a notched tube lying along +Z.
 *
 * Uses per-z-band angular discretization with two-pointer zipper stitching
 * between rings so exact notch/slot angles are preserved without global mesh
 * blowup or 5° quantization.
 */
export function buildTubeMesh(
  tube: TubeGeometry,
  cutType: CutType,
  notches: MeshNotch[],
  totalLength: number,
  opts: { omitTopCap?: boolean; extraTopAngles?: number[]; omitBottomCap?: boolean; extraBottomAngles?: number[] } = {},
): Mesh {
  const R = tube.od / 2;
  const a = Math.max(0, tube.id / 2);
  const b = new Builder();
  const expanded: NotchGeom[] = [];
  let groupSeq = 0;
  for (const n of notches) {
    const ct = n.cutType ?? cutType;
    const steps = ct === 'radial' && (n.cornerRadius ?? 0) > MIN_ROUNDED_CORNER ? expandRoundedNotch({ ...n, cutType: 'radial' }) : [n];
    const gid = steps.length > 1 ? ++groupSeq : 0;
    steps.forEach((s, j) => {
      const g = notchGeometry(tube, ct, s);
      g.group = gid;
      g.capLo = j === 0;
      g.capHi = j === steps.length - 1;
      expanded.push(g);
    });
  }
  const geoms = expanded.filter((n) => n.z0 >= -1e-9 && n.z1 <= totalLength + 1e-9 && n.z1 > n.z0 + 1e-9);
  geoms.sort((p, q) => p.z0 - q.z0);

  const nFill = 72;
  const baseAngles: number[] = [];
  // Fill angles only smooth the cylinder; drop any that sit almost (not exactly) on a cut edge,
  // which would leave a sliver (vertices microns apart that STL tools merge into open edges).
  // Exact matches are merged by pushUniqueAngle, so those fill angles stay: dropping them would
  // also remove them from every band where that cut is absent.
  const cutEdges: number[] = [];
  for (const g of geoms) {
    for (const th of [g.thetaOuter, g.thetaInner]) {
      if (th !== null) cutEdges.push(norm2pi(g.cutAngle + th), norm2pi(g.cutAngle - th));
    }
    if (g.cutType === 'chord') cutEdges.push(norm2pi(g.cutAngle + Math.PI));
  }
  for (let i = 0; i < nFill; i++) {
    const ang = (TAU * i) / nFill;
    // angle 0 must stay: each ring is swept from it round to 2π
    if (i > 0 && cutEdges.some((e) => {
      const d = angDist(e, ang);
      return d < 1e-3 && d >= 1e-7;
    })) continue;
    pushUniqueAngle(baseAngles, ang);
  }

  const zs: number[] = [0, totalLength];
  for (const g of geoms) zs.push(g.z0, g.z1);
  zs.sort((p, q) => p - q);
  const zStations: number[] = [];
  for (const z of zs) {
    if (zStations.length === 0 || z - zStations[zStations.length - 1] > 1e-6) zStations.push(z);
  }
  const zStationIndex = (zTarget: number): number => {
    let best = 0;
    let bestD = Infinity;
    for (let i = 0; i < zStations.length; i++) {
      const d = Math.abs(zStations[i] - zTarget);
      if (d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best;
  };

  const bandActive: NotchGeom[][] = [];
  const bandAngles: number[][] = [];
  for (let zi = 0; zi < zStations.length - 1; zi++) {
    const zm = 0.5 * (zStations[zi] + zStations[zi + 1]);
    const active = geoms.filter((g) => zm > g.z0 + 1e-9 && zm < g.z1 - 1e-9);
    bandActive.push(active);

    const angs = baseAngles.slice();
    for (const g of active) {
      pushUniqueAngle(angs, g.cutAngle + g.thetaOuter);
      pushUniqueAngle(angs, g.cutAngle - g.thetaOuter);
      if (g.thetaInner !== null) {
        pushUniqueAngle(angs, g.cutAngle + g.thetaInner);
        pushUniqueAngle(angs, g.cutAngle - g.thetaInner);
      } else if (g.cutType === 'chord' && g.c <= -a) {
        pushUniqueAngle(angs, g.cutAngle + Math.PI);
      }
    }
    angs.sort((p, q) => p - q);
    angs.push(TAU);
    bandAngles.push(angs);
  }

  const ringAngles: number[][] = [];
  const exactTop = !!(opts.omitTopCap && opts.extraTopAngles && opts.extraTopAngles.length >= 3 && bandActive[bandActive.length - 1]?.length === 0);
  // Exact bottom ring: a mounting-hole collar is stitched below z = 0 of this mesh.
  const exactBottom = !!(opts.omitBottomCap && opts.extraBottomAngles && opts.extraBottomAngles.length >= 3 && bandActive[0]?.length === 0);
  for (let zi = 0; zi < zStations.length; zi++) {
    if (exactBottom && zi === 0) {
      ringAngles.push(opts.extraBottomAngles!.slice().sort((p, q) => p - q));
      continue;
    }
    if (exactTop && zi === zStations.length - 1) {
      const top = opts.extraTopAngles!.slice().sort((p, q) => p - q);
      ringAngles.push(top);
      continue;
    }
    const angs: number[] = [];
    if (zi > 0) {
      for (let k = 0; k < bandAngles[zi - 1].length - 1; k++) {
        pushUniqueAngle(angs, bandAngles[zi - 1][k]);
      }
    }
    if (zi < bandAngles.length) {
      for (let k = 0; k < bandAngles[zi].length - 1; k++) {
        pushUniqueAngle(angs, bandAngles[zi][k]);
      }
    }
    angs.sort((p, q) => p - q);
    angs.push(TAU);
    ringAngles.push(angs);
  }

  const materialAt = (theta: number, band: number, inner: boolean): boolean => {
    for (const g of bandActive[band]) {
      if (inner && g.cutType === 'chord' && g.c <= -a) {
        // Entire inner bore is removed across this deep chord notch.
        return false;
      }
      const th = inner ? g.thetaInner : g.thetaOuter;
      if (th !== null && angDist(theta, g.cutAngle) <= th) return false;
    }
    return true;
  };

  const cylPt = (radius: number, ang: number, z: number): Vec3 => ({
    x: radius * Math.cos(ang),
    y: radius * Math.sin(ang),
    z,
  });

  // Outer and inner cylindrical surfaces via two-pointer zipper between ringAngles[zi] and ringAngles[zi+1]
  for (let zi = 0; zi < zStations.length - 1; zi++) {
    const z0 = zStations[zi];
    const z1 = zStations[zi + 1];
    if (z1 - z0 < 1e-9) continue;
    const bAngs = bandAngles[zi];
    const botRing = ringAngles[zi];
    const topRing = ringAngles[zi + 1];

    if ((exactTop && zi === zStations.length - 2) || (exactBottom && zi === 0)) {
      // Periodic solid band matching exact collar angles at the tube end(s)
      const strip = (ring: number[]) => (ring.length && ring[ring.length - 1] >= TAU - 1e-9 ? ring.slice(0, -1) : ring.slice());
      const B = strip(botRing);
      B.push(B[0] + TAU);
      const T = strip(topRing);
      T.push(T[0] + TAU);
      const emitPeriodic = (radius: number, normalSign: 1 | -1) => {
        let ib = 0;
        let it = 0;
        while (ib < B.length - 1 || it < T.length - 1) {
          const canB = ib < B.length - 1;
          const canT = it < T.length - 1;
          if (!canT || (canB && B[ib + 1] <= T[it + 1] + 1e-12)) {
            const a0 = norm2pi(B[ib]);
            const a1 = norm2pi(B[ib + 1]);
            const at = norm2pi(T[it]);
            const am = 0.5 * (B[ib] + B[ib + 1]);
            b.addTri(
              cylPt(radius, a0, z0),
              cylPt(radius, a1, z0),
              cylPt(radius, at, z1),
              { x: normalSign * Math.cos(am), y: normalSign * Math.sin(am), z: 0 },
            );
            ib++;
          } else {
            const ab = norm2pi(B[ib]);
            const t0 = norm2pi(T[it]);
            const t1 = norm2pi(T[it + 1]);
            const am = 0.5 * (T[it] + T[it + 1]);
            b.addTri(
              cylPt(radius, ab, z0),
              cylPt(radius, t1, z1),
              cylPt(radius, t0, z1),
              { x: normalSign * Math.cos(am), y: normalSign * Math.sin(am), z: 0 },
            );
            it++;
          }
        }
      };
      emitPeriodic(R, 1);
      if (a > 1e-6) emitPeriodic(a, -1);
      continue;
    }

    for (let ai = 0; ai < bAngs.length - 1; ai++) {
      const t0 = bAngs[ai];
      const t1 = bAngs[ai + 1];
      if (t1 - t0 < 1e-9) continue;
      const tm = 0.5 * (t0 + t1);
      const B = sliceRing(botRing, t0, t1);
      const T = sliceRing(topRing, t0, t1);

      const emitZipper = (radius: number, normalSign: 1 | -1) => {
        let ib = 0;
        let it = 0;
        while (ib < B.length - 1 || it < T.length - 1) {
          const canB = ib < B.length - 1;
          const canT = it < T.length - 1;
          if (!canT || (canB && B[ib + 1] <= T[it + 1] + 1e-12)) {
            const am = 0.5 * (B[ib] + B[ib + 1]);
            b.addTri(
              cylPt(radius, B[ib], z0),
              cylPt(radius, B[ib + 1], z0),
              cylPt(radius, T[it], z1),
              { x: normalSign * Math.cos(am), y: normalSign * Math.sin(am), z: 0 },
            );
            ib++;
          } else {
            const am = 0.5 * (T[it] + T[it + 1]);
            b.addTri(
              cylPt(radius, B[ib], z0),
              cylPt(radius, T[it + 1], z1),
              cylPt(radius, T[it], z1),
              { x: normalSign * Math.cos(am), y: normalSign * Math.sin(am), z: 0 },
            );
            it++;
          }
        }
      };

      if (materialAt(tm, zi, false)) emitZipper(R, 1);
      if (a > 1e-6 && materialAt(tm, zi, true)) emitZipper(a, -1);
    }
  }

  // Notch walls & end caps
  for (const g of geoms) {
    const iz0 = zStationIndex(g.z0);
    const iz1 = zStationIndex(g.z1);
    const ca = Math.cos(g.cutAngle);
    const sa = Math.sin(g.cutAngle);
    const to3 = (x: number, y: number, z: number): Vec3 => ({
      x: x * ca - y * sa,
      y: x * sa + y * ca,
      z,
    });

    if (g.cutType === 'radial') {
      for (const side of [-1, 1] as const) {
        const thLocal = side * g.thetaOuter;
        const targetAng = norm2pi(g.cutAngle + thLocal);
        const dir = { x: -Math.sin(thLocal), y: Math.cos(thLocal) };
        const hint = to3(-side * dir.x, -side * dir.y, 0);
        for (let zi = iz0; zi < iz1; zi++) {
          const za = zStations[zi];
          const zb = zStations[zi + 1];
          const angA = ringAngles[zi][findRingIndex(ringAngles[zi], targetAng)];
          const angB = ringAngles[zi + 1][findRingIndex(ringAngles[zi + 1], targetAng)];
          b.addQuad(
            cylPt(a, angA, za),
            cylPt(R, angA, za),
            cylPt(R, angB, zb),
            cylPt(a, angB, zb),
            hint,
          );
        }
      }
    } else {
      const c = g.c;
      const yR = Math.sqrt(Math.max(0, R * R - c * c));
      const yA = g.thetaInner !== null ? Math.sqrt(Math.max(0, a * a - c * c)) : 0;
      const faces: [number, number][] = g.thetaInner !== null
        ? [[yA, yR], [-yR, -yA]]
        : g.c <= -a
          ? [[-yR, 0], [0, yR]]
          : [[-yR, yR]];
      const hint = to3(1, 0, 0);
      for (const [y0, y1] of faces) {
        for (let zi = iz0; zi < iz1; zi++) {
          const za = zStations[zi];
          const zb = zStations[zi + 1];
          b.addQuad(
            to3(c, y0, za),
            to3(c, y1, za),
            to3(c, y1, zb),
            to3(c, y0, zb),
            hint,
          );
        }
      }
    }

    // Notch end faces using the exact ringAngles at z0 and z1.
    const capArc = (ring: number[], center: number, theta: number): V2[] => {
      const start = norm2pi(center - theta);
      const span = 2 * theta;
      const picked: { d: number; ang: number }[] = [];
      for (let k = 0; k < ring.length - 1; k++) {
        const ang = ring[k];
        let d = norm2pi(ang - start);
        if (d > TAU - 1e-6) d = 0;
        if (d <= span + 1e-6) picked.push({ d, ang });
      }
      picked.sort((p, q) => p.d - q.d);
      const pts: V2[] = [];
      for (const { ang } of picked) {
        const pt = { x: Math.cos(ang), y: Math.sin(ang) };
        if (pts.length === 0 || Math.hypot(pt.x - pts[pts.length - 1].x, pt.y - pts[pts.length - 1].y) > 1e-7) {
          pts.push(pt);
        }
      }
      return pts;
    };

    const emitCapAt = (z: number, ring: number[], hintZ: 1 | -1) => {
      const outerUnit = capArc(ring, g.cutAngle, g.thetaOuter);
      const outerPts = outerUnit.map((u) => ({ x: R * u.x, y: R * u.y }));
      if (g.cutType === 'radial') {
        const innerPts = outerUnit.slice().reverse().map((u) => ({ x: a * u.x, y: a * u.y }));
        b.addPolygon([...outerPts, ...innerPts], z, { x: 0, y: 0, z: hintZ });
        return;
      }
      if (g.thetaInner !== null) {
        const innerUnit = capArc(ring, g.cutAngle, g.thetaInner);
        const innerPts = innerUnit.reverse().map((u) => ({ x: a * u.x, y: a * u.y }));
        b.addPolygon([...outerPts, ...innerPts], z, { x: 0, y: 0, z: hintZ });
        return;
      }
      if (g.c <= -a && outerPts.length >= 3 && a > 1e-6) {
        // Deep chord past the inner bore: split at (c, 0) and (cutAngle + pi) into two simple halves.
        const midIdx = Math.floor(outerPts.length / 2);
        const midAng = Math.atan2(outerUnit[midIdx].y, outerUnit[midIdx].x);
        const innerCirc: V2[] = [];
        const oppAng = norm2pi(g.cutAngle + Math.PI);
        const startInner = norm2pi(midAng);
        const sortedInner: { d: number; ang: number }[] = [];
        for (let k = 0; k < ring.length - 1; k++) {
          const ang = ring[k];
          sortedInner.push({ d: norm2pi(ang - startInner), ang });
        }
        sortedInner.sort((p, q) => p.d - q.d);
        let oppIdx = 0;
        let oppBest = Infinity;
        for (let k = 0; k < sortedInner.length; k++) {
          innerCirc.push({ x: a * Math.cos(sortedInner[k].ang), y: a * Math.sin(sortedInner[k].ang) });
          const dOpp = angDist(sortedInner[k].ang, oppAng);
          if (dOpp < oppBest) {
            oppBest = dOpp;
            oppIdx = k;
          }
        }
        const chordMid = { x: to3(g.c, 0, z).x, y: to3(g.c, 0, z).y };
        const halfA = [
          ...outerPts.slice(midIdx),
          chordMid,
          ...innerCirc.slice(0, oppIdx + 1).reverse(),
        ];
        const halfB = [
          ...outerPts.slice(0, midIdx + 1),
          innerCirc[0],
          ...innerCirc.slice(oppIdx).reverse(),
          chordMid,
        ];
        b.addPolygon(halfA, z, { x: 0, y: 0, z: hintZ });
        b.addPolygon(halfB, z, { x: 0, y: 0, z: hintZ });
        return;
      }
      b.addPolygon(outerPts, z, { x: 0, y: 0, z: hintZ });
    };

    if (g.capLo !== false && g.z0 > 1e-9) emitCapAt(g.z0, ringAngles[iz0], 1);
    if (g.capHi !== false && g.z1 < totalLength - 1e-9) emitCapAt(g.z1, ringAngles[iz1], -1);
  }

  // Rounded windows: where two stacked steps meet, the change in width leaves an annular
  // sector on each side. It faces the void: +z if the step above is wider, −z if narrower.
  const groups = new Map<number, NotchGeom[]>();
  for (const g of geoms) {
    if (!g.group) continue;
    const list = groups.get(g.group) ?? [];
    list.push(g);
    groups.set(g.group, list);
  }
  for (const list of groups.values()) {
    list.sort((p, q) => p.z0 - q.z0);
    for (let j = 0; j + 1 < list.length; j++) {
      const lo = list[j];
      const hi = list[j + 1];
      if (Math.abs(hi.z0 - lo.z1) > 1e-6) continue;
      const tA = lo.thetaOuter;
      const tB = hi.thetaOuter;
      if (Math.abs(tB - tA) < 1e-9) continue;
      const z = lo.z1;
      const ring = ringAngles[zStationIndex(z)];
      const tMin = Math.min(tA, tB);
      const tMax = Math.max(tA, tB);
      const hintZ: 1 | -1 = tB > tA ? 1 : -1;
      for (const start of [lo.cutAngle + tMin, lo.cutAngle - tMax]) {
        const angs = pickArc(ring, start, tMax - tMin);
        if (angs.length < 2) continue;
        const outerPts = angs.map((ang) => ({ x: R * Math.cos(ang), y: R * Math.sin(ang) }));
        const innerPts = angs.slice().reverse().map((ang) => ({ x: a * Math.cos(ang), y: a * Math.sin(ang) }));
        b.addPolygon([...outerPts, ...innerPts], z, { x: 0, y: 0, z: hintZ });
      }
    }
  }

  // Tube end annuli (respecting cuts touching the tube ends and omitTopCap)
  const endDefs: { z: number; sign: -1 | 1; ring: number[]; band: number }[] = opts.omitBottomCap
    ? []
    : [{ z: 0, sign: -1, ring: ringAngles[0], band: 0 }];
  if (!opts.omitTopCap) {
    endDefs.push({
      z: totalLength,
      sign: 1,
      ring: ringAngles[ringAngles.length - 1],
      band: Math.max(0, bandActive.length - 1),
    });
  }
  for (const { z, sign, ring, band } of endDefs) {
    const hint = { x: 0, y: 0, z: sign };
    for (let ai = 0; ai < ring.length - 1; ai++) {
      const t0 = ring[ai];
      const t1 = ring[ai + 1];
      if (t1 - t0 < 1e-9) continue;
      const tm = 0.5 * (t0 + t1);
      const cutAtEnd = z === 0 ? geoms.some((g) => g.z0 <= 1e-9 && bandActive[band]?.includes(g)) : geoms.some((g) => g.z1 >= totalLength - 1e-9 && bandActive[band]?.includes(g));
      if (cutAtEnd && !materialAt(tm, band, false)) continue;
      if (a > 1e-6) {
        b.addQuad(
          cylPt(R, t0, z),
          cylPt(R, t1, z),
          cylPt(a, t1, z),
          cylPt(a, t0, z),
          hint,
        );
      } else {
        b.addTri({ x: 0, y: 0, z }, cylPt(R, t0, z), cylPt(R, t1, z), hint);
      }
    }
  }

  return b.finish();
}

/** Signed volume of a closed triangle mesh, mm³ (positive with outward winding). */
export function meshVolume(mesh: { positions: number[]; triangles: number[] }): number {
  const P = mesh.positions;
  let v = 0;
  for (let t = 0; t < mesh.triangles.length; t += 3) {
    const ia = mesh.triangles[t] * 3, ib = mesh.triangles[t + 1] * 3, ic = mesh.triangles[t + 2] * 3;
    v += (P[ia] * (P[ib + 1] * P[ic + 2] - P[ib + 2] * P[ic + 1])
      - P[ia + 1] * (P[ib] * P[ic + 2] - P[ib + 2] * P[ic])
      + P[ia + 2] * (P[ib] * P[ic + 1] - P[ib + 1] * P[ic])) / 6;
  }
  return v;
}

export interface StlEntry {
  mesh: Mesh;
  offsetX?: number;
  offsetY?: number;
  /** outer radius, used to lay the tube flat on a print bed */
  radius?: number;
}

/**
 * ASCII STL writer.
 * With printOrientation the tube axis (model +Z) is laid along +Y on the print
 * bed, so the slicer's layers run along the tube axis (recommended for CPPRs).
 */
export function meshesToStl(
  entries: StlEntry[],
  name = 'cppr',
  opts: { printOrientation?: boolean } = {},
): string {
  const lines: string[] = [`solid ${name.replace(/\s+/g, '_')}`];
  const f = (v: number) => (Math.abs(v) < 1e-9 ? '0' : v.toFixed(4));
  const print = !!opts.printOrientation;
  for (const { mesh, offsetX = 0, offsetY = 0, radius = 0 } of entries) {
    const P = mesh.positions;
    const V = (i: number): [number, number, number] => {
      const x = P[i];
      const y = P[i + 1];
      const z = P[i + 2];
      return print ? [x + offsetX, z + offsetY, radius - y] : [x + offsetX, y + offsetY, z];
    };
    for (let t = 0; t < mesh.triangles.length; t += 3) {
      const a = V(mesh.triangles[t] * 3);
      const b = V(mesh.triangles[t + 1] * 3);
      const c = V(mesh.triangles[t + 2] * 3);
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      lines.push(`  facet normal ${f(nx)} ${f(ny)} ${f(nz)}`);
      lines.push('    outer loop');
      lines.push(`      vertex ${f(a[0])} ${f(a[1])} ${f(a[2])}`);
      lines.push(`      vertex ${f(b[0])} ${f(b[1])} ${f(b[2])}`);
      lines.push(`      vertex ${f(c[0])} ${f(c[1])} ${f(c[2])}`);
      lines.push('    endloop');
      lines.push('  endfacet');
    }
  }
  lines.push(`endsolid ${name.replace(/\s+/g, '_')}`);
  return lines.join('\n');
}

/** Single tube in the recommended print orientation. */
export function meshToStl(mesh: Mesh, name: string, radius: number): string {
  return meshesToStl([{ mesh, radius }], name, { printOrientation: true });
}

/** Binary STL (compact, accepted by every slicer). */
export function meshesToStlBinary(
  entries: StlEntry[],
  name = 'cppr',
  opts: { printOrientation?: boolean } = {},
): Uint8Array {
  const print = !!opts.printOrientation;
  const triCount = entries.reduce((a, e) => a + e.mesh.triangles.length / 3, 0);
  const buf = new ArrayBuffer(84 + triCount * 50);
  const view = new DataView(buf);
  const header = new TextEncoder().encode(`CPPR Studio · ${name}`).slice(0, 79);
  new Uint8Array(buf, 0, header.length).set(header);
  view.setUint32(80, triCount, true);
  let off = 84;
  for (const { mesh, offsetX = 0, offsetY = 0, radius = 0 } of entries) {
    const P = mesh.positions;
    const V = (i: number): [number, number, number] => {
      const x = P[i], y = P[i + 1], z = P[i + 2];
      return print ? [x + offsetX, z + offsetY, radius - y] : [x + offsetX, y + offsetY, z];
    };
    for (let t = 0; t < mesh.triangles.length; t += 3) {
      const a = V(mesh.triangles[t] * 3);
      const b = V(mesh.triangles[t + 1] * 3);
      const c = V(mesh.triangles[t + 2] * 3);
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
      const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      view.setFloat32(off, nx, true); view.setFloat32(off + 4, ny, true); view.setFloat32(off + 8, nz, true);
      view.setFloat32(off + 12, a[0], true); view.setFloat32(off + 16, a[1], true); view.setFloat32(off + 20, a[2], true);
      view.setFloat32(off + 24, b[0], true); view.setFloat32(off + 28, b[1], true); view.setFloat32(off + 32, b[2], true);
      view.setFloat32(off + 36, c[0], true); view.setFloat32(off + 40, c[1], true); view.setFloat32(off + 44, c[2], true);
      view.setUint16(off + 48, 0, true);
      off += 50;
    }
  }
  return new Uint8Array(buf);
}

export function meshToStlBinary(mesh: Mesh, name: string, radius: number): Uint8Array {
  return meshesToStlBinary([{ mesh, radius }], name, { printOrientation: true });
}
