import type {
  Material,
  SegmentConfig,
  TransmissionConfig,
  TransmissionPattern,
  TubeSpec,
} from '../types';
import { findMaterial } from '../materials';
import { effectiveTransmissionPattern } from './transmission';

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
}

export interface TransmissionOptOptions {
  process?: TransmissionProcess;
  pattern?: 'discrete' | 'brickwork';
  /** Explicit max EI* target as a fraction (0..1, e.g. 0.02 = 2%). null/0 = auto. */
  targetEiStar?: number | null;
  /** Optional proximal segment bending stiffness (N·mm²) for multi-segment distal pairs. */
  hostEI?: number | null;
}

export interface TransmissionOptResult {
  patch: Partial<TransmissionConfig>;
  process: ResolvedProcess;
  pattern: 'discrete' | 'brickwork';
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
