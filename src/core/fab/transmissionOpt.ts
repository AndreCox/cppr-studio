import type {
  Material,
  SegmentConfig,
  TransmissionConfig,
  TransmissionPattern,
  TubeSpec,
} from '../types';
import { findMaterial } from '../materials';
import {
  cardanPlaneRecurrence,
  effectiveTransmissionPattern,
  planeMod180,
  resolveCornerRadius,
} from './transmission';

const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const GOLDEN_RIFFLE_DEG = 68.75;
/** Colonoscope bending stiffness (N·mm²) from Dang et al., ISMR 2024, Sec. II-G. */
const COLONOSCOPE_EI = 26100;
const LASER_TARGET_EI = 0.04 * COLONOSCOPE_EI; // 1044 N·mm²

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const roundTo = (v: number, decimals: number) => {
  const f = Math.pow(10, decimals);
  return Math.round(v * f) / f;
};

export type TransmissionProcess = 'auto' | 'laser' | 'fdm' | 'sls';
export type ResolvedProcess = 'laser' | 'fdm' | 'sls';

export interface TransmissionStiffness {
  pattern: TransmissionPattern;
  eiStar: number;
  aeStar: number;
  gjStar: number;
  /** Effective bending stiffness, N·mm² */
  EI: number;
  /** Effective axial stiffness, N */
  AE: number;
  /** Effective torsional stiffness, N·mm² */
  GJ: number;
  /** Unmodified solid-tube bending stiffness, N·mm² */
  EI0: number;
  /** Unmodified solid-tube axial stiffness, N */
  AE0: number;
  /** Unmodified solid-tube torsional stiffness, N·mm² */
  GJ0: number;
  /** Ratio AE* / EI* (>1 means axial stiffness is decoupled above bending stiffness). */
  decouplingRatio: number;
  /** Estimated slot-closure curvature limit, 1/mm */
  slotClosureCurvature: number;
  /** Estimated axial post strain at required maxCurvature */
  postStrain: number;
  /** Estimated bending rib strain at required maxCurvature */
  ribStrain: number;
  /** Peak estimated strain at required maxCurvature */
  peakStrain: number;
  /** Allowable linear material strain (strainLimit / safetyFactor) */
  strainAllowable: number;
  /** Material-aware local rib bending strain limit (e.g. superelastic plateau for Nitinol). */
  ribStrainLimit: number;
  /** Status classification for UI readout based on material limits. */
  strainStatus: 'ok' | 'warn' | 'error';
  /**
   * True when the pattern parameters cannot produce a valid geometry (e.g. the
   * posts leave no room for bridges). Stiffness and strain values are then
   * meaningless and must not be shown as a result.
   */
  invalid: boolean;
  /** Smallest solid feature, mm */
  minFeature: number;
  /** Solid inter-segment gap, mm */
  gap: number;
  /** Eq. (1) concentric-tube achievable curvature limit, 1/mm */
  achievableCurvature: number;
  /** Planar notches only: out-of-plane bending stiffness ratio (EI* is the in-plane value). */
  eiStiffStar?: number;
  /** Planar notches only: Euler buckling load of the two posts (fixed-fixed), N. */
  postBucklingLoad?: number;
  /** Orthogonal oval only: bending stiffness ratio range over bending directions [min, max]. */
  eiRangeStar?: [number, number];
  /**
   * Orthogonal oval only: length of a uniform narrowest-section hinge with the same bending
   * compliance as the rounded hinge, mm (shorter than the kerf because of the fillets).
   */
  hingeEffectiveLength?: number;
}

export interface TransmissionOptOptions {
  process?: TransmissionProcess;
  pattern?: 'discrete' | 'brickwork' | 'planar';
  /** Explicit max EI* target as a fraction (0..1, e.g. 0.02 = 2%). null/0 = auto. */
  targetEiStar?: number | null;
  /** Optional proximal segment bending stiffness (N·mm²) for multi-segment distal pairs. */
  hostEI?: number | null;
  /** Planar notches: bending plane(s) of the upstream section(s) in this tube's frame, deg. */
  planesDeg?: number[] | null;
  /** Planar notches: smallest post width / ring the process should cut, mm (default by process). */
  minFeature?: number | null;
  /** Planar notches: minimum torsional stiffness ratio GJ* per tube (default 1 %). */
  minGjStar?: number | null;
  /** Planar notches: axial push-pull force on the transmission, N (post buckling check). */
  axialLoad?: number | null;
}

export interface TransmissionOptResult {
  patch: Partial<TransmissionConfig>;
  process: ResolvedProcess;
  pattern: 'discrete' | 'brickwork' | 'planar';
  targetEiStar: number;
  relaxedTarget: boolean;
  outer: TransmissionStiffness;
  inner: TransmissionStiffness;
  brickworkBaseline?: TransmissionStiffness;
  summary: string;
  notes: string[];
}

interface RawGeom {
  od: number;
  id: number;
  wall: number;
  Ro: number;
  Rm: number;
  E: number;
  nu: number;
  G: number;
  AE0: number;
  EI0: number;
  GJ0: number;
  strainAllowable: number;
  isNitinol: boolean;
}

function makeRawGeom(spec: TubeSpec, material: Material, safetyFactor: number): RawGeom {
  const od = Math.max(0.1, spec.od);
  const wall = clamp(spec.wall, 0.01, od * 0.49);
  const id = Math.max(0.05, od - 2 * wall);
  const Ro = od / 2;
  const Rm = (od + id) / 4;
  const E = Math.max(1e-3, material.E);
  const nu = clamp(material.nu, 0, 0.499);
  const G = E / (2 * (1 + nu));
  const A0 = (Math.PI / 4) * (od * od - id * id);
  const I0 = (Math.PI / 64) * (Math.pow(od, 4) - Math.pow(id, 4));
  const J0 = 2 * I0;
  const strainLimit = Math.max(1e-5, material.strainLimit);
  return {
    od,
    id,
    wall,
    Ro,
    Rm,
    E,
    nu,
    G,
    AE0: E * A0,
    EI0: E * I0,
    GJ0: G * J0,
    strainAllowable: strainLimit / Math.max(safetyFactor, 0.1),
    isNitinol: material.id === 'nitinol',
  };
}

interface CandidateEval {
  eiStar: number;
  aeStar: number;
  gjStar: number;
  slotClosureCurvature: number;
  postStrain: number;
  ribStrain: number;
  minFeature: number;
  gap: number;
  achievableCurvature: number;
  archSlenderness: number;
}

const C_RIB = 2.0;
const C_TOR_RIB = 2.0;
const C_TOR_SH = 1.0;

/**
 * Fast, allocation-free analytical stiffness evaluator for a single tube.
 * Matches the mechanics and calibration of Dang et al., ISMR 2024:
 *   - Brickwork locks EI* = AE*.
 *   - Discrete asymmetric staggered segments decouple AE* > EI* via two solid
 *     posts separated by α and riffled by the golden angle across solid gaps g.
 */
