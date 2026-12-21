/**
 * Core data model for CPPR Studio.
 *
 * Conventions (all lengths in millimetres unless a field says otherwise):
 *  - The robot axis at rest is +Z.
 *  - Bending happens in the local X–Z plane. Positive curvature bends the
 *    centreline toward +X (the inner tube backbone side).
 *  - Curvature kappa [1/mm], actuation q [mm] (positive = pulling the inner tube).
 *  - Elastic modulus E [MPa = N/mm^2], strain [-] (not %).
 */

export type CutType = 'chord' | 'radial';

export interface Material {
  id: string;
  name: string;
  /** Young's modulus, MPa */
  E: number;
  /** Poisson's ratio (used for torsional stiffness estimates) */
  nu: number;
  /** Maximum usable tensile strain, fraction (0.02 = 2 %) */
  strainLimit: number;
  /** Density, g/cm^3 */
  density: number;
  color: string;
  /** Short source/note shown in the material picker */
  note?: string;
}

export interface TubeSpec {
  /** Outer diameter, mm */
  od: number;
  /** Wall thickness, mm */
  wall: number;
  materialId: string;
}

/**
 * Diametric cross-pin hole near the proximal end of the transmission tube(s), for mounting
 * the shaft in a gearbox or drive coupling. It sits in the solid tube before the first cut;
 * unlike the tip pin it adds no length.
 */
export interface BaseHoleConfig {
  enabled: boolean;
  /** Which tube(s) get the hole */
  tubes: 'outer' | 'inner' | 'both';
  /** Hole diameter, mm */
  holeDiameter: number;
  /** Outer tube: hole centre distance from its proximal end, mm */
  holeDistance: number;
  /** Inner tube: hole centre distance from its proximal end, mm */
  innerHoleDistance: number;
  /** Clocking angle of the hole around the tube, deg (same convention as the tip pin) */
  angleDeg: number;
}

export interface TipFeatureConfig {
  /** Add a short solid-wall tube extension and cross-pin hole at the distal tips */
  enabled: boolean;
  /** Axial extension added to both tubes beyond the active tip, mm */
  extension: number;
  /** Cross-hole diameter, mm (1.75 mm filament needs ~2.0 mm) */
  holeDiameter: number;
  /** Hole centre distance from the final tip, mm */
  holeDistance: number;
  /** Clocking angle of the hole around the tube, deg */
  angleDeg: number;
}

/**
 * Transmission patterns. 'cardan_oval' is a monolithic Cardan (universal-joint) shaft: rings
 * of two opposing rounded (stadium) cutouts that leave two flexure hinges 180° apart,
 * each ring rotated by the riffle angle (90° by default) from the last.
 */
export type TransmissionPattern = 'solid' | 'brickwork' | 'discrete' | 'planar' | 'cardan_oval';

/**
 * Planar transmission notches: pairs of large opposing windows that leave two thin
 * axial posts on the neutral axis. The tube bends easily in one plane (the plane of
 * the upstream section it runs through) and stays stiff axially and out of plane,
 * with a few large cuts instead of hundreds of slots.
 */
export interface PlanarTransmission {
  /** Axial spacing between notch pairs, mm */
  pitch: number;
  /** Axial length of each window (the flexure post length), mm */
  windowLength: number;
  /** Width of each of the two posts, measured on the outer surface, mm */
  postWidth: number;
  /**
   * Bending-plane angle(s) in this section's tube frame, deg. Windows are centred on
   * θ and θ + 180°. With several planes, successive notch pairs cycle through them.
   */
  planesDeg: number[];
}

export interface TransmissionCoupler {
  /** Add a solid proximal end section to the selected tube(s). */
  enabled: boolean;
  /** Which tube(s) receive the solid end section. */
  tubes: 'outer' | 'inner' | 'both';
  /** Solid length added at the proximal end, after the transmission, mm. */
  length: number;
}

export interface TransmissionConfig {
  /** Length of un-notched transmission tube behind the active section, mm */
  length: number;
  /** Solid proximal end section added to the selected tube(s). */
  coupler: TransmissionCoupler;
  /** Pattern on the outer tube's transmission */
  pattern: TransmissionPattern;
  /** Pattern on the inner tube's transmission ('same' follows the outer pattern) */
  innerPattern: TransmissionPattern | 'same';
  /** Cuts per revolution */
  cutsPerRev: number;
  /** Kerf, mm */
  kerf: number;
  /** Axial pitch between cuts within a bending segment, mm */
  pitch: number;
  /** Separation angle for the discrete pattern (deg) */
  separationDeg: number;
  /** Overlap angle (deg) */
  overlapDeg: number;
  /** Number of levels per discrete bending segment */
  levels: number;
  /** Axial gap between discrete bending segments, mm (0 = auto from curvature limit) */
  gap: number;
  /** Riffle angle between successive discrete segments (deg) */
  riffleDeg: number;
  /** Largest curvature the transmission must accommodate, 1/mm */
  maxCurvature: number;
  /**
   * Size maxCurvature from the upstream sections' peak notch curvature (with a margin) instead of
   * the typed value. Missing = true. Has no effect on the first enabled segment (nothing upstream).
   */
  maxCurvatureAuto?: boolean;
  /**
   * Orthogonal-oval cutouts: fillet radius of the cutout corners on the unrolled outer
   * surface, mm. 0 = auto (kerf / 2, a full stadium). Always clamped to kerf / 2 and half
   * the cutout arc length.
   */
  cornerRadius: number;
  /** Planar-notch pattern settings (used when a tube's pattern is 'planar') */
  planar: PlanarTransmission;
}

