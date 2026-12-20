import { sectionProps } from '../geometry/section';
import type { SegmentConfig, SegmentResult, TubeSpec } from '../types';
import { norm2pi } from './build';
import { resolveBaseHole, resolveTipFeature } from './tipFeature';
import { transmissionDesign } from './transmission';

export interface CutRegion {
  /** unrolled circumferential coordinate, mm */
  u0: number;
  u1: number;
  z0: number;
  z1: number;
  kind: 'notch' | 'transmission';
  /** Corner fillet radius of the whole window, mm (absent/0 = sharp rectangle). */
  cornerRadius?: number;
  /**
   * Circumferential extent of the whole (unsplit) window in this piece's u frame, mm. A
   * rounded window split at the seam is drawn as the whole outline clipped to [u0, u1].
   */
  fullU0?: number;
  fullU1?: number;
}

/**
 * One cut window before it is split at the u = 0 / circumference seam. Machine
 * output with cylindrical interpolation (G07.1) can cut across the seam in one
 * pass, so it uses these instead of the seam-split `regions`.
 */
export interface PatternCut {
  /** unrolled circumferential centre, mm (any value; wraps around the tube) */
  uCenter: number;
  /** circumferential width, mm (≤ circumference) */
  width: number;
  z0: number;
  z1: number;
  kind: CutRegion['kind'];
  /** Corner fillet radius on the unrolled surface, mm (absent/0 = sharp rectangle). */
  cornerRadius?: number;
}

export interface PatternHole {
  /** unrolled circumferential centre, mm */
  u: number;
  z: number;
  diameter: number;
}

export interface PatternMeta {
  patternLength: number;
  gap: number;
  achievableCurvature: number;
  requiredCurvature: number;
  /** separate laser cuts: whole windows (not seam-split pieces) plus pin holes */
  cutCount: number;
  segments?: number;
  levels?: number;
  slotsPerRev?: number;
  slotAngleDeg?: number;
  postDeg?: number;
  bridgeDeg?: number;
  minFeature?: number;
  leadIn?: number;
}

export interface TubePattern {
  key: string;
  label: string;
  tube: 'outer' | 'inner';
  radius: number;
  circumference: number;
  length: number;
  activeStart: number;
  activeEnd: number;
  regions: CutRegion[];
  /** The same windows as `regions`, unsplit at the seam (for G-code). */
  cuts: PatternCut[];
  /** circular cross-pin holes (both 180° openings) */
  holes: PatternHole[];
  meta: PatternMeta;
  notes: string[];
}

const TAU = Math.PI * 2;

function tubeGeom(t: TubeSpec) {
  return { od: t.od, id: t.od - 2 * t.wall };
}

function wrapRegions(
  centerU: number,
  halfArc: number,
  circ: number,
  z0: number,
  z1: number,
  kind: CutRegion['kind'],
  cornerRadius = 0,
): CutRegion[] {
  const width = Math.min(circ, Math.max(0, 2 * halfArc));
  if (width <= 1e-6) return [];
  if (width >= circ - 1e-6) return [{ u0: 0, u1: circ, z0, z1, kind }];
  const start = ((centerU - width / 2) % circ + circ) % circ;
  const end = start + width;
  const round = cornerRadius > 1e-6 ? { cornerRadius } : {};
  if (end <= circ) return [{ u0: start, u1: end, z0, z1, kind, ...round, ...(cornerRadius > 1e-6 ? { fullU0: start, fullU1: end } : {}) }];
  return [
    { u0: start, u1: circ, z0, z1, kind, ...round, ...(cornerRadius > 1e-6 ? { fullU0: start, fullU1: end } : {}) },
    { u0: 0, u1: end - circ, z0, z1, kind, ...round, ...(cornerRadius > 1e-6 ? { fullU0: start - circ, fullU1: end - circ } : {}) },
  ].filter((r) => r.u1 - r.u0 > 1e-6);
}

/**
 * Closed outline of a rectangle [u0, u1] × [z0, z1] with corner fillets of radius r,
 * counter-clockwise, `segs` straight pieces per quarter arc.
 */
