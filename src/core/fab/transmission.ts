import type { PlanarTransmission, Project, SegmentConfig, TransmissionPattern } from '../types';

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
export const norm2pi = (a: number) => {
  let r = a % TAU;
  if (r < 0) r += TAU;
  return r;
};

/** One circumferential laser/print slot on the unrolled tube. */
export interface TransmissionCut {
  /** centre angle, rad (0 = +X) */
  angleCenter: number;
  /** angular span, rad */
  angleSpan: number;
  z0: number;
  z1: number;
  /**
   * Fillet radius of the four corners on the unrolled outer surface, mm (0 or absent =
   * sharp rectangle). Already clamped to half the axial height and half the arc length.
   */
  cornerRadius?: number;
}

/**
 * Orthogonal-oval corner fillet radius, mm: 0 (auto) gives a full stadium (kerf / 2); any
 * value is clamped to kerf / 2 and half the cutout arc length.
 */
export function resolveCornerRadius(cornerRadius: number | undefined, kerf: number, slotArc: number): number {
  const cap = Math.max(0, Math.min(kerf / 2, slotArc / 2));
  const want = Number.isFinite(cornerRadius) && (cornerRadius as number) > 0 ? (cornerRadius as number) : cap;
  return Math.min(want, cap);
}

/**
 * Number of rings until a cutout recurs within 45° of the same plane (mod 180°): 1 for a
 * 0° riffle, 2 for 90° (rings alternate between two orthogonal planes).
 */
export function cardanPlaneRecurrence(riffleDeg: number): number {
  const r = Number.isFinite(riffleDeg) ? riffleDeg : 90;
  for (let j = 1; j <= 12; j++) {
    const d = planeMod180(j * r);
    if (Math.min(d, 180 - d) <= 45 + 1e-9) return j;
  }
  return 12;
}

export interface TransmissionMeta {
  /** pattern type */
  pattern: SegmentConfig['transmission']['pattern'];
  /** number of discrete bending segments */
  segments: number;
  /** number of slot rows/levels per segment */
  levels: number;
  /** number of slots per revolution */
  slotsPerRev: number;
  /** angular slot width, deg */
  slotAngleDeg: number;
  /** angular post width α, deg */
  postDeg: number;
  /** angular bridge width β, deg */
  bridgeDeg: number;
  /** solid gap between segments, mm */
  gap: number;
  /** bending-segment length Lb, mm */
  segmentLength: number;
  /** slot kerf, mm */
  kerf: number;
  /** pitch between rows, mm */
  pitch: number;
  /** smallest solid feature (kerf or post/bridge arc), mm */
  minFeature: number;
  achievableCurvature: number;
  requiredCurvature: number;
  slotCount: number;
  /** z where the pattern starts (proximal solid lead-in), mm */
  leadIn: number;
}

/** Normalise a plane angle (deg) to [0, 180): a planar notch pair is symmetric under +180°. */
export const planeMod180 = (deg: number) => {
  let r = deg % 180;
  if (r < 0) r += 180;
  return Math.abs(r - 180) < 1e-9 ? 0 : r;
};

/**
 * Bending plane(s) of the enabled upstream sections that a section's transmission runs
 * through, as angles in that section's own tube frame (deg, [0, 180)).
 *
 * Each section's frame is the previous section's tip frame rotated by its rollDeg about
 * the tube axis, and every section bends in its local x–z plane. A direction at angle φ
 * in section j's frame therefore sits at φ − Σ(roll of sections j+1..k) in section k's
 * frame. Returns [] for the first section or when no upstream section bends.
 */
export function upstreamBendPlanesDeg(project: Project, segmentId: string): number[] {
  const enabled = project.segments.filter((s) => s.enabled);
  const k = enabled.findIndex((s) => s.id === segmentId);
  if (k <= 0) return [];
  const planes: number[] = [];
  let rollSum = 0;
  for (let j = k - 1; j >= 0; j--) {
    rollSum += enabled[j + 1].rollDeg;
    const up = enabled[j];
    if (!(up.notches > 0) || !(up.activeLength > 0)) continue;
    const plane = planeMod180(-rollSum);
    const dup = planes.some((p) => {
      const d = Math.abs(p - plane);
      return Math.min(d, 180 - d) < 1;
    });
    if (!dup) planes.push(plane);
  }
  return planes;
}