function evaluateCandidateStiffness(
  g: RawGeom,
  pattern: TransmissionPattern,
  nRaw: number,
  levelsRaw: number,
  kRaw: number,
  hRaw: number,
  alphaDeg: number,
  betaDeg: number,
  gapRaw: number,
  clearance: number,
  umax: number,
): CandidateEval | null {
  if (pattern === 'solid') {
    return {
      eiStar: 1,
      aeStar: 1,
      gjStar: 1,
      slotClosureCurvature: Infinity,
      postStrain: umax * g.Ro,
      ribStrain: 0,
      minFeature: g.wall,
      gap: 0,
      achievableCurvature: Infinity,
      archSlenderness: 0,
    };
  }

  const k = clamp(kRaw, 0.01, 10);
  const h = Math.max(k * 1.02, hRaw);
  const wz = h - k;
  if (wz <= 1e-6) return null;

  const { od, wall: t, Ro, Rm, nu } = g;

  if (pattern === 'brickwork') {
    const n = Math.max(2, Math.round(nRaw));
    const overlapRad = clamp(betaDeg, -30, 120) * DEG;
    const minBridge = 3 * DEG;
    const slotSpan = clamp(Math.PI / n + overlapRad, 3 * DEG, Math.max(3 * DEG, TAU / n - minBridge));
    const beta = slotSpan - Math.PI / n;
    const W = TAU / n - slotSpan;
    if (W <= 1e-4) return null;
    const bW = Rm * W;
    const Lc2c = (Rm * Math.PI) / n;
    const dSol = h / (2 * Lc2c);

    let ae: number;
    let dTorRib: number;
    if (beta > 0) {
      const Le = Rm * beta + 0.5 * wz;
      const dRib = 0.5 * (Math.pow(Le / wz, 3) + 2.4 * (1 + nu) * (Le / wz));
      const dBr = k / bW;
      const dRot = 0.75 * ((Le * Le * k) / Math.pow(bW, 3));
      const denom = C_RIB * (dRib + dRot) + dBr;
      ae = clamp(dSol / Math.max(denom, 1e-9), 1e-6, 1);
      dTorRib = Math.pow(h / Lc2c, 2) * (C_TOR_RIB * (dRib + dRot) + dBr) / (2 * (1 + nu));
    } else {
      const colFrac = clamp(-beta / (Math.PI / n), 0, 1);
      ae = clamp(colFrac + (1 - colFrac) * (wz / h) * 0.5, 1e-6, 1);
      dTorRib = 0;
    }
    const ei = ae;
    const dTorSh = C_TOR_SH * ((1.2 * k) / bW + Math.pow(k, 3) / (2 * (1 + nu) * Math.pow(bW, 3))) + wz / (2 * Lc2c);
    const gj = clamp(dSol / Math.max(dTorRib + dTorSh, 1e-9), 1e-6, 1);

    const slotClosureCurvature = k / Math.max(Ro * h, 1e-9);
    const dz = umax * Ro * h;
    const LeS = Rm * Math.max(beta, 0.02) + 0.5 * wz;
    const ribStrain = (3 * wz * dz) / Math.max(LeS * LeS, 1e-9);
    const minFeature = Math.min(k, wz, bW);
    return {
      eiStar: ei,
      aeStar: ae,
      gjStar: gj,
      slotClosureCurvature,
      postStrain: 0,
      ribStrain,
      minFeature,
      gap: 0,
      achievableCurvature: slotClosureCurvature,
      archSlenderness: (Rm * slotSpan) / t,
    };
  }

  // Discrete asymmetric staggered design (Dang et al., ISMR 2024, Fig. 4)
  const nEvenRaw = Math.max(2, Math.round(nRaw));
  const n = nEvenRaw % 2 === 0 ? nEvenRaw : nEvenRaw + 1;
  const levels = Math.max(2, Math.round(levelsRaw));
  const Lb = (levels - 1) * h + k;

  let gap = Math.max(0, gapRaw);
  if (gap <= 0) {
    // Dang et al., ISMR 2024, Eq. (1): u_max ≈ 8c / L², L = 2·Lb + g
    const L = umax > 1e-9 ? Math.sqrt((8 * clearance) / umax) : Infinity;
    gap = Math.max(0, Number.isFinite(L) ? L - 2 * Lb : 0);
  }
  const Lp = Lb + gap;
  const Lfull = 2 * Lb + gap;
  const achievableCurvature = Lfull > 1e-9 ? (8 * clearance) / (Lfull * Lfull) : 0;

  const alpha = clamp(alphaDeg, 1, 120) * DEG;
  const minBridge = 3 * DEG;
  let beta = 0;
  let S = 0;
  let W = 0;
  let bW = Infinity;
  let kStag = 0;
  let gjStag = 0;
  let LeS = Rm * Math.PI;

  if (n === 2) {
    S = Math.max(3 * DEG, Math.PI - alpha);
    LeS = Rm * S;
  } else {
    const betaMax = (Math.PI - alpha - n * minBridge) / (n + 1);
    if (betaMax < 0) return null;
    beta = clamp(betaDeg, 0, 120) * DEG;
    if (beta > betaMax) beta = betaMax;
    S = (Math.PI - alpha + (n - 1) * beta) / n;
    W = S - 2 * beta;
    if (W <= 0.02 || S <= 3 * DEG) return null;
    bW = Rm * W;
    const Lc2c = Rm * (S - beta);
    const Le = Rm * Math.max(0, beta) + 0.5 * wz;
    LeS = Le;
    const dSol = h / (2 * Lc2c);
    let dTorRib = 0;
    if (beta > 0) {
      const dRib = 0.5 * (Math.pow(Le / wz, 3) + 2.4 * (1 + nu) * (Le / wz));
      const dBr = k / bW;
      const dRot = 0.75 * ((Le * Le * k) / Math.pow(bW, 3));
      const denom = C_RIB * (dRib + dRot) + dBr;
      kStag = dSol / Math.max(denom, 1e-9);
      dTorRib = Math.pow(h / Lc2c, 2) * (C_TOR_RIB * (dRib + dRot) + dBr) / (2 * (1 + nu));
    } else {
      const colFrac = clamp(-beta / Math.max(S - beta, 1e-9), 0, 1);
      kStag = Math.min(1, colFrac + (1 - colFrac) * (wz / h) * 0.5);
    }
    const dTorSh = C_TOR_SH * ((1.2 * k) / bW + Math.pow(k, 3) / (2 * (1 + nu) * Math.pow(bW, 3))) + wz / (2 * Lc2c);
    gjStag = dSol / Math.max(dTorRib + dTorSh, 1e-9);
  }

  // Axial stiffness with shell-warping & post-entry spreading across solid gap g
  const fPa = alpha / Math.PI;
  const aeSeg = fPa + (1 - fPa) * kStag;
  const fPostLoad = fPa / Math.max(aeSeg, 1e-9);
  const cSol = Lp / (TAU * Rm);
  const cSeg = (Lb / (TAU * Rm)) / Math.max(aeSeg, 1e-9);
  const cGap = gap / (TAU * Rm);
  const gEff = Math.max(gap, 0.05 * od);
  const Lring = Math.max(0.1 * Rm, Rm * (0.78 - 0.5 * alpha));
  const thin = Math.sqrt(Rm / t) / Math.sqrt(12);
  const cRing = 0.25 * (thin * Math.pow(Lring / gEff, 3) + 1.2 * (1 + nu) * (Lring / gEff) * (0.5 + 0.5 * thin));
  const cSpread = (0.5 * Math.log(Math.PI / Math.max(alpha, 0.03))) / Math.PI;
  const cWarp = fPostLoad * fPostLoad * (2.6 * cRing + 4.8 * cSpread);
  const aeStar = clamp(cSol / Math.max(cSeg + cGap + cWarp, 1e-9), 1e-6, 1);

  // Bending stiffness: soft plane (posts on neutral axis) + stiff plane (includes post warping)
  const fPs = (alpha - Math.sin(alpha)) / Math.PI;
  const fPt = (alpha + Math.sin(alpha)) / Math.PI;
  const eiSoftSeg = fPs + (1 - fPs) * kStag;
  const eiStiffSeg = fPt + (1 - fPt) * kStag;
  const eiSoft = 1 / ((Lb / Lp) / Math.max(eiSoftSeg, 1e-9) + gap / Lp);
  const eiStiff = 1 / ((Lb / Lp) / Math.max(eiStiffSeg, 1e-9) + gap / Lp + 0.5 * (cWarp / Math.max(cSol, 1e-9)));
  const eiStar = clamp((2 * eiSoft * eiStiff) / Math.max(eiSoft + eiStiff, 1e-9), 1e-6, 1);

  // Torsional stiffness
  const bp = Rm * alpha;
  const kPostsTor =
    (2 / (Math.pow(Lb, 3) / (2 * (1 + nu) * Math.pow(bp, 3)) + (1.2 * Lb) / Math.max(bp, 1e-9))) /
    ((TAU * Rm) / Math.max(Lb, 1e-9));
  const gjSeg = kPostsTor + (1 - fPa) * gjStag;
  const gjStar = clamp(1 / ((Lb / Lp) / Math.max(gjSeg, 1e-9) + gap / Lp), 1e-6, 1);

  // Local curvature, slot closure, and strain at umax
  const segCurvRatio = eiStar / Math.max(eiSoftSeg, 1e-9);
  const kappaSeg = segCurvRatio * umax;
  const slotClosureCurvature = (levels * k) / Math.max(Ro * segCurvRatio * Lb, 1e-9);
  const postStrain = kappaSeg * Ro * Math.sin(alpha / 2);
  const dz = kappaSeg * Ro * h;
  const ribStrain = n > 2 ? (3 * wz * dz) / Math.max(LeS * LeS, 1e-9) : 0;
  const minFeature = Math.min(k, wz, bp, bW);

  return {
    eiStar,
    aeStar,
    gjStar,
    slotClosureCurvature,
    postStrain,
    ribStrain,
    minFeature,
    gap,
    achievableCurvature,
    archSlenderness: (Rm * S) / t,
  };
}