export function roundedRectOutline(
  u0: number,
  u1: number,
  z0: number,
  z1: number,
  r: number,
  segs = 12,
): { u: number; z: number }[] {
  const rr = Math.max(0, Math.min(r, (u1 - u0) / 2, (z1 - z0) / 2));
  if (rr <= 1e-9) return [{ u: u0, z: z0 }, { u: u1, z: z0 }, { u: u1, z: z1 }, { u: u0, z: z1 }];
  const pts: { u: number; z: number }[] = [];
  const corners: [number, number, number][] = [
    [u1 - rr, z0 + rr, -Math.PI / 2],
    [u1 - rr, z1 - rr, 0],
    [u0 + rr, z1 - rr, Math.PI / 2],
    [u0 + rr, z0 + rr, Math.PI],
  ];
  for (const [cu, cz, a0] of corners) {
    for (let i = 0; i <= segs; i++) {
      const a = a0 + (i / segs) * (Math.PI / 2);
      const p = { u: cu + rr * Math.cos(a), z: cz + rr * Math.sin(a) };
      const last = pts[pts.length - 1];
      if (!last || Math.hypot(p.u - last.u, p.z - last.z) > 1e-9) pts.push(p);
    }
  }
  return pts;
}

/** Outline of one (possibly seam-split) cut region on the unrolled surface. */
export function regionOutline(region: CutRegion): { u: number; z: number }[] {
  const r = region.cornerRadius ?? 0;
  if (!(r > 1e-6)) {
    return [
      { u: region.u0, z: region.z0 },
      { u: region.u1, z: region.z0 },
      { u: region.u1, z: region.z1 },
      { u: region.u0, z: region.z1 },
    ];
  }
  const f0 = region.fullU0 ?? region.u0;
  const f1 = region.fullU1 ?? region.u1;
  const whole = roundedRectOutline(f0, f1, region.z0, region.z1, r);
  if (f0 >= region.u0 - 1e-9 && f1 <= region.u1 + 1e-9) return whole;
  return clipPolyToStrip(whole, region.u0, region.u1);
}

/** Convert the shared transmission geometry into unrolled cut rectangles. */
function transmissionRegions(
  cfg: SegmentConfig,
  R: number,
  include: boolean,
  tube: 'outer' | 'inner',
  zOffset = 0,
): { regions: CutRegion[]; cuts: PatternCut[]; meta: PatternMeta; notes: string[] } {
  if (!include) {
    return {
      regions: [],
      cuts: [],
      meta: {
        patternLength: 0,
        gap: 0,
        achievableCurvature: 0,
        requiredCurvature: cfg.transmission.maxCurvature,
        cutCount: 0,
        slotsPerRev: 0,
        slotAngleDeg: 0,
        leadIn: 0,
      },
      notes: [],
    };
  }
  const design = transmissionDesign(cfg, tube);
  const circ = TAU * R;
  const regions: CutRegion[] = [];
  const cuts: PatternCut[] = [];
  for (const c of design.cuts) {
    const halfArc = (c.angleSpan / 2) * R;
    const rc = c.cornerRadius ?? 0;
    regions.push(...wrapRegions(c.angleCenter * R, halfArc, circ, c.z0 + zOffset, c.z1 + zOffset, 'transmission', rc));
    const width = Math.min(circ, Math.max(0, 2 * halfArc));
    if (width > 1e-6) {
      cuts.push({
        uCenter: c.angleCenter * R, width, z0: c.z0 + zOffset, z1: c.z1 + zOffset, kind: 'transmission',
        ...(rc > 1e-6 ? { cornerRadius: rc } : {}),
      });
    }
  }
  const m = design.meta;
  return {
    regions,
    cuts,
    meta: {
      patternLength: m.segments,
      gap: m.gap,
      achievableCurvature: m.achievableCurvature,
      requiredCurvature: m.requiredCurvature,
      cutCount: cuts.length,
      segments: m.segments,
      levels: m.levels,
      slotsPerRev: m.slotsPerRev,
      slotAngleDeg: m.slotAngleDeg,
      postDeg: m.postDeg,
      bridgeDeg: m.bridgeDeg,
      minFeature: m.minFeature,
      leadIn: m.leadIn,
    },
    notes: design.notes,
  };
}