/** Largest angular misalignment (deg) between the planar notch planes and the upstream planes. */
export function planarMisalignmentDeg(planar: PlanarTransmission, upstream: number[]): number {
  let worst = 0;
  for (const u of upstream) {
    let best = 90;
    for (const p of planar.planesDeg) {
      const d = Math.abs(planeMod180(p) - planeMod180(u));
      best = Math.min(best, Math.min(d, 180 - d));
    }
    worst = Math.max(worst, best);
  }
  return worst;
}

export function effectiveTransmissionPattern(
  cfg: SegmentConfig,
  tube: 'outer' | 'inner',
): TransmissionPattern {
  const tr = cfg.transmission;
  if (tube === 'inner' && tr.innerPattern && tr.innerPattern !== 'same') return tr.innerPattern;
  return tr.pattern;
}

export interface TransmissionDesign {
  cuts: TransmissionCut[];
  meta: TransmissionMeta;
  notes: string[];
}

interface TubeGeom {
  R: number;
  a: number;
}

function tubeProps(cfg: SegmentConfig, tube: 'outer' | 'inner'): TubeGeom {
  const spec = tube === 'outer' ? cfg.outerTube : cfg.innerTube;
  return { R: spec.od / 2, a: Math.max(0, spec.od / 2 - spec.wall) };
}

/**
 * Transmission pattern geometry.
 *
 * Discrete asymmetric design (Dang et al., ISMR 2024, Fig. 4): each bending
 * segment contains `levels` staggered rows of `n` circumferential slots. Every
 * row preserves two continuous solid posts of angular width α 180° apart while
 * consecutive rows overlap by angle β, producing (n−1) staggered overlaps per
 * 180° half and uncut circumferential bridges of width W = S − 2β. Successive
 * segments are separated by solid gap g and riffled by the golden angle.
 *
 * Brickwork: staggered rows of short circumferential slots.
 */