export type ShapePreset =
  | 'constant'
  | 'sCurve'
  | 'tipFirst'
  | 'baseFirst'
  | 'retroflex'
  | 'midBend'
  | 'straight';

export interface ShapeSpec {
  kind: 'preset' | 'waypoints';
  preset: ShapePreset;
  /** Peak centreline curvature magnitude used to scale the normalised profile, 1/mm */
  kappaMax: number;
  /** Catmull-Rom control points for custom shapes, normalised by active length (x,z) */
  waypoints: { x: number; z: number }[];
}

export interface CustomNotchSchedule {
  /** Per-notch outer cut depths gOuter, mm */
  gOuter: number[];
  /** Per-notch inner cut depths gInner, mm */
  gInner: number[];
  /** Design actuation displacement q, mm (positive = pull inner tube, negative = push) */
  qDesign: number;
  /** Outer notch axial length h, mm (defaults to activeLength * (1 - beta) / notches) */
  notchLength?: number;
  /** Rigid uncut length c, mm (defaults to activeLength * beta / notches) */
  uncutLength?: number;
  /** Per-notch heights h_j, mm, base to tip (overrides notchLength when it has one entry per notch) */
  notchLengths?: number[];
  /** Outer neutral-axis orientation angle, rad (0 or Math.PI; defaults to 0 = outer backbone +X) */
  phiOuter?: number;
}

export interface SegmentConfig {
  id: string;
  name: string;
  enabled: boolean;
  /** Rotation of this segment's bending plane about its base tangent, deg */
  rollDeg: number;
  /** Active (notched) centreline length L, mm */
  activeLength: number;
  /** Number of notches n */
  notches: number;
  /** Fraction of the centreline occupied by straight, rigid sections */
  beta: number;
  outerTube: TubeSpec;
  innerTube: TubeSpec;
  /** Extra solid length at the proximal end of the inner tube for hand actuation, mm */
  innerExtension: number;
  /** Extra solid length at the proximal end of the outer tube, joined to the transmission. */
  outerExtension: number;
  /**
   * What the Outer/Inner extensions measure. 'tube' (default): solid length behind the
   * transmission. 'base': distance from the robot base (z = 0) back to each proximal tube end,
   * so lengthening the transmission (e.g. for push/pull stroke) leaves the tube ends in place.
   */
  extensionFrom?: 'tube' | 'base';
  /** Optional tip collar with a diametric cross-pin hole at both distal tips */
  tipFeature: TipFeatureConfig;
  /** Optional mounting cross-pin hole near the proximal end of the transmission tube(s) */
  baseHole: BaseHoleConfig;
  cutType: CutType;
  shape: ShapeSpec;
  /** direct = curvature sampled from desired curve; sequential = paper's normal-error fit */
  fitMode: 'direct' | 'sequential';
  /** Material strain limit override, fraction. null = material value */
  strainLimitOverride: number | null;
  safetyFactor: number;
  /** Minimum remaining backbone width after the deepest cut, mm */
  minBackbone: number;
  /**
   * Fillet radius at the four corners of each active notch window on the unrolled outer
   * surface, mm (0 = sharp). Rounds the backbone roots, where bending stress peaks, and stops
   * the laser dwelling there. Clamped to half the notch length and half its arc width.
   */
  notchCornerRadius?: number;
  /** Hard cap on notch depth as a fraction of OD */
  maxDepthFrac: number;
  /** Remove the first notch from the model for negative actuation */
  firstNotchLockout: boolean;
  /** Minimum radial clearance between the two tubes, mm (used for validation) */
  minClearance: number;
  transmission: TransmissionConfig;
  customNotches?: CustomNotchSchedule;
  notes: string;
}

export interface ProjectSettings {
  /** Show a faint fan of actuation states in the 2D view */
  showActuationFan: boolean;
  /** Colour the actuated shape by strain */
  colourByStrain: boolean;
  /** Show fabrication warnings */
  strictFabrication: boolean;
  /** Print bed size for assembly layout, mm */
  bedWidth: number;
  bedHeight: number;
}