interface PlanarEval extends CandidateEval {
  eiStiffStar: number;
  bucklingLoad: number;
}

/**
 * Planar notch pair (two opposing windows leaving two axial posts of outer-surface width w
 * on the neutral axis), window length Ln, station pitch p, stations cycling through
 * nPlanes planes. Rings between windows are solid tube.
 *
 * - In-plane bending: the posts' second moment about the neutral axis, in series with
 *   the rings; out-of-plane notches add their stiff-plane value.
 * - Post strain: moment continuity gives the curvature in an aligned notch,
 *   κ_n = κ · EI_eff / (E · I_n), and the outer post fibre sits at R·sin ψ.
 * - Torsion: each post is a fixed-guided beam loaded circumferentially (bending + shear).
 * - Capacity: the compression-side window edge closes after an angle Ln / R per plane
 *   cycle, and the solid stretch between same-plane notches must fit the clearance (Eq. 1).
 */
function evaluatePlanar(
  g: RawGeom,
  windowLength: number,
  pitchRaw: number,
  postWidth: number,
  planesRad: number[],
  clearance: number,
  umax: number,
): PlanarEval | null {
  const Ln = Math.max(0.05, windowLength);
  const p = Math.max(Ln + 0.05, pitchRaw);
  const ring = p - Ln;
  const Ro = g.Ro;
  const Ri = Math.max(1e-3, Ro - g.wall);
  const psi = clamp(postWidth / (2 * Ro), 0.25 * DEG, 89 * DEG);
  const d4 = Math.pow(Ro, 4) - Math.pow(Ri, 4);
  const d2 = Ro * Ro - Ri * Ri;
  const sc = Math.sin(psi) * Math.cos(psi);
  const In = (d4 / 2) * (psi - sc);
  const Is = (d4 / 2) * (psi + sc);
  const An = 2 * psi * d2;
  const I0 = (Math.PI * d4) / 4;
  const A0 = Math.PI * d2;
  const J0 = 2 * I0;
  if (!(In > 0) || !(An > 0)) return null;
  const planes = planesRad.length ? planesRad : [0];
  const m = planes.length;

  let eiSoftMax = 0;
  let eiSoftMin = Infinity;
  for (const bend of planes) {
    let comp = m * (ring / I0);
    for (const th of planes) {
      const c = Math.cos(th - bend);
      const sn = Math.sin(th - bend);
      comp += Ln / (In * c * c + Is * sn * sn);
    }
    const ei = (g.E * m * p) / comp;
    eiSoftMax = Math.max(eiSoftMax, ei);
    eiSoftMin = Math.min(eiSoftMin, ei);
  }
  const eiStiff = (g.E * p) / (Ln / Is + ring / I0);
  const ae = (g.E * p) / (Ln / An + ring / A0);
  const b = g.Rm * 2 * psi;
  const t = g.wall;
  const Ic = (t * b * b * b) / 12;
  const kPost = 1 / (Math.pow(Ln, 3) / (12 * g.E * Ic) + Ln / ((5 / 6) * g.G * t * b));
  const kNotch = 2 * kPost * g.Rm * g.Rm;
  const gj = p / (1 / kNotch + ring / (g.G * J0));

  const kappaNotch = (umax * eiSoftMax) / (g.E * In);
  const postStrain = kappaNotch * Ro * Math.sin(psi);
  const closure = Ln / (Ro * m * p);
  const rigid = m * p - Ln;
  const clearanceLimit = rigid > 1e-9 ? (8 * clearance) / (rigid * rigid) : Infinity;
  const Imin = Math.min((b * t * t * t) / 12, Ic);
  const bucklingLoad = (2 * 4 * Math.PI * Math.PI * g.E * Imin) / (Ln * Ln);

  return {
    eiStar: clamp(eiSoftMax / g.EI0, 1e-7, 1),
    aeStar: clamp(ae / g.AE0, 1e-7, 1),
    gjStar: clamp(gj / g.GJ0, 1e-7, 1),
    slotClosureCurvature: closure,
    postStrain,
    ribStrain: 0,
    minFeature: Math.min(postWidth, (postWidth * Ri) / Ro, ring),
    gap: ring,
    achievableCurvature: Math.min(closure, clearanceLimit),
    archSlenderness: 0,
    eiStiffStar: clamp(eiStiff / g.EI0, 1e-7, 1),
    bucklingLoad,
  };
}

interface CardanEval extends CandidateEval {
  eiMinStar: number;
  eiMaxStar: number;
  bucklingLoad: number;
  effectiveLength: number;
}

/**
 * Orthogonal oval (monolithic Cardan) rings: two opposing rounded cutouts of axial height
 * `kerf` leave two flexure hinges of angular width `separation` 180° apart; ring i is
 * rotated by i·riffle. Solid rings of length pitch − kerf sit between cutouts.
 *
 * - Hinge section at height s: two annular sectors of half-angle ψ(s) = ψ0 + δ(s)/R, where
 *   δ(s) is the fillet's intrusion on the outer surface (zero for a square slot), so the
 *   rounded roots widen the hinge and shorten its effective compliant length.
 * - Compliances are integrated over the cutout height: Cn = ∫ ds/I_soft, Cs = ∫ ds/I_stiff,
 *   Ca = ∫ ds/A. A ring bent at angle φ to its soft plane contributes cos²φ·Cn + sin²φ·Cs.
 * - EI(δ) over one riffle cycle of m rings: E·m·p / (Σ ring compliances + m·(p − k)/I0),
 *   averaged over bending directions δ for the reported (near-isotropic) EI*.
 * - Strain: uniform moment M = κ·EI(δ); hinge fibre stress from both moment components at
 *   the narrowest section, maximised over fibres, rings and directions.
 * - Torsion: each hinge is a fixed-guided beam (variable width) loaded circumferentially.
 * - Closure: a cutout closes at its centre when its soft-axis rotation times R reaches kerf.
 */