export function transmissionDesign(
  cfg: SegmentConfig,
  tube: 'outer' | 'inner',
): TransmissionDesign {
  const tr = cfg.transmission;
  const pattern = effectiveTransmissionPattern(cfg, tube);
  const T = Math.max(0, tr.length);
  const { R, a } = tubeProps(cfg, tube);
  const clearance = Math.max(0.02, (cfg.outerTube.od - 2 * cfg.outerTube.wall - cfg.innerTube.od) / 2);
  const notes: string[] = [];
  const emptyMeta: TransmissionMeta = {
    pattern, segments: 0, levels: 0, slotsPerRev: 0,
    slotAngleDeg: 0, postDeg: tr.separationDeg, bridgeDeg: tr.overlapDeg,
    gap: 0, segmentLength: 0, kerf: tr.kerf, pitch: tr.pitch,
    minFeature: 0, achievableCurvature: 0, requiredCurvature: tr.maxCurvature,
    slotCount: 0, leadIn: 0,
  };
  if (pattern === 'solid' || T <= 0) {
    return { cuts: [], meta: emptyMeta, notes: ['The transmission section is solid.'] };
  }

  if (pattern === 'planar') {
    // Both tubes of the pair share the section frame, so the windows use the same plane.
    return planarDesign(cfg, R, a, clearance, T, emptyMeta);
  }
  if (pattern === 'cardan_oval') {
    return cardanOvalDesign(cfg, R, a, clearance, T, emptyMeta);
  }

  const cuts: TransmissionCut[] = [];
  const leadIn = Math.min(1, Math.max(0.25, tr.kerf));
  const k = clamp(tr.kerf, 0.01, 10);
  const pitchWasClamped = tr.pitch < k * 1.02;
  const pitch = Math.max(k * 1.02, tr.pitch);
  const axialRib = Math.max(0, pitch - k);
  if (pitchWasClamped) {
    notes.push('Row pitch is close to the kerf; the rows may merge. Increase the pitch.');
  }

  if (pattern === 'brickwork') {
    const n = Math.max(2, Math.round(tr.cutsPerRev));
    const overlapRad = clamp(tr.overlapDeg, -30, 120) * DEG;
    const minBridge = 3 * DEG;
    const slotSpan = clamp(Math.PI / n + overlapRad, 3 * DEG, Math.max(3 * DEG, TAU / n - minBridge));
    const rows = Math.max(0, Math.floor((T - leadIn) / pitch));
    for (let r = 0; r < rows; r++) {
      const z0 = leadIn + r * pitch;
      const z1 = Math.min(T, z0 + k);
      const off = (r % 2) * (TAU / n / 2);
      for (let i = 0; i < n; i++) {
        const center = norm2pi(off + (i * TAU) / n);
        cuts.push({ angleCenter: center, angleSpan: slotSpan, z0, z1 });
      }
    }
    const arc = ((R + a) / 2) * (TAU / n - slotSpan);
    const minFeature = Math.min(k, axialRib, Math.max(0, arc));
    if (minFeature < 0.35) {
      notes.push(
        `Smallest solid feature is ${minFeature.toFixed(2)} mm. FDM printers need ≈0.4 mm; ` +
          'increase the kerf or use a coarser pattern for printing.',
      );
    }
    return {
      cuts,
      meta: {
        ...emptyMeta,
        segments: rows, levels: 1, slotsPerRev: n,
        slotAngleDeg: (slotSpan / DEG), postDeg: 0, bridgeDeg: (TAU / n - slotSpan) / DEG,
        gap: 0, segmentLength: k, kerf: k, pitch, minFeature,
        achievableCurvature: 0,
        slotCount: cuts.length, leadIn,
      },
      notes,
    };
  }

  // Discrete asymmetric design (Dang et al., ISMR 2024, Fig. 4)
  const nRaw = Math.max(2, Math.round(tr.cutsPerRev));
  const n = nRaw % 2 === 0 ? nRaw : nRaw + 1;
  const levels = Math.max(2, Math.round(tr.levels));
  const Lb = (levels - 1) * pitch + k;
  let gap = Math.max(0, tr.gap);
  if (gap <= 0) {
    // Dang et al., ISMR 2024, Eq. (1): u_max ≈ 8c / L², L = 2·Lb + g (worst case: same-plane
    // bending segments recur every second segment, so the span is two segments and one gap).
    const L = tr.maxCurvature > 1e-9 ? Math.sqrt((8 * clearance) / tr.maxCurvature) : Infinity;
    gap = Math.max(0, Number.isFinite(L) ? L - 2 * Lb : 0);
  }
  const Lfull = 2 * Lb + gap;
  const achievable = Lfull > 1e-9 ? (8 * clearance) / (Lfull * Lfull) : 0;
  const period = Lb + gap;
  const segments = T - leadIn + 1e-9 >= Lb ? Math.max(0, Math.floor((T - leadIn + gap + 1e-9) / period)) : 0;
  const alpha = clamp(tr.separationDeg, 1, 120) * DEG;
  const beta = n > 2 ? clamp(tr.overlapDeg, 0, 120) * DEG : 0;
  const perHalf = n / 2;
  const minSlot = 3 * DEG;
  const minBridge = 3 * DEG;
  let betaAdj = beta;
  let slotAngle = 0;
  let bridgeAngle = 0;
  if (n === 2) {
    betaAdj = 0;
    slotAngle = Math.max(minSlot, Math.PI - alpha);
    bridgeAngle = 0;
  } else {
    const betaMax = (Math.PI - alpha - n * minBridge) / (n + 1);
    if (betaMax < 0) {
      betaAdj = 0;
      bridgeAngle = Math.max(0, (Math.PI - alpha - n * minSlot) / n);
      slotAngle = Math.max(1e-3, (Math.PI - alpha - n * bridgeAngle) / n);
      notes.push(
        'The requested separation angle α leaves too little room for bridges; overlap β was clamped to 0.0°.',
      );
    } else {
      betaAdj = clamp(beta, 0, betaMax);
      if (beta > betaMax + 1e-9) {
        notes.push(
          'The requested overlap angle leaves too little bridge width. Reduce α or β; β was clamped ' +
            `to ${(betaAdj / DEG).toFixed(1)}° so circumferential bridges remain open.`,
        );
      }
      slotAngle = (Math.PI - alpha + (n - 1) * betaAdj) / n;
      bridgeAngle = slotAngle - 2 * betaAdj;
      if (slotAngle < minSlot) {
        slotAngle = Math.max(1e-3, (Math.PI - alpha) / n);
        bridgeAngle = slotAngle;
        betaAdj = 0;
        notes.push('The requested separation angle α leaves too little slot width; overlap β was clamped to 0.0°.');
      }
    }
  }

  const rowShift = slotAngle - betaAdj;
  const slotStep = slotAngle + bridgeAngle;
  // A riffle of 0° is a valid un-riffled, planar-preferred pattern, so only a
  // missing/non-numeric value falls back to the default.
  const riffle = (Number.isFinite(tr.riffleDeg) ? tr.riffleDeg : 68.75) * DEG;
  for (let s = 0; s < segments; s++) {
    const base = s * riffle + (tube === 'inner' ? Math.PI / 2 : 0);
    for (let l = 0; l < levels; l++) {
      const zc = leadIn + s * period + l * pitch + k / 2;
      const z0 = zc - k / 2;
      const z1 = Math.min(T, zc + k / 2);
      if (z1 - z0 < 1e-6) continue;
      for (let half = 0; half < 2; half++) {
        if (n === 2) {
          cuts.push({
            angleCenter: norm2pi(base + half * Math.PI + Math.PI / 2),
            angleSpan: slotAngle,
            z0,
            z1,
          });
        } else {
          const oddOff = l % 2 === 1 ? rowShift : 0;
          const start0 = base + half * Math.PI + alpha / 2 + oddOff;
          for (let i = 0; i < perHalf; i++) {
            const start = start0 + i * slotStep;
            cuts.push({
              angleCenter: norm2pi(start + slotAngle / 2),
              angleSpan: slotAngle,
              z0,
              z1,
            });
          }
        }
      }
    }
  }

  const postArc = ((R + a) / 2) * alpha;
  const bridgeArc = perHalf > 1 ? ((R + a) / 2) * Math.max(0, bridgeAngle) : Infinity;
  const minFeature = Math.min(k, axialRib, postArc, bridgeArc);
  if (minFeature < 0.35) {
    notes.push(
      `Smallest solid feature is ${minFeature.toFixed(2)} mm (kerf ${k.toFixed(2)}, rib ${axialRib.toFixed(2)}, posts ` +
        `${postArc.toFixed(2)}${perHalf > 1 ? `, bridges ${bridgeArc.toFixed(2)}` : ''}). FDM printers need ≈0.4 mm; ` +
        'increase the kerf or use a coarser pattern for printed transmissions.',
    );
  }
  const od = 2 * R;
  if (gap > 0 && gap < 0.15 * od - 1e-6) {
    notes.push(
      `Solid inter-segment gap (${gap.toFixed(2)} mm) is below 15% of tube OD (${(0.15 * od).toFixed(2)} mm); ` +
        'solid rings may warp under axial push-pull loads and reduce axial stiffness.',
    );
  }
  if (achievable < tr.maxCurvature - 1e-9) {
    notes.push(
      tr.gap > 0
        ? `Bending segment length Lb (${Lb.toFixed(2)} mm) plus the ${gap.toFixed(2)} mm solid gap limits achievable curvature to ` +
            `${(achievable * 1000).toFixed(1)} 1/m, below the requested ${(tr.maxCurvature * 1000).toFixed(1)} 1/m. ` +
            'Shorten the gap (or set it to 0 for auto), reduce pitch or rows/segment, or reduce the curvature requirement.'
        : `Bending segment length Lb (${Lb.toFixed(2)} mm) limits achievable curvature to ${(achievable * 1000).toFixed(1)} 1/m, ` +
            `below the requested ${(tr.maxCurvature * 1000).toFixed(1)} 1/m. Reduce pitch or rows/segment, or reduce the curvature requirement.`,
    );
  }

  return {
    cuts,
    meta: {
      pattern, segments, levels, slotsPerRev: n,
      slotAngleDeg: slotAngle / DEG, postDeg: alpha / DEG, bridgeDeg: Math.max(0, bridgeAngle) / DEG,
      gap, segmentLength: Lb, kerf: k, pitch, minFeature,
      achievableCurvature: achievable, requiredCurvature: tr.maxCurvature,
      slotCount: cuts.length, leadIn,
    },
    notes,
  };
}