export interface Project {
  version: 1;
  name: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  segments: SegmentConfig[];
  /** Editable material library for this project */
  materials: Material[];
  settings: ProjectSettings;
}

/* ------------------------------------------------------------------ */
/* Results                                                             */
/* ------------------------------------------------------------------ */

export interface NotchResult {
  index: number;
  /** Notch centre position along the unactuated outer tube, mm (from the proximal end of the active section) */
  zCenter: number;
  /** Notch axial length h, mm */
  h: number;
  /** Curved centreline length over the notch, mm */
  l: number;
  /** Rigid length after the notch, mm */
  c: number;
  gOuter: number;
  gInner: number;
  gammaOuter: number;
  gammaInner: number;
  IOuter: number;
  IInner: number;
  EIOuter: number;
  EIInner: number;
  /** Signed notch orientation: outer neutral axis offset angle, rad (0 or PI) */
  phiOuter: number;
  phiInner: number;
  /** Desired / achieved centreline curvature, 1/mm (signed) */
  kappaTarget: number;
  kappaDesign: number;
  kappaOuter: number;
  kappaInner: number;
  d: number;
  /** Compliance constant d/(EI_o+EI_i), 1/(N mm) */
  alpha: number;
  /** Strain magnitudes at the four edges of the notch pair */
  strainOuterBackbone: number;
  strainOuterCut: number;
  strainInnerBackbone: number;
  strainInnerCut: number;
  strainMax: number;
  /** Utilisation of the allowable strain */
  strainUtilisation: number;
  /** Euler buckling margin: h / h_crit (<1 is safe) */
  bucklingRatio: number;
  /** 1/mm limit from notch self-interference */
  closureLimit: number;
  /** Design targets / flags */
  depthCapped: boolean;
  EIUnmatched: boolean;
  warnings: string[];
}

export interface Pose2D {
  x: number;
  z: number;
  /** tangent angle from +Z toward +X, rad */
  psi: number;
}

export interface ShapeSample extends Pose2D {
  s: number;
}

export interface ActuationState {
  /** Relative tube base displacement, mm (positive = pull inner tube) */
  q: number;
  /** Inner-tube tension, N */
  tau: number;
  /** Centreline curvatures actually produced, 1/mm (signed) */
  kappas: number[];
  /** Outer-tube neutral-axis curvatures (model unknowns), 1/mm */
  kappasOuter: number[];
  /** Model shape samples (dense) */
  shape: ShapeSample[];
  /** Arc-length span of each bending notch in this state */
  notchArcs: { index: number; sStart: number; sEnd: number; kappa: number }[];
  tip: Pose2D;
  /** Max strain over all notch pairs at this state */
  maxStrain: number;
  converged: boolean;
  note?: string;
}

export interface SegmentResult {
  segmentId: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
  info: string[];
  /** Desired centreline, arc-length sampled, mm in the segment's local frame */
  desiredShape: ShapeSample[];
  desiredKappa: { s: number; kappa: number }[];
  notches: NotchResult[];
  /** Shape at the design actuation */
  designState: ActuationState | null;
  /** Actuation sweep for previews */
  sweep: ActuationState[];
  /** Designed notch pairs for on-demand forward kinematics solves */
  notchPairs?: import('./model/mechanics').NotchPair[];
  firstNotchLockout?: boolean;
  qDesign: number;
  tauDesign: number;
  /** RMS shape error at the design state, normalised by active length */
  rmsError: number;
  tipError: number;
  /** Physical (unactuated) tube length including straight sections; not incl. transmission */
  activeTubeLength: number;
  /** Distance along the tubes from the robot base (z = 0) to this segment's bending section, mm (set by designProject) */
  baseOffset?: number;
  /** Max achievable centreline curvature for this geometry/limits, 1/mm */
  kappaCapacity: number | null;
  /** Mass of the two active tube pairs, g */
  mass: number;
  clearance: number;
  innerId: number;
  outerId: number;
  notchTable: NotchResult[];
}

export interface RobotResult {
  ok: boolean;
  segments: SegmentResult[];
  errors: string[];
  warnings: string[];
  info: string[];
  /** World-space 3D centreline polyline of the actuated robot */
  worldShape: [number, number, number][];
  /** Per-segment 3D polylines + tip frames for rendering */
  worldSegments: {
    segmentId: string;
    points: [number, number, number][];
    tip: [number, number, number];
    /** Base frame of the segment's active section (local +z is the tube axis). */
    base: { position: [number, number, number]; quaternion: [number, number, number, number] };
    frames: { position: [number, number, number]; quaternion: [number, number, number, number] }[];
    notches: { position: [number, number, number]; quaternion: [number, number, number, number]; h: number }[];
  }[];
  totalLength: number;
  dof: number;
}