function evaluateCardanOval(
  g: RawGeom,
  kerfRaw: number,
  pitchRaw: number,
  separationDeg: number,
  riffleDeg: number,
  cornerRadius: number,
  clearance: number,
  umax: number,
): CardanEval | null {
  const k = clamp(kerfRaw, 0.05, 10);
  const p = Math.max(k + 0.05, pitchRaw);
  const ring = p - k;
  const Ro = g.Ro;
  const Ri = Math.max(1e-3, Ro - g.wall);
  const psi0 = clamp(separationDeg, 1, 170) * DEG * 0.5;
  const rc = resolveCornerRadius(cornerRadius, k, Ro * (Math.PI - 2 * psi0));
  const d4 = Math.pow(Ro, 4) - Math.pow(Ri, 4);
  const d2 = Ro * Ro - Ri * Ri;
  const I0 = (Math.PI * d4) / 4;
  const A0 = Math.PI * d2;
  const J0 = 2 * I0;
  const t = g.wall;
  const secIn = (psi: number) => (d4 / 2) * (psi - Math.sin(psi) * Math.cos(psi));
  const secIs = (psi: number) => (d4 / 2) * (psi + Math.sin(psi) * Math.cos(psi));
  const psiAt = (s: number) => {
    const d = Math.min(s, k - s);
    const delta = rc > 1e-9 && d < rc ? rc - Math.sqrt(Math.max(0, rc * rc - (rc - d) * (rc - d))) : 0;
    return Math.min(Math.PI / 2, psi0 + delta / Ro);
  };
  const N = 96;
  const ds = k / N;
  let Cn = 0;
  let Cs = 0;
  let Ca = 0;
  let Cmin = 0;
  let tBend = 0;
  let tShear = 0;
  const bAt = (psi: number) => g.Rm * 2 * psi;
  const IminAt = (psi: number) => {
    const b = bAt(psi);
    return Math.min((b * t * t * t) / 12, (t * b * b * b) / 12);
  };
  for (let i = 0; i < N; i++) {
    const s = (i + 0.5) * ds;
    const psi = psiAt(s);
    const b = bAt(psi);
    Cn += ds / secIn(psi);
    Cs += ds / secIs(psi);
    Ca += ds / (2 * psi * d2);
    Cmin += ds / IminAt(psi);
    tBend += ((s - k / 2) * (s - k / 2) * ds) / (g.E * ((t * b * b * b) / 12));
    tShear += ds / ((5 / 6) * g.G * t * b);
  }
  const In0 = secIn(psi0);
  const Is0 = secIs(psi0);
  if (!(In0 > 0) || !(Cn > 0)) return null;

  // One riffle cycle: rings until the plane repeats (2 for 90°), else a 12-ring sample.
  const rif = Number.isFinite(riffleDeg) ? riffleDeg : 90;
  let m = 12;
  for (let j = 1; j <= 12; j++) {
    const dd = planeMod180(j * rif);
    if (Math.min(dd, 180 - dd) < 0.5) {
      m = j;
      break;
    }
  }
  const planes = Array.from({ length: m }, (_, i) => i * rif * DEG);

  let eiSum = 0;
  let eiMin = Infinity;
  let eiMax = 0;
  let strain = 0;
  let closure = Infinity;
  const nDir = 36;
  const betaSteps = 12;
  for (let q = 0; q < nDir; q++) {
    const dir = (q / nDir) * Math.PI;
    let comp = m * (ring / I0);
    for (const th of planes) {
      const c = Math.cos(th - dir);
      comp += c * c * Cn + (1 - c * c) * Cs;
    }
    const ei = (g.E * m * p) / comp;
    eiSum += ei;
    eiMin = Math.min(eiMin, ei);
    eiMax = Math.max(eiMax, ei);
    const M = umax * ei;
    for (const th of planes) {
      const c = Math.abs(Math.cos(th - dir));
      const sn = Math.abs(Math.sin(th - dir));
      for (let j = 0; j <= betaSteps; j++) {
        const beta = (j / betaSteps) * psi0;
        const e = (M / g.E) * ((c * Ro * Math.sin(beta)) / In0 + (sn * Ro * Math.cos(beta)) / Is0);
        strain = Math.max(strain, e);
      }
      if (c > 1e-6) {
        // soft-axis rotation of this ring = (κ·EI/E)·cosφ·Cn; it closes when that times R = kerf
        closure = Math.min(closure, (k * g.E) / (ei * c * Cn * Ro));
      }
    }
  }
  const eiAvg = eiSum / nDir;
  const ae = (g.E * p) / (Ca + ring / A0);
  const kPost = 1 / (tBend + tShear);
  const kNotch = 2 * kPost * g.Rm * g.Rm;
  const gj = p / (1 / kNotch + ring / (g.G * J0));
  const rec = cardanPlaneRecurrence(rif);
  const rigid = rec * p - k;
  const clearanceLimit = rigid > 1e-9 ? (8 * clearance) / (rigid * rigid) : Infinity;
  const Imin0 = IminAt(psi0);
  const Lbuck = Imin0 * Cmin;
  const bucklingLoad = (2 * 4 * Math.PI * Math.PI * g.E * Imin0) / (Lbuck * Lbuck);

  return {
    eiStar: clamp(eiAvg / g.EI0, 1e-7, 1),
    aeStar: clamp(ae / g.AE0, 1e-7, 1),
    gjStar: clamp(gj / g.GJ0, 1e-7, 1),
    slotClosureCurvature: closure,
    postStrain: strain,
    ribStrain: 0,
    minFeature: Math.min(Ri * 2 * psi0, ring),
    gap: ring,
    achievableCurvature: Math.min(closure, clearanceLimit),
    archSlenderness: 0,
    eiMinStar: clamp(eiMin / g.EI0, 1e-7, 1),
    eiMaxStar: clamp(eiMax / g.EI0, 1e-7, 1),
    bucklingLoad,
    effectiveLength: In0 * Cn,
  };
}

function toPublicStiffness(
  ev: CandidateEval,
  g: RawGeom,
  pattern: TransmissionPattern,
): TransmissionStiffness {
  const peakStrain = Math.max(ev.postStrain, ev.ribStrain);
  const ribStrainLimit = g.isNitinol
    ? Math.min(0.06, g.strainAllowable * 3)
    : g.strainAllowable;
  let strainStatus: 'ok' | 'warn' | 'error' = 'ok';
  if (ev.postStrain > g.strainAllowable || ev.ribStrain > ribStrainLimit) {
    strainStatus = 'error';
  } else if (
    (g.isNitinol && ev.ribStrain > g.strainAllowable) ||
    (!g.isNitinol && peakStrain > 0.85 * g.strainAllowable)
  ) {
    strainStatus = 'warn';
  }
  return {
    pattern,
    eiStar: ev.eiStar,
    aeStar: ev.aeStar,
    gjStar: ev.gjStar,
    EI: ev.eiStar * g.EI0,
    AE: ev.aeStar * g.AE0,
    GJ: ev.gjStar * g.GJ0,
    EI0: g.EI0,
    AE0: g.AE0,
    GJ0: g.GJ0,
    decouplingRatio: ev.aeStar / Math.max(ev.eiStar, 1e-9),
    slotClosureCurvature: ev.slotClosureCurvature,
    postStrain: ev.postStrain,
    ribStrain: ev.ribStrain,
    peakStrain,
    strainAllowable: g.strainAllowable,
    ribStrainLimit,
    strainStatus,
    invalid: false,
    minFeature: ev.minFeature,
    gap: ev.gap,
    achievableCurvature: ev.achievableCurvature,
  };
}

/** Estimate effective bending, axial, and torsional stiffness for one transmission tube. */
export function estimateTransmissionStiffness(
  cfg: SegmentConfig,
  tube: 'outer' | 'inner',
  material: Material,
): TransmissionStiffness {
  const spec = tube === 'outer' ? cfg.outerTube : cfg.innerTube;
  const g = makeRawGeom(spec, material, cfg.safetyFactor);
  const tr = cfg.transmission;
  const pattern = effectiveTransmissionPattern(cfg, tube);
  const clearance = Math.max(0.02, (cfg.outerTube.od - 2 * cfg.outerTube.wall - cfg.innerTube.od) / 2);
  const umax = Math.max(0, tr.maxCurvature);

  if (pattern === 'planar') {
    const pl = tr.planar;
    const pe = evaluatePlanar(
      g,
      pl.windowLength,
      pl.pitch,
      pl.postWidth,
      (pl.planesDeg?.length ? pl.planesDeg : [0]).map((d) => d * DEG),
      clearance,
      umax,
    );
    if (pe) {
      return { ...toPublicStiffness(pe, g, pattern), eiStiffStar: pe.eiStiffStar, postBucklingLoad: pe.bucklingLoad };
    }
  }

  if (pattern === 'cardan_oval') {
    const ce = evaluateCardanOval(
      g,
      tr.kerf,
      tr.pitch,
      tr.separationDeg,
      tr.riffleDeg,
      tr.cornerRadius ?? 0,
      clearance,
      umax,
    );
    if (ce) {
      return {
        ...toPublicStiffness(ce, g, pattern),
        eiRangeStar: [ce.eiMinStar, ce.eiMaxStar],
        postBucklingLoad: ce.bucklingLoad,
        hingeEffectiveLength: ce.effectiveLength,
      };
    }
  }

  const ev = evaluateCandidateStiffness(
    g,
    pattern,
    tr.cutsPerRev,
    tr.levels,
    tr.kerf,
    tr.pitch,
    tr.separationDeg,
    tr.overlapDeg,
    tr.gap,
    clearance,
    umax,
  );
  if (!ev) {
    // Degenerate user geometry (e.g. alpha leaves zero bridge room). Report it as
    // invalid with zero effective stiffness, never as a healthy solid tube.
    const degenerate = toPublicStiffness(
      {
        eiStar: 0,
        aeStar: 0,
        gjStar: 0,
        slotClosureCurvature: 0,
        postStrain: 0,
        ribStrain: 0,
        minFeature: 0,
        gap: Math.max(0, tr.gap),
        achievableCurvature: 0,
        archSlenderness: 0,
      },
      g,
      pattern,
    );
    return { ...degenerate, decouplingRatio: 0, strainStatus: 'error', invalid: true };
  }
  return toPublicStiffness(ev, g, pattern);
}