/**
 * Planar notch transmission: at each station a pair of opposing windows centred on the
 * bending plane θ and θ + 180°, leaving two axial posts of width w on the neutral axis.
 * Stations are spaced by the pitch p and centred in the transmission length; with
 * several planes, successive stations cycle through them.
 */
function planarDesign(
  cfg: SegmentConfig,
  R: number,
  a: number,
  clearance: number,
  T: number,
  emptyMeta: TransmissionMeta,
): TransmissionDesign {
  const tr = cfg.transmission;
  const pl = tr.planar;
  const notes: string[] = [];
  const Ln = clamp(pl.windowLength, 0.05, Math.max(0.05, T));
  const pitch = Math.max(Ln + 0.05, pl.pitch);
  if (pl.pitch < Ln + 0.05) {
    notes.push('Planar notch pitch is no longer than the window; the windows would merge. Increase the pitch.');
  }
  const ring = pitch - Ln;
  const postAngle = clamp(pl.postWidth / Math.max(R, 1e-6), 1 * DEG, Math.PI - 2 * DEG);
  const span = Math.PI - postAngle;
  const planes = (pl.planesDeg?.length ? pl.planesDeg : [0]).map((d) => d * DEG);
  const nPlanes = planes.length;

  // End margins: at least half a ring and 0.5 mm of solid tube at each end.
  const margin = Math.max(0.5, ring / 2);
  const usable = T - 2 * margin;
  const stations = usable + 1e-9 >= Ln ? Math.floor((usable - Ln + 1e-9) / pitch) + 1 : 0;
  const patternLen = stations > 0 ? (stations - 1) * pitch + Ln : 0;
  const start = (T - patternLen) / 2;
  const cuts: TransmissionCut[] = [];
  for (let i = 0; i < stations; i++) {
    const z0 = start + i * pitch;
    const z1 = z0 + Ln;
    const theta = planes[i % nPlanes];
    for (let side = 0; side < 2; side++) {
      cuts.push({ angleCenter: norm2pi(theta + side * Math.PI), angleSpan: span, z0, z1 });
    }
  }

  const postOuter = pl.postWidth;
  const postInner = a * postAngle;
  const minFeature = stations > 0 ? Math.min(postOuter, postInner, ring) : 0;
  // Capacity: the compression-side window edge at radius R closes when the bend angle
  // over one plane cycle (nPlanes · pitch) reaches Ln / R; the longest stretch that does
  // not bend in a given plane must also fit the radial clearance (Dang et al., Eq. 1).
  const closure = Ln / (R * nPlanes * pitch);
  const rigid = nPlanes * pitch - Ln;
  const clearanceLimit = rigid > 1e-9 ? (8 * clearance) / (rigid * rigid) : Infinity;
  const achievable = stations > 0 ? Math.min(closure, clearanceLimit) : 0;

  if (stations === 0 && T > 0) {
    notes.push('The transmission is shorter than one planar notch; no windows were placed.');
  }
  if (postOuter < 0.3) {
    notes.push(
      `Planar notch posts are ${postOuter.toFixed(2)} mm wide. Posts under ≈0.3 mm can overheat and burn when laser cut; widen them.`,
    );
  }
  if (stations > 0 && achievable < tr.maxCurvature - 1e-9) {
    notes.push(
      closure <= clearanceLimit
        ? `The windows close at ${(closure * 1000).toFixed(1)} 1/m, below the required ${(tr.maxCurvature * 1000).toFixed(1)} 1/m. Lengthen the windows or shorten the pitch.`
        : `The ${rigid.toFixed(1)} mm solid stretch between same-plane notches limits the bend to ${(clearanceLimit * 1000).toFixed(1)} 1/m in the ${clearance.toFixed(2)} mm clearance. Shorten the pitch.`,
    );
  }
  if (stations > 0) {
    notes.push(
      `Planar notches bend only in the plane at ${planes.map((t) => `${planeMod180(t / DEG).toFixed(1)}°`).join(' / ')} ` +
        '(tube frame). Align it with the bending plane of the upstream section the transmission runs through.',
    );
  }

  return {
    cuts,
    meta: {
      ...emptyMeta,
      pattern: 'planar',
      segments: stations,
      levels: 1,
      slotsPerRev: 2,
      slotAngleDeg: span / DEG,
      postDeg: postAngle / DEG,
      bridgeDeg: 0,
      gap: ring,
      segmentLength: Ln,
      kerf: tr.kerf,
      pitch,
      minFeature,
      achievableCurvature: achievable,
      requiredCurvature: tr.maxCurvature,
      slotCount: cuts.length,
      leadIn: start,
    },
    notes,
  };
}