export function buildLaserPatterns(cfg: SegmentConfig, res: SegmentResult, includeTransmission = true): TubePattern[] {
  const out: TubePattern[] = [];
  const leadIn = Math.min(3, Math.max(0.5, (res.notches[0]?.c ?? 1) / 2));
  const tubes: { tube: 'outer' | 'inner'; spec: TubeSpec; label: string; phi: (i: number) => number; g: (i: number) => number }[] = [
    {
      tube: 'outer',
      spec: cfg.outerTube,
      label: 'Outer tube',
      phi: (i) => res.notches[i].phiOuter,
      g: (i) => res.notches[i].gOuter,
    },
    {
      tube: 'inner',
      spec: cfg.innerTube,
      label: 'Inner tube',
      phi: (i) => res.notches[i].phiInner,
      g: (i) => res.notches[i].gInner,
    },
  ];

  for (const t of tubes) {
    const geom = tubeGeom(t.spec);
    const R = geom.od / 2;
    const circ = TAU * R;
    const coupler = cfg.transmission.coupler;
    const solidEnd = Math.max(0, coupler?.length ?? 0);
    const extension = (t.tube === 'inner' ? Math.max(0, cfg.innerExtension || 0) : Math.max(0, cfg.outerExtension || 0)) +
      (coupler?.enabled && (coupler.tubes === 'both' || coupler.tubes === t.tube) ? solidEnd : 0);
    const activeStart = cfg.transmission.length + leadIn + extension;
    const total = activeStart + res.activeTubeLength;
    const tipResolved = resolveTipFeature(cfg.tipFeature, geom, total);
    const tipExtension = tipResolved ? tipResolved.extension : 0;
    const regions: CutRegion[] = [];
    const notchCuts: PatternCut[] = [];
    res.notches.forEach((n, i) => {
      if (t.g(i) <= 1e-6) return;
      const sec = sectionProps(geom, cfg.cutType, t.g(i));
      const halfArc = R * sec.theta;
      const cutAngle = norm2pi(t.phi(i) - Math.PI);
      const z0 = activeStart + n.zCenter - n.h / 2;
      const z1 = z0 + n.h;
      const width = Math.min(circ, Math.max(0, 2 * halfArc));
      const rc = Math.min(Math.max(0, cfg.notchCornerRadius ?? 0), n.h / 2, width / 2);
      regions.push(...wrapRegions((cutAngle * R), halfArc, circ, z0, z1, 'notch', rc));
      if (width > 1e-6) {
        notchCuts.push({ uCenter: cutAngle * R, width, z0, z1, kind: 'notch', ...(rc > 1e-6 ? { cornerRadius: rc } : {}) });
      }
    });
    const tr = transmissionRegions(cfg, R, includeTransmission, t.tube, extension);
    const notes = [...tr.notes];
    const holes: PatternHole[] = [];
    if (tipResolved) {
      const holeZ = tipResolved.zH;
      const holeAngle = tipResolved.angleRad;
      for (const off of [0, Math.PI]) {
        holes.push({ u: norm2pi(holeAngle + off) * R, z: holeZ, diameter: tipResolved.holeDiameter });
      }
      notes.push(
        `Tip cross-pin: Ø${tipResolved.holeDiameter.toFixed(2)} mm hole ${tipResolved.holeDistance.toFixed(1)} mm from the ` +
          `extended tip, two openings 180° apart. Cut both openings on each tube.`,
      );
    }
    if (includeTransmission && cfg.baseHole?.enabled && (cfg.baseHole.tubes === 'both' || cfg.baseHole.tubes === t.tube)) {
      const firstCut = Math.min(
        ...tr.cuts.map((c) => c.z0),
        ...notchCuts.map((c) => c.z0),
        Infinity,
      );
      const base = resolveBaseHole(cfg, t.tube, firstCut, total);
      if (base) {
        for (const off of [0, Math.PI]) {
          holes.push({ u: norm2pi(base.angleRad + off) * R, z: base.zH, diameter: base.holeDiameter });
        }
        notes.push(
          `Mounting cross-pin: Ø${base.holeDiameter.toFixed(2)} mm hole ${base.holeDistance.toFixed(1)} mm from the proximal end, ` +
            'two openings 180° apart, for the gearbox / drive coupling.',
        );
      } else {
        notes.push(
          `Mounting cross-pin skipped on the ${t.tube} tube: the hole does not fit in the solid tube before the first cut ` +
            `(${Number.isFinite(firstCut) ? firstCut.toFixed(1) : '–'} mm from the proximal end). Lengthen the solid end or move the hole.`,
        );
      }
    }
    if (extension > 0) {
      notes.push(
        t.tube === 'inner'
          ? `Inner tube handle extension: ${extension.toFixed(0)} mm of solid tube at the proximal end for hand actuation. ` +
            'It is included in the complete inner STL and in this pattern (before the transmission slots). Align the distal tips when assembling.'
          : `Outer tube solid extension: ${extension.toFixed(0)} mm of solid tube at the proximal end, joined to the transmission. ` +
            'It is included in the complete outer STL and in this pattern (before the transmission slots).',
      );
    }
    if (includeTransmission && coupler?.enabled && coupler.length > 0 && (coupler.tubes === 'both' || coupler.tubes === t.tube)) {
      notes.push(
        `Solid proximal end section: ${coupler.length.toFixed(0)} mm of solid ${t.tube} tube added after the transmission. ` +
          'It is part of the complete tube and this pattern; no separate coupler part.',
      );
    }
    const all = [...tr.regions, ...regions].sort((a, b) => a.z0 - b.z0);
    out.push({
      key: `${cfg.id}-${t.tube}`,
      label: `${cfg.name} · ${t.label}`,
      tube: t.tube,
      radius: R,
      circumference: circ,
      length: total + tipExtension,
      activeStart,
      activeEnd: total,
      regions: all,
      cuts: [...tr.cuts, ...notchCuts].sort((a, b) => a.z0 - b.z0),
      holes,
      meta: { ...tr.meta, cutCount: tr.cuts.length + notchCuts.length + holes.length },
      notes,
    });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Layout + vector export                                              */
/* ------------------------------------------------------------------ */

export interface PatternPanel {
  pattern: TubePattern;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PatternLayout {
  width: number;
  height: number;
  panels: PatternPanel[];
  margin: number;
  headerHeight: number;
  gap: number;
}

export function layoutPatterns(patterns: TubePattern[], opts: { margin?: number; gap?: number; header?: number } = {}): PatternLayout {
  const margin = opts.margin ?? 12;
  const gap = opts.gap ?? 18;
  const headerHeight = opts.header ?? 34;
  const maxWidth = Math.max(80, ...patterns.map((p) => p.circumference));
  let y = margin + headerHeight;
  let height = y;
  const panels: PatternPanel[] = [];
  for (const p of patterns) {
    panels.push({ pattern: p, x: margin, y, width: p.circumference, height: p.length });
    y += p.length + gap + 14;
    height = y;
  }
  return {
    width: margin * 2 + maxWidth,
    height: height + margin - gap - 14 + 10,
    panels,
    margin,
    headerHeight,
    gap,
  };
}

/**
 * Number of separate laser cuts (pierces) for a tube: whole notch/slot windows
 * plus pin holes. `regions` can hold two pieces for one window that crosses
 * the u = 0 / 360° seam, so it is not a cut count.
 */
export function patternCutCount(pattern: TubePattern): number {
  return pattern.cuts.length + pattern.holes.length;
}

export function regionPath(region: CutRegion): string {
  if ((region.cornerRadius ?? 0) > 1e-6) {
    const pts = regionOutline(region);
    return pts.map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.u.toFixed(3)} ${pt.z.toFixed(3)}`).join(' ') + ' Z';
  }
  const w = region.u1 - region.u0;
  const h = region.z1 - region.z0;
  return `M ${region.u0.toFixed(3)} ${region.z0.toFixed(3)} h ${w.toFixed(3)} v ${h.toFixed(3)} h ${(-w).toFixed(3)} z`;
}

function clipPolyToStrip(pts: { u: number; z: number }[], uMin: number, uMax: number): { u: number; z: number }[] {
  const clipHalf = (poly: { u: number; z: number }[], keep: (p: { u: number; z: number }) => boolean, intersect: (a: { u: number; z: number }, b: { u: number; z: number }) => { u: number; z: number }) => {
    if (poly.length === 0) return [];
    const out: { u: number; z: number }[] = [];
    for (let i = 0; i < poly.length; i++) {
      const cur = poly[i];
      const prev = poly[(i + poly.length - 1) % poly.length];
      const curIn = keep(cur);
      const prevIn = keep(prev);
      if (curIn) {
        if (!prevIn) out.push(intersect(prev, cur));
        out.push(cur);
      } else if (prevIn) {
        out.push(intersect(prev, cur));
      }
    }
    return out;
  };
  let poly = clipHalf(
    pts,
    (p) => p.u >= uMin - 1e-9,
    (a, b) => {
      const t = (uMin - a.u) / (b.u - a.u || 1);
      return { u: uMin, z: a.z + t * (b.z - a.z) };
    },
  );
  poly = clipHalf(
    poly,
    (p) => p.u <= uMax + 1e-9,
    (a, b) => {
      const t = (uMax - a.u) / (b.u - a.u || 1);
      return { u: uMax, z: a.z + t * (b.z - a.z) };
    },
  );
  return poly;
}

/**
 * Exact unrolled cylinder–cylinder intersection curves for a cross-pin hole
 * of `diameter` through a tube of outer `radius`, wrapped across the u=0/circ seam.
 */
export function unrolledHolePolygons(
  hole: PatternHole,
  radius: number,
  circumference: number,
  steps = 48,
): { u: number; z: number }[][] {
  if (!(radius > 0) || !(hole.diameter > 0)) return [];
  const rEff = Math.min(hole.diameter / 2, radius * 0.999);
  const raw: { u: number; z: number }[] = [];
  for (let i = 0; i < steps; i++) {
    const a = (TAU * i) / steps;
    const y = rEff * Math.cos(a);
    const z = hole.z + rEff * Math.sin(a);
    const du = radius * Math.asin(Math.max(-1, Math.min(1, y / radius)));
    raw.push({ u: hole.u + du, z });
  }
  const out: { u: number; z: number }[][] = [];
  for (const shift of [-circumference, 0, circumference]) {
    const shifted = raw.map((p) => ({ u: p.u + shift, z: p.z }));
    const minU = Math.min(...shifted.map((p) => p.u));
    const maxU = Math.max(...shifted.map((p) => p.u));
    if (maxU <= 1e-6 || minU >= circumference - 1e-6) continue;
    const clipped = minU >= 0 && maxU <= circumference ? shifted : clipPolyToStrip(shifted, 0, circumference);
    if (clipped.length >= 3) out.push(clipped);
  }
  return out;
}

export function holePolygonsToSvgPaths(holes: PatternHole[], radius: number, circumference: number): string[] {
  const paths: string[] = [];
  for (const h of holes) {
    for (const poly of unrolledHolePolygons(h, radius, circumference)) {
      const d = poly.map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.u.toFixed(3)} ${pt.z.toFixed(3)}`).join(' ') + ' Z';
      paths.push(d);
    }
  }
  return paths;
}