/** Infer manufacturing process from the flexible tube material(s) and wall thickness. */
export function inferTransmissionProcess(cfg: SegmentConfig, materials: Material[]): ResolvedProcess {
  const outerPat = effectiveTransmissionPattern(cfg, 'outer');
  const innerPat = effectiveTransmissionPattern(cfg, 'inner');
  const useOuter = outerPat !== 'solid' || innerPat === 'solid';
  const useInner = innerPat !== 'solid' || outerPat === 'solid';

  const specs: { spec: TubeSpec; mat: Material }[] = [];
  if (useOuter) specs.push({ spec: cfg.outerTube, mat: findMaterial(materials, cfg.outerTube.materialId) });
  if (useInner) specs.push({ spec: cfg.innerTube, mat: findMaterial(materials, cfg.innerTube.materialId) });

  const maxE = Math.max(...specs.map((s) => s.mat.E));
  const minWall = Math.min(...specs.map((s) => s.spec.wall));
  if (maxE >= 15000 || minWall < 0.45) return 'laser';
  if (specs.some((s) => s.mat.id === 'nylon12') || minWall < 0.7) return 'sls';
  return 'fdm';
}

/** Compute default max EI* target fraction based on material stiffness, tube diameter, and optional host EI. */
export function computeAutoTargetEiStar(
  cfg: SegmentConfig,
  materials: Material[],
  process: ResolvedProcess,
  hostEI?: number | null,
): number {
  const outerPat = effectiveTransmissionPattern(cfg, 'outer');
  const primaryTube: 'outer' | 'inner' = outerPat !== 'solid' ? 'outer' : 'inner';
  const spec = primaryTube === 'outer' ? cfg.outerTube : cfg.innerTube;
  const mat = findMaterial(materials, spec.materialId);
  const g = makeRawGeom(spec, mat, cfg.safetyFactor);

  if (hostEI != null && hostEI > 0) {
    // Each transmission tube adds ≈5 % of the host section's bending stiffness. The floor only
    // stops near-zero targets; a soft host must not be clamped to a stiffer transmission.
    return clamp((0.05 * hostEI) / g.EI0, 2e-4, 0.08);
  }
  if (process === 'laser') {
    return clamp(LASER_TARGET_EI / g.EI0, 0.008, 0.05);
  }
  return mat.E >= 3000 ? 0.03 : 0.05;
}

interface SearchCandidate {
  obj: number;
  maxEiStar: number;
  n: number;
  levels: number;
  k: number;
  h: number;
  alpha: number;
  beta: number;
  gapUsed: number;
  /** Slots per mm of tube: cut time scales with it. */
  slotDensity: number;
}

/**
 * Patterns within this fraction of the best GJ* + 3·AE* score count as equivalent; among
 * them the search keeps the one with the fewest slots per mm (laser time).
 */
const SLOT_SAVING_TOLERANCE = 0.1;

type SearchState = {
  bestFeas: SearchCandidate | null;
  bestRelax: SearchCandidate | null;
  feasible: SearchCandidate[];
};

const newSearchState = (): SearchState => ({ bestFeas: null, bestRelax: null, feasible: [] });

/** Among feasible candidates, keep the sparsest one scoring within tolerance of the best. */
function preferFewerSlots(state: SearchState): void {
  if (!state.feasible.length) return;
  const top = state.feasible.reduce((a, b) => (b.obj > a.obj ? b : a));
  let pick = top;
  for (const c of state.feasible) {
    if (c.obj < (1 - SLOT_SAVING_TOLERANCE) * top.obj) continue;
    if (c.slotDensity < pick.slotDensity - 1e-9 || (Math.abs(c.slotDensity - pick.slotDensity) <= 1e-9 && c.obj > pick.obj)) {
      pick = c;
    }
  }
  state.bestFeas = pick;
}

interface ProcessConfig {
  minFeatureFloor: number;
  kCands: number[];
  nCands: number[];
  levelsCands: number[];
}

function getProcessConfig(process: ResolvedProcess, minOd: number): ProcessConfig {
  if (process === 'laser') {
    const minFeatureFloor = clamp(0.025 * minOd, 0.08, 0.10);
    const kCands = minOd >= 4 ? [0.08, 0.10, 0.12] : [0.06, 0.08, 0.10, 0.12];
    return {
      minFeatureFloor,
      kCands,
      nCands: [4, 6],
      levelsCands: [4, 5, 6, 8, 10],
    };
  }
  if (process === 'sls') {
    return {
      minFeatureFloor: 0.30,
      kCands: [0.30, 0.40, 0.50, 0.65],
      nCands: [2, 4, 6],
      levelsCands: [3, 4, 5, 6],
    };
  }
  return {
    minFeatureFloor: 0.45,
    kCands: [0.45, 0.55, 0.65, 0.80, 1.0],
    nCands: [2, 4, 6],
    levelsCands: [2, 3, 4, 5, 6],
  };
}

function scoreAndTrack(
  cand: Omit<SearchCandidate, 'obj' | 'maxEiStar' | 'gapUsed' | 'slotDensity'>,
  flexGeoms: RawGeom[],
  pattern: 'discrete' | 'brickwork',
  clearance: number,
  umax: number,
  minFeatureFloor: number,
  targetEiStar: number,
  strictStrain: boolean,
  requireGapMin: boolean,
  maxFlexOd: number,
  thinWalled: boolean,
  state: SearchState,
) {
  let sumGj = 0;
  let sumAe = 0;
  let maxEi = 0;
  let maxArch = 0;
  let ribPenalty = 1;
  let gapUsed = 0;

  for (const g of flexGeoms) {
    const ev = evaluateCandidateStiffness(
      g,
      pattern,
      cand.n,
      cand.levels,
      cand.k,
      cand.h,
      cand.alpha,
      cand.beta,
      0, // auto gap from Eq. (1)
      clearance,
      umax,
    );
    if (!ev) return;
    if (ev.minFeature < minFeatureFloor) return;
    if (ev.slotClosureCurvature < umax) return;
    const strainMult = strictStrain ? 1.0 : 1.15;
    if (pattern === 'discrete' && ev.postStrain > g.strainAllowable * strainMult) return;
    if (pattern === 'discrete' && requireGapMin && ev.gap < 0.15 * maxFlexOd - 1e-6) return;

    const ribCap = g.isNitinol
      ? strictStrain
        ? Math.min(0.05, g.strainAllowable * 2.5)
        : Math.min(0.075, g.strainAllowable * 3.75)
      : strictStrain
        ? g.strainAllowable * 1.5
        : g.strainAllowable * 2.5;
    if (ev.ribStrain > ribCap) return;

    if (ev.ribStrain > g.strainAllowable) {
      const excess = (ev.ribStrain - g.strainAllowable) / Math.max(ribCap - g.strainAllowable, 1e-4);
      ribPenalty = Math.min(ribPenalty, clamp(1 - 0.12 * excess, 0.85, 1));
    }
    sumGj += ev.gjStar;
    sumAe += ev.aeStar;
    if (ev.eiStar > maxEi) maxEi = ev.eiStar;
    if (ev.archSlenderness > maxArch) maxArch = ev.archSlenderness;
    gapUsed = ev.gap;
  }

  const count = flexGeoms.length;
  // Dang et al., ISMR 2024, Eq. (3): maximize GJ* + 3·AE*
  let obj = sumGj / count + (3 * sumAe) / count;
  obj *= ribPenalty;
  if (thinWalled && pattern === 'discrete' && maxArch > 10.5) {
    obj *= 0.85;
  }

  const slotDensity =
    pattern === 'brickwork'
      ? cand.n / Math.max(cand.h, 1e-9)
      : (cand.levels * cand.n) / Math.max((cand.levels - 1) * cand.h + cand.k + gapUsed, 1e-9);
  const full: SearchCandidate = { ...cand, obj, maxEiStar: maxEi, gapUsed, slotDensity };

  if (maxEi <= targetEiStar) {
    state.feasible.push(full);
    if (!state.bestFeas || full.obj > state.bestFeas.obj) {
      state.bestFeas = full;
    }
  }
  if (
    !state.bestRelax ||
    full.maxEiStar < state.bestRelax.maxEiStar - 1e-4 ||
    (Math.abs(full.maxEiStar - state.bestRelax.maxEiStar) <= 1e-4 && full.obj > state.bestRelax.obj)
  ) {
    state.bestRelax = full;
  }
}