/**
 * Orthogonal oval (monolithic Cardan / universal-joint) transmission. Ring i is centred at
 * z_i = z_start + i·pitch and holds two opposing rounded cutouts centred on θ_i = i·riffle
 * and θ_i + 180°. Each cutout spans 180° − separation around the tube and `kerf` axially,
 * leaving two flexure hinges of angular width `separation` 180° apart. The corners are
 * filleted (a full stadium by default) so the hinge roots are smooth arcs, not sharp corners.
 */
function cardanOvalDesign(
  cfg: SegmentConfig,
  R: number,
  a: number,
  clearance: number,
  T: number,
  emptyMeta: TransmissionMeta,
): TransmissionDesign {
  const tr = cfg.transmission;
  const notes: string[] = [];
  const k = clamp(tr.kerf, 0.05, 10);
  const pitch = Math.max(k + 0.05, tr.pitch);
  if (tr.pitch < k + 0.05) {
    notes.push('Axial pitch is no longer than the cutout height (kerf); the rings would merge. Increase the pitch.');
  }
  const ring = pitch - k;
  const sep = clamp(tr.separationDeg, 1, 170) * DEG;
  const span = Math.PI - sep;
  const riffleDeg = Number.isFinite(tr.riffleDeg) ? tr.riffleDeg : 90;
  const riffle = riffleDeg * DEG;
  const slotArc = R * span;
  const rc = resolveCornerRadius(tr.cornerRadius, k, slotArc);

  const margin = Math.max(0.5, ring / 2);
  const usable = T - 2 * margin;
  const rings = usable + 1e-9 >= k ? Math.floor((usable - k + 1e-9) / pitch) + 1 : 0;
  const patternLen = rings > 0 ? (rings - 1) * pitch + k : 0;
  const start = (T - patternLen) / 2;
  const cuts: TransmissionCut[] = [];
  for (let i = 0; i < rings; i++) {
    const z0 = start + i * pitch;
    const theta = i * riffle;
    for (let side = 0; side < 2; side++) {
      cuts.push({ angleCenter: norm2pi(theta + side * Math.PI), angleSpan: span, z0, z1: z0 + k, cornerRadius: rc });
    }
  }

  const rm = (R + a) / 2;
  const hingeInner = a * sep;
  const minFeature = rings > 0 ? Math.min(hingeInner, ring) : 0;
  // Capacity: a cutout closes at its centre on the outer surface when the bend angle carried
  // by the rings in one plane cycle reaches kerf / R; the solid stretch between same-plane
  // rings must also fit the radial clearance (Dang et al., Eq. 1).
  const m = cardanPlaneRecurrence(riffleDeg);
  const closure = k / (R * m * pitch);
  const rigid = m * pitch - k;
  const clearanceLimit = rigid > 1e-9 ? (8 * clearance) / (rigid * rigid) : Infinity;
  const achievable = rings > 0 ? Math.min(closure, clearanceLimit) : 0;

  if (rings === 0 && T > 0) {
    notes.push('The transmission is shorter than one oval ring; no cutouts were placed.');
  }
  if (rings > 0 && rm * sep < 0.3) {
    notes.push(
      `Flexure hinges are ${(rm * sep).toFixed(2)} mm wide at mid-wall. Hinges under ≈0.3 mm can overheat and burn when laser cut; increase the separation angle.`,
    );
  }
  if (rings > 0 && achievable < tr.maxCurvature - 1e-9) {
    notes.push(
      closure <= clearanceLimit
        ? `The oval cutouts close at ${(closure * 1000).toFixed(1)} 1/m, below the required ${(tr.maxCurvature * 1000).toFixed(1)} 1/m. Increase the kerf or shorten the pitch.`
        : `The ${rigid.toFixed(1)} mm solid stretch between same-plane rings limits the bend to ${(clearanceLimit * 1000).toFixed(1)} 1/m in the ${clearance.toFixed(2)} mm clearance. Shorten the pitch.`,
    );
  }

  return {
    cuts,
    meta: {
      ...emptyMeta,
      pattern: 'cardan_oval',
      segments: rings,
      levels: 1,
      slotsPerRev: 2,
      slotAngleDeg: span / DEG,
      postDeg: sep / DEG,
      bridgeDeg: 0,
      gap: ring,
      segmentLength: k,
      kerf: k,
      pitch,
      minFeature,
      achievableCurvature: achievable,
      requiredCurvature: tr.maxCurvature,
      slotCount: cuts.length,
      leadIn: start,
    },
    notes,
  };
}