export function patternToSvg(
  patterns: TubePattern[],
  title: string,
  subtitle: string,
): string {
  const layout = layoutPatterns(patterns);
  const { margin } = layout;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const body: string[] = [];
  body.push(`<rect x="0" y="0" width="${layout.width}" height="${layout.height}" fill="#ffffff"/>`);
  const titleText = title.length > 52 ? `${title.slice(0, 49)}…` : title;
  body.push(`<text x="${margin}" y="${margin + 6}" font-family="Helvetica, Arial, sans-serif" font-size="4.6" font-weight="bold" fill="#0f172a">${esc(titleText)}</text>`);
  body.push(`<text x="${margin}" y="${margin + 12}" font-family="Helvetica, Arial, sans-serif" font-size="2.6" fill="#475569">${esc(subtitle)} · unrolled pattern · 1 unit = 1 mm</text>`);
  body.push(`<text x="${margin}" y="${margin + 18}" font-family="Helvetica, Arial, sans-serif" font-size="2.2" fill="#64748b">Cut only the red CUT layer. The unrolled view is wrapped around the outer surface; the seam is at u = 0 / 360°.</text>`);
  for (const panel of layout.panels) {
    const p = panel.pattern;
    const { x, y, width, height } = panel;
    const g = (s: string) => s;
    body.push(`<g transform="translate(${x} ${y})">`);
    body.push(`<text x="0" y="-5" font-family="Helvetica, Arial, sans-serif" font-size="3.6" font-weight="bold" fill="#0f172a">${esc(p.label)} — ⌀${(p.radius * 2).toFixed(2)} mm, circumference ${p.circumference.toFixed(1)} mm, length ${p.length.toFixed(1)} mm</text>`);
    body.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="#f8fafc" stroke="#cbd5e1" stroke-width="0.15"/>`);
    // active region band
    body.push(`<rect x="0" y="${p.activeStart}" width="${width}" height="${Math.max(0.05, p.activeEnd - p.activeStart)}" fill="#fff7ed" opacity="0.85"/>`);
    // angle rulers
    for (let a = 0; a <= 360; a += 90) {
      const u = (a / 360) * width;
      body.push(`<line x1="${u}" y1="0" x2="${u}" y2="${height}" stroke="#e2e8f0" stroke-width="0.08" stroke-dasharray="1.2 1.2"/>`);
    }
    body.push(`<g class="cut-layer" fill="none" stroke="#ff0000" stroke-width="0.06" stroke-linejoin="miter">`);
    for (const r of p.regions) {
      body.push(`<path d="${regionPath(r)}" />`);
    }
    for (const d of holePolygonsToSvgPaths(p.holes, p.radius, p.circumference)) {
      body.push(`<path d="${d}" />`);
    }
    body.push('</g>');
    // z dimension
    body.push(`<line x1="-5" y1="0" x2="-5" y2="${height}" stroke="#94a3b8" stroke-width="0.12"/>`);
    body.push(`<text x="-6.5" y="${height / 2}" transform="rotate(-90 -6.5 ${height / 2})" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="2.6" fill="#64748b">z ${height.toFixed(0)} mm</text>`);
    body.push(`<text x="0" y="-1.4" font-family="Helvetica, Arial, sans-serif" font-size="2" fill="#94a3b8">u = 0°</text>`);
    body.push(`<text x="${width}" y="-1.4" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="2" fill="#94a3b8">360°</text>`);
    body.push(`</g>`);
    void g;
  }
  body.push(`<g font-family="Helvetica, Arial, sans-serif" font-size="2.8" fill="#475569">`);
  let ly = layout.height - margin + 2;
  body.push(`<text x="${margin}" y="${ly}">Legend: <tspan fill="#ff0000">CUT layer</tspan> (active notches, transmission slots, cross-pin holes) · shaded band = active (bending) section.</text>`);
  body.push(`<text x="${margin}" y="${ly + 4}">Cut only the red CUT layer. Rectangles are outlines on the unrolled outer surface; for radial-notch designs the laser cuts them through the wall. Chord (milled) designs need a 4-axis cut or printing.</text>`);
  body.push(`</g>`);
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="${layout.width}mm" height="${layout.height}mm" viewBox="0 0 ${layout.width} ${layout.height}">`,
    ...body,
    `</svg>`,
  ].join('\n');
}