function searchPattern(
  pattern: 'discrete' | 'brickwork',
  flexGeoms: RawGeom[],
  processCfg: ProcessConfig,
  clearance: number,
  umax: number,
  targetEiStar: number,
): { chosen: SearchCandidate | null; relaxedTarget: boolean; gapRelaxed: boolean } {
  const maxFlexOd = Math.max(...flexGeoms.map((g) => g.od));
  const thinWalled = flexGeoms.some((g) => g.od / g.wall > 14);
  // Longest span allowed by Eq. (1), L = 2·Lb + g ≤ sqrt(8c / u_max)
  const Lmax = umax > 1e-9 ? Math.sqrt((8 * clearance) / umax) : Infinity;
  const { minFeatureFloor, kCands, nCands, levelsCands } = processCfg;

  const alphaGrid = [4, 6, 8, 10, 12, 15, 18, 22, 26, 30];
  const betaDiscGrid = [5, 8, 11, 14, 16, 18, 20, 22, 25, 28];
  const betaBrickGrid = [-10, -5, 0, 5, 10, 15, 20, 25, 30];

  const runPass = (strictStrain: boolean, requireGapMin: boolean) => {
    const state = newSearchState();

    const levelsList = pattern === 'brickwork' ? [1] : levelsCands;
    for (const n of nCands) {
      for (const levels of levelsList) {
        for (const k of kCands) {
          if (k < minFeatureFloor * 0.9) continue;
          const hMin = k + minFeatureFloor;
          let hMax: number;
          if (pattern === 'discrete') {
            const gapReserve = requireGapMin ? 0.15 * maxFlexOd : 0;
            // 2·Lb + gapReserve ≤ Lmax  →  Lb = (levels − 1)·h + k ≤ (Lmax − gapReserve) / 2
            const hMaxGeom = ((Lmax - gapReserve) / 2 - k) / Math.max(1, levels - 1);
            if (!Number.isFinite(hMaxGeom)) {
              hMax = k + Math.max(0.5, 0.15 * maxFlexOd);
            } else {
              if (hMaxGeom < hMin) continue;
              hMax = Math.min(hMaxGeom, k + Math.max(0.5, 0.15 * maxFlexOd));
            }
          } else {
            hMax = k + Math.max(0.5, 0.18 * maxFlexOd);
          }

          const hSteps = 6;
          for (let ih = 0; ih < hSteps; ih++) {
            const h = hSteps > 1 ? hMin + ((hMax - hMin) * ih) / (hSteps - 1) : hMin;
            if (pattern === 'brickwork') {
              for (const beta of betaBrickGrid) {
                scoreAndTrack(
                  { n, levels: 1, k, h, alpha: 0, beta },
                  flexGeoms,
                  pattern,
                  clearance,
                  umax,
                  minFeatureFloor,
                  targetEiStar,
                  strictStrain,
                  false,
                  maxFlexOd,
                  thinWalled,
                  state,
                );
              }
            } else {
              const betas = n === 2 ? [0] : betaDiscGrid;
              for (const alpha of alphaGrid) {
                for (const beta of betas) {
                  scoreAndTrack(
                    { n, levels, k, h, alpha, beta },
                    flexGeoms,
                    pattern,
                    clearance,
                    umax,
                    minFeatureFloor,
                    targetEiStar,
                    strictStrain,
                    requireGapMin,
                    maxFlexOd,
                    thinWalled,
                    state,
                  );
                }
              }
            }
          }
        }
      }
    }
    preferFewerSlots(state);
    return state;
  };

  let gapRelaxed = false;
  let strictStrain = true;
  let state = runPass(true, pattern === 'discrete');
  if (!state.bestFeas && !state.bestRelax && pattern === 'discrete') {
    state = runPass(false, true);
    strictStrain = false;
  }
  if (!state.bestFeas && !state.bestRelax && pattern === 'discrete') {
    state = runPass(false, false);
    gapRelaxed = true;
  }
  if (!state.bestFeas && pattern === 'discrete' && strictStrain) {
    // Allow slightly more relaxed post strain if strict strain prevented reaching targetEiStar
    const softer = runPass(false, true);
    if (softer.bestFeas) {
      state = softer;
      strictStrain = false;
    } else if (!state.bestRelax && softer.bestRelax) {
      state = softer;
      strictStrain = false;
    }
  }

  let chosen = state.bestFeas ?? state.bestRelax;
  if (!chosen) return { chosen: null, relaxedTarget: true, gapRelaxed };

  // Local coordinate refinement around the winning candidate (step halving)
  // Refine the chosen pattern family only (n, levels, kerf fixed), from the chosen candidate.
  const refineState: SearchState = {
    bestFeas: state.bestFeas,
    bestRelax: state.bestRelax,
    feasible: state.bestFeas ? [state.bestFeas] : [],
  };
  let cur = chosen;
  let stepH = Math.max(0.02, 0.08 * cur.k);
  let stepA = 2.0;
  let stepB = 2.0;
  for (let round = 0; round < 3; round++) {
    const hCands = [Math.max(cur.k + minFeatureFloor, cur.h - stepH), cur.h, cur.h + stepH];
    const aCands =
      pattern === 'discrete'
        ? [clamp(cur.alpha - stepA, 2, 45), cur.alpha, clamp(cur.alpha + stepA, 2, 45)]
        : [0];
    const bCands =
      pattern === 'discrete' && cur.n === 2
        ? [0]
        : [
            clamp(cur.beta - stepB, pattern === 'brickwork' ? -20 : 0, 45),
            cur.beta,
            clamp(cur.beta + stepB, pattern === 'brickwork' ? -20 : 0, 45),
          ];
    for (const h of hCands) {
      for (const alpha of aCands) {
        for (const beta of bCands) {
          scoreAndTrack(
            {
              n: cur.n,
              levels: cur.levels,
              k: cur.k,
              h,
              alpha,
              beta,
            },
            flexGeoms,
            pattern,
            clearance,
            umax,
            minFeatureFloor,
            targetEiStar,
            strictStrain,
            pattern === 'discrete' && !gapRelaxed,
            maxFlexOd,
            thinWalled,
            refineState,
          );
        }
      }
    }
    preferFewerSlots(refineState);
    cur = refineState.bestFeas ?? refineState.bestRelax ?? cur;
    stepH *= 0.5;
    stepA *= 0.5;
    stepB *= 0.5;
  }

  chosen = refineState.bestFeas ?? refineState.bestRelax ?? cur;
  // Clean rounded values for UI / fabrication output
  const kClean = roundTo(chosen.k, 2);
  const hClean = roundTo(Math.max(kClean * 1.02, chosen.h), 2);
  const aClean = pattern === 'discrete' ? roundTo(chosen.alpha, 1) : 0;
  const bClean = pattern === 'discrete' && chosen.n === 2 ? 0 : roundTo(chosen.beta, 1);

  const verifyState = newSearchState();
  scoreAndTrack(
    { n: chosen.n, levels: chosen.levels, k: kClean, h: hClean, alpha: aClean, beta: bClean },
    flexGeoms,
    pattern,
    clearance,
    umax,
    minFeatureFloor,
    targetEiStar,
    false,
    false,
    maxFlexOd,
    thinWalled,
    verifyState,
  );
  const finalCand = verifyState.bestFeas ?? verifyState.bestRelax ?? {
    ...chosen,
    k: kClean,
    h: hClean,
    alpha: aClean,
    beta: bClean,
  };
  return { chosen: finalCand, relaxedTarget: !refineState.bestFeas, gapRelaxed };
}

/**
 * Automatically optimize transmission cut parameters for the given segment's
 * materials, tube diameters, wall thicknesses, clearance, and curvature limit.
 */