export function patternToDxf(patterns: TubePattern[]): string {
  const layout = layoutPatterns(patterns);
  const lines: string[] = [];
  const p = (code: number, val: string | number) => {
    lines.push(String(code));
    lines.push(String(val));
  };
  p(0, 'SECTION'); p(2, 'HEADER');
  p(9, '$ACADVER'); p(1, 'AC1015');
  p(9, '$INSUNITS'); p(70, 4);
  p(9, '$EXTMIN'); p(10, 0); p(20, 0); p(30, 0);
  p(9, '$EXTMAX'); p(10, layout.width); p(20, layout.height); p(30, 0);
  p(0, 'ENDSEC');
  p(0, 'SECTION'); p(2, 'TABLES');
  p(0, 'TABLE'); p(2, 'LTYPE'); p(70, 1);
  p(0, 'LTYPE'); p(2, 'CONTINUOUS'); p(70, 0); p(3, 'Solid line'); p(72, 65); p(73, 0); p(40, 0.0);
  p(0, 'ENDTAB');
  p(0, 'TABLE'); p(2, 'LAYER'); p(70, 2);
  p(0, 'LAYER'); p(2, 'CUT'); p(70, 0); p(62, 1); p(6, 'CONTINUOUS');
  p(0, 'LAYER'); p(2, 'REF'); p(70, 0); p(62, 8); p(6, 'CONTINUOUS');
  p(0, 'ENDTAB');
  p(0, 'ENDSEC');
  p(0, 'SECTION'); p(2, 'ENTITIES');
  const emitPoly = (pts: { x: number; y: number }[], layer: string) => {
    if (pts.length < 3) return;
    p(0, 'LWPOLYLINE'); p(8, layer);
    p(90, pts.length);
    p(70, 1);
    for (const pt of pts) {
      p(10, pt.x.toFixed(4));
      p(20, (layout.height - pt.y).toFixed(4));
    }
  };
  const emitRect = (x0: number, y0: number, x1: number, y1: number, layer: string) => {
    emitPoly([{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }], layer);
  };
  for (const panel of layout.panels) {
    const { x, y, width, height } = panel;
    emitRect(x, y, x + width, y + height, 'REF');
    for (const r of panel.pattern.regions) {
      if ((r.cornerRadius ?? 0) > 1e-6) {
        emitPoly(regionOutline(r).map((pt) => ({ x: x + pt.u, y: y + pt.z })), 'CUT');
      } else {
        emitRect(x + r.u0, y + r.z0, x + r.u1, y + r.z1, 'CUT');
      }
    }
    for (const h of panel.pattern.holes) {
      for (const poly of unrolledHolePolygons(h, panel.pattern.radius, panel.pattern.circumference)) {
        emitPoly(poly.map((pt) => ({ x: x + pt.u, y: y + pt.z })), 'CUT');
      }
    }
  }
  p(0, 'ENDSEC');
  p(0, 'EOF');
  return lines.join('\n');
}