export function optimizeTransmission(
  cfg: SegmentConfig,
  materials: Material[],
  opts: TransmissionOptOptions = {},
): TransmissionOptResult {
  if (opts.pattern === 'planar') return optimizePlanar(cfg, materials, opts);
  const pattern: 'discrete' | 'brickwork' = opts.pattern ?? 'discrete';
  const inferred = inferTransmissionProcess(cfg, materials);
  const process: ResolvedProcess = !opts.process || opts.process === 'auto' ? inferred : opts.process;

  const curOuterPat = effectiveTransmissionPattern(cfg, 'outer');
  const curInnerPat = effectiveTransmissionPattern(cfg, 'inner');
  const bothSolid = curOuterPat === 'solid' && curInnerPat === 'solid';
  const flexOuter = bothSolid || curOuterPat !== 'solid';
  const flexInner = bothSolid || curInnerPat !== 'solid';

  const outerPattern: TransmissionPattern = flexOuter ? pattern : 'solid';
  const innerPatternOpt: TransmissionPattern | 'same' = flexInner
    ? flexOuter
      ? 'same'
      : pattern
    : 'solid';

  const matOuter = findMaterial(materials, cfg.outerTube.materialId);
  const matInner = findMaterial(materials, cfg.innerTube.materialId);
  const gOuter = makeRawGeom(cfg.outerTube, matOuter, cfg.safetyFactor);
  const gInner = makeRawGeom(cfg.innerTube, matInner, cfg.safetyFactor);

  const flexGeoms: RawGeom[] = [];
  if (flexOuter) flexGeoms.push(gOuter);
  if (flexInner) flexGeoms.push(gInner);

  const clearance = Math.max(0.02, (cfg.outerTube.od - 2 * cfg.outerTube.wall - cfg.innerTube.od) / 2);
  const umax = Math.max(1e-4, cfg.transmission.maxCurvature);
  const minFlexOd = Math.min(...flexGeoms.map((g) => g.od));
  const processCfg = getProcessConfig(process, minFlexOd);

  const targetEiStar =
    opts.targetEiStar != null && opts.targetEiStar > 0
      ? clamp(opts.targetEiStar, 1e-4, 0.9)
      : computeAutoTargetEiStar(cfg, materials, process, opts.hostEI);

  const notes: string[] = [];
  const { chosen, relaxedTarget, gapRelaxed } = searchPattern(
    pattern,
    flexGeoms,
    processCfg,
    clearance,
    umax,
    targetEiStar,
  );

  // Fallback patch if geometry is extremely tight and no candidate passed hard filters
  const fallbackPatch: Partial<TransmissionConfig> = {
    pattern: outerPattern,
    innerPattern: innerPatternOpt,
    cutsPerRev: process === 'laser' ? 6 : 4,
    kerf: processCfg.kCands[0],
    pitch: roundTo(processCfg.kCands[0] + processCfg.minFeatureFloor, 2),
    separationDeg: pattern === 'discrete' ? 6 : cfg.transmission.separationDeg,
    overlapDeg: 15,
    levels: pattern === 'discrete' ? (process === 'laser' ? 6 : 3) : 1,
    gap: 0,
    riffleDeg: GOLDEN_RIFFLE_DEG,
  };

  const patch: Partial<TransmissionConfig> = chosen
    ? {
        pattern: outerPattern,
        innerPattern: innerPatternOpt,
        cutsPerRev: chosen.n,
        kerf: chosen.k,
        pitch: chosen.h,
        separationDeg: pattern === 'discrete' ? chosen.alpha : cfg.transmission.separationDeg,
        overlapDeg: chosen.beta,
        levels: pattern === 'discrete' ? chosen.levels : Math.max(1, cfg.transmission.levels),
        gap: 0,
        riffleDeg: GOLDEN_RIFFLE_DEG,
      }
    : fallbackPatch;

  const patchedCfg: SegmentConfig = {
    ...cfg,
    transmission: {
      ...cfg.transmission,
      ...patch,
    },
  };
  const outer = estimateTransmissionStiffness(patchedCfg, 'outer', matOuter);
  const inner = estimateTransmissionStiffness(patchedCfg, 'inner', matInner);
  const primary = flexOuter ? outer : inner;
  const primaryLabel = flexOuter ? 'Outer' : 'Inner';

  let brickworkBaseline: TransmissionStiffness | undefined;
  if (pattern === 'discrete') {
    const bw = searchPattern('brickwork', flexGeoms, processCfg, clearance, umax, Math.max(primary.eiStar * 1.05, targetEiStar));
    if (bw.chosen) {
      const bwCfg: SegmentConfig = {
        ...cfg,
        transmission: {
          ...cfg.transmission,
          pattern: flexOuter ? 'brickwork' : 'solid',
          innerPattern: flexInner ? (flexOuter ? 'same' : 'brickwork') : 'solid',
          cutsPerRev: bw.chosen.n,
          kerf: bw.chosen.k,
          pitch: bw.chosen.h,
          overlapDeg: bw.chosen.beta,
        },
      };
      brickworkBaseline = estimateTransmissionStiffness(bwCfg, flexOuter ? 'outer' : 'inner', flexOuter ? matOuter : matInner);
    }
  }

  if (relaxedTarget) {
    notes.push(
      `Target EI* ≤ ${(targetEiStar * 100).toFixed(1)}% could not be met under ${process.toUpperCase()} feature/curvature constraints; ` +
        `selected the most flexible valid design (${primaryLabel} EI* ≈ ${(primary.eiStar * 100).toFixed(2)}%).`,
    );
  }
  if (gapRelaxed) {
    notes.push(
      'Solid inter-segment gap fell below 15% of tube OD due to the concentric curvature limit (Eq. 1).',
    );
  }
  const ribWarnLimit = primary.ribStrainLimit;
  if (primary.postStrain > primary.strainAllowable) {
    notes.push(
      `Estimated post strain (${(primary.postStrain * 100).toFixed(2)}%) exceeds allowable ${(primary.strainAllowable * 100).toFixed(2)}% at κ = ${(umax * 1000).toFixed(0)} 1/m.`,
    );
  }
  if (primary.ribStrain > ribWarnLimit) {
    notes.push(
      `Estimated rib bending strain (${(primary.ribStrain * 100).toFixed(2)}%) exceeds ${(ribWarnLimit * 100).toFixed(2)}% limit at κ = ${(umax * 1000).toFixed(0)} 1/m.`,
    );
  }

  const ratioPart =
    pattern === 'discrete' ? ` (${primary.decouplingRatio.toFixed(1)}× EI*)` : '';
  const vsBrick =
    brickworkBaseline && pattern === 'discrete' && brickworkBaseline.aeStar > 1e-6
      ? ` · ${(primary.aeStar / brickworkBaseline.aeStar).toFixed(1)}× AE* vs matched brickwork`
      : '';
  const summary =
    `${process.toUpperCase()} ${pattern}: ${primaryLabel} EI* ${(primary.eiStar * 100).toFixed(2)}% ` +
    `(target ≤ ${(targetEiStar * 100).toFixed(1)}%${relaxedTarget ? ', relaxed' : ''}), ` +
    `AE* ${(primary.aeStar * 100).toFixed(2)}%${ratioPart}, ` +
    `GJ* ${(primary.gjStar * 100).toFixed(1)}%${vsBrick}.`;

  return {
    patch,
    process,
    pattern,
    targetEiStar,
    relaxedTarget,
    outer,
    inner,
    brickworkBaseline,
    summary,
    notes,
  };
}

/** Default smallest planar post / ring by process, mm (laser posts under ≈0.3 mm burn). */
const PLANAR_MIN_FEATURE: Record<ResolvedProcess, number> = { laser: 0.4, sls: 0.6, fdm: 1.0 };
const PLANAR_MIN_GJ_STAR = 0.01;
const PLANAR_DEFAULT_AXIAL_LOAD = 10;

interface PlanarCandidate {
  pitch: number;
  windowLength: number;
  postWidth: number;
  stations: number;
  maxEi: number;
  minGj: number;
  minAe: number;
  maxStrain: number;
}

/**
 * Planar notch search: the fewest notch stations along the transmission that keep every
 * flexible tube within its strain limit, let the windows close only beyond the required
 * curvature (25 % margin), fit the clearance, keep the posts from buckling (3× the axial
 * load), stay under the bending-stiffness target and keep GJ* above a floor. Ties go to
 * the stiffer axial/torsional design (GJ* + 3·AE*, Dang et al. Eq. 3).
 */
function optimizePlanar(
  cfg: SegmentConfig,
  materials: Material[],
  opts: TransmissionOptOptions,
): TransmissionOptResult {
  const inferred = inferTransmissionProcess(cfg, materials);
  const process: ResolvedProcess = !opts.process || opts.process === 'auto' ? inferred : opts.process;
  const curOuterPat = effectiveTransmissionPattern(cfg, 'outer');
  const curInnerPat = effectiveTransmissionPattern(cfg, 'inner');
  const bothSolid = curOuterPat === 'solid' && curInnerPat === 'solid';
  const flexOuter = bothSolid || curOuterPat !== 'solid';
  const flexInner = bothSolid || curInnerPat !== 'solid';
  const matOuter = findMaterial(materials, cfg.outerTube.materialId);
  const matInner = findMaterial(materials, cfg.innerTube.materialId);
  const gOuter = makeRawGeom(cfg.outerTube, matOuter, cfg.safetyFactor);
  const gInner = makeRawGeom(cfg.innerTube, matInner, cfg.safetyFactor);
  const flexGeoms: RawGeom[] = [];
  if (flexOuter) flexGeoms.push(gOuter);
  if (flexInner) flexGeoms.push(gInner);

  const clearance = Math.max(0.02, (cfg.outerTube.od - 2 * cfg.outerTube.wall - cfg.innerTube.od) / 2);
  const umax = Math.max(1e-4, cfg.transmission.maxCurvature);
  const planesDeg = opts.planesDeg && opts.planesDeg.length ? opts.planesDeg : cfg.transmission.planar.planesDeg;
  const planesRad = (planesDeg.length ? planesDeg : [0]).map((d) => d * DEG);
  const m = planesRad.length;
  const postMin = Math.max(0.05, opts.minFeature ?? PLANAR_MIN_FEATURE[process]);
  const ringMin = Math.max(postMin, process === 'laser' ? 0.8 : process === 'sls' ? 1.0 : 1.5);
  const minGj = Math.max(0, opts.minGjStar ?? PLANAR_MIN_GJ_STAR);
  const axialLoad = Math.max(0, opts.axialLoad ?? PLANAR_DEFAULT_AXIAL_LOAD);
  const targetEiStar =
    opts.targetEiStar != null && opts.targetEiStar > 0
      ? clamp(opts.targetEiStar, 1e-5, 0.9)
      : computeAutoTargetEiStar(cfg, materials, process, opts.hostEI);
  const T = Math.max(0, cfg.transmission.length);
  const strainCap = (g: RawGeom) => 0.9 * g.strainAllowable;

  const stationsFor = (p: number, Ln: number) => {
    const margin = Math.max(0.5, (p - Ln) / 2);
    const usable = (T > 0 ? T : 100) - 2 * margin;
    return usable + 1e-9 >= Ln ? Math.floor((usable - Ln + 1e-9) / p) + 1 : 0;
  };

  // Hard limits: strain, closure margin, clearance, buckling. Soft: EI target, GJ floor.
  let best: PlanarCandidate | null = null; // meets everything
  let bestNoGj: PlanarCandidate | null = null; // meets all but the GJ floor: most torsion
  let bestNoEi: PlanarCandidate | null = null; // meets hard limits only: lowest EI
  let bestAny: PlanarCandidate | null = null; // lowest strain overall
  const score = (c: PlanarCandidate) => c.minGj + 3 * c.minAe;
  const maxPost = Math.max(postMin, Math.min(...flexGeoms.map((g) => (g.Ro * Math.PI) / 3)));
  const rigidMax = Math.sqrt((8 * clearance) / umax);
  for (let w = postMin; w <= Math.min(maxPost, postMin + 1.5) + 1e-9; w += 0.05) {
    for (let Ln = 0.4; Ln <= 10 + 1e-9; Ln += 0.1) {
      for (let ring = ringMin; ring <= 12 + 1e-9; ring += 0.1) {
        const p = Ln + ring;
        if (m * p - Ln > rigidMax + 1e-9) break;
        const stations = stationsFor(p, Ln);
        if (stations < 1) continue;
        let maxEi = 0;
        let gjMin = Infinity;
        let aeMin = Infinity;
        let maxStrainRatio = 0;
        let hardOk = true;
        let valid = true;
        for (const g of flexGeoms) {
          const ev = evaluatePlanar(g, Ln, p, w, planesRad, clearance, umax);
          if (!ev) {
            valid = false;
            break;
          }
          maxStrainRatio = Math.max(maxStrainRatio, ev.postStrain / strainCap(g));
          if (ev.postStrain > strainCap(g)) hardOk = false;
          if (ev.slotClosureCurvature < 1.25 * umax) hardOk = false;
          if (ev.achievableCurvature < umax) hardOk = false;
          if (ev.bucklingLoad < 3 * axialLoad) hardOk = false;
          // posts narrow toward the bore in a radial laser cut: the floor applies everywhere
          if (ev.minFeature < postMin - 1e-9) hardOk = false;
          maxEi = Math.max(maxEi, ev.eiStar);
          gjMin = Math.min(gjMin, ev.gjStar);
          aeMin = Math.min(aeMin, ev.aeStar);
        }
        if (!valid) continue;
        const cand: PlanarCandidate = {
          pitch: roundTo(p, 2),
          windowLength: roundTo(Ln, 2),
          postWidth: roundTo(w, 2),
          stations,
          maxEi,
          minGj: gjMin,
          minAe: aeMin,
          maxStrain: maxStrainRatio,
        };
        if (!bestAny || cand.maxStrain < bestAny.maxStrain) bestAny = cand;
        if (!hardOk) continue;
        if (!bestNoEi || cand.maxEi < bestNoEi.maxEi) bestNoEi = cand;
        if (cand.maxEi > targetEiStar) continue;
        if (!bestNoGj || cand.minGj > bestNoGj.minGj) bestNoGj = cand;
        if (cand.minGj < minGj) continue;
        if (!best || cand.stations < best.stations || (cand.stations === best.stations && score(cand) > score(best))) {
          best = cand;
        }
      }
    }
  }

  const notes: string[] = [];
  const chosen = best ?? bestNoGj ?? bestNoEi ?? bestAny;
  const relaxedTarget = !best;
  if (!best && bestNoGj) {
    notes.push(
      `No planar design reached GJ* ≥ ${(minGj * 100).toFixed(1)} % within the bending target; chose the most torsionally stiff one.`,
    );
  } else if (!best && !bestNoGj && bestNoEi) {
    notes.push(
      `In-plane EI* ≤ ${(targetEiStar * 100).toFixed(2)} % could not be met with posts ≥ ${postMin.toFixed(2)} mm; chose the most flexible valid design.`,
    );
  } else if (!best && !bestNoEi) {
    notes.push(
      'No planar design met the strain, closure, clearance and buckling limits; chose the lowest-strain design. ' +
        'Reduce the required curvature or the minimum post width.',
    );
  }
  if (!opts.planesDeg || !opts.planesDeg.length) {
    notes.push('No upstream bending section was found; check the bend plane by hand.');
  }

  const planar = chosen
    ? { pitch: chosen.pitch, windowLength: chosen.windowLength, postWidth: chosen.postWidth, planesDeg: [...planesDeg] }
    : { ...cfg.transmission.planar, planesDeg: [...planesDeg] };
  const patch: Partial<TransmissionConfig> = {
    pattern: flexOuter ? 'planar' : 'solid',
    innerPattern: flexInner ? (flexOuter ? 'same' : 'planar') : 'solid',
    planar,
  };
  const patchedCfg: SegmentConfig = { ...cfg, transmission: { ...cfg.transmission, ...patch } };
  const outer = estimateTransmissionStiffness(patchedCfg, 'outer', matOuter);
  const inner = estimateTransmissionStiffness(patchedCfg, 'inner', matInner);
  const primary = flexOuter ? outer : inner;
  const primaryLabel = flexOuter ? 'Outer' : 'Inner';
  if (primary.postStrain > primary.strainAllowable) {
    notes.push(
      `Estimated post strain (${(primary.postStrain * 100).toFixed(2)}%) exceeds allowable ${(primary.strainAllowable * 100).toFixed(2)}% at κ = ${(umax * 1000).toFixed(0)} 1/m.`,
    );
  }
  const stations = chosen?.stations ?? 0;
  const summary =
    `${process.toUpperCase()} planar: ${stations} notch pairs per tube (${2 * stations} windows), ` +
    `posts ${planar.postWidth.toFixed(2)} mm × ${planar.windowLength.toFixed(1)} mm every ${planar.pitch.toFixed(1)} mm. ` +
    `${primaryLabel} in-plane EI* ${(primary.eiStar * 100).toFixed(3)}% (target ≤ ${(targetEiStar * 100).toFixed(2)}%${relaxedTarget ? ', relaxed' : ''}), ` +
    `AE* ${(primary.aeStar * 100).toFixed(1)}%, GJ* ${(primary.gjStar * 100).toFixed(2)}%, ` +
    `post strain ${(primary.postStrain * 100).toFixed(2)}%.`;

  return {
    patch,
    process,
    pattern: 'planar',
    targetEiStar,
    relaxedTarget,
    outer,
    inner,
    summary,
    notes,
  };
}
