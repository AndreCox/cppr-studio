import type { SegmentConfig, SegmentResult } from '../types';
import { resolveTipFeature } from './tipFeature';

/** Solid tube between the transmission and the first notch, mm. */
export function leadInLength(res: Pick<SegmentResult, 'notches'>): number {
  return Math.min(3, Math.max(0.5, (res.notches[0]?.c ?? 1) / 2));
}

/**
 * Length of tube a downstream segment has to pass through in this segment: its bending
 * section plus its tip collar (as in the STEP assembly, where the next segment's active
 * section starts just past this segment's tip).
 */
export function upstreamSpan(cfg: SegmentConfig, res: Pick<SegmentResult, 'activeTubeLength'>): number {
  const outer = { od: cfg.outerTube.od, id: cfg.outerTube.od - 2 * cfg.outerTube.wall };
  return res.activeTubeLength + (resolveTipFeature(cfg.tipFeature, outer)?.extension ?? 0);
}

/** Distance along the tubes from the robot base (z = 0) to this segment's bending section, mm. */
export function baseOffset(res: Pick<SegmentResult, 'baseOffset'>): number {
  return Math.max(0, res.baseOffset ?? 0);
}

export interface ProximalLayout {
  /** Solid tube from each tube's proximal end to the start of its transmission, mm */
  outer: number;
  inner: number;
  /** Distance from the robot base to this segment's bending section (upstream bending length), mm */
  baseOffset: number;
  /**
   * How far the transmission pattern starts behind the robot base, mm (transmission + lead-in
   * − base offset). Positive: the pattern reaches past the base by that much, which is what
   * a push/pull stroke slides into the upstream section. Negative: it stops short of the base.
   */
  txBehindBase: number;
  /** Base mode: the transmission runs past this tube's proximal end, so it was cut short there */
  overrun: { outer: boolean; inner: boolean };
}

/**
 * Where each tube's proximal end sits. With `extensionFrom: 'base'` the Outer/Inner extensions
 * are distances from the robot base (z = 0) back to the proximal tube ends, so changing the
 * transmission length moves the pattern but not the tube ends (or a mounting hole in them).
 * Otherwise (`'tube'`, the default) they are solid lengths behind the transmission.
 */
export function proximalLayout(cfg: SegmentConfig, res: Pick<SegmentResult, 'notches' | 'baseOffset'>): ProximalLayout {
  const T = Math.max(0, cfg.transmission.length);
  const leadIn = leadInLength(res);
  const U = baseOffset(res);
  const txBehindBase = T + leadIn - U;
  if (cfg.extensionFrom === 'base') {
    const o = Math.max(0, cfg.outerExtension || 0) - txBehindBase;
    const i = Math.max(0, cfg.innerExtension || 0) - txBehindBase;
    return {
      outer: Math.max(0, o),
      inner: Math.max(0, i),
      baseOffset: U,
      txBehindBase,
      overrun: { outer: o < -1e-6, inner: i < -1e-6 },
    };
  }
  const c = cfg.transmission.coupler;
  const solid = c?.enabled ? Math.max(0, c.length) : 0;
  return {
    outer: Math.max(0, cfg.outerExtension || 0) + (c?.tubes !== 'inner' ? solid : 0),
    inner: Math.max(0, cfg.innerExtension || 0) + (c?.tubes !== 'outer' ? solid : 0),
    baseOffset: U,
    txBehindBase,
    overrun: { outer: false, inner: false },
  };
}

/**
 * The extension values for the other reference that keep every tube end where it is
 * (switching from tube-end to base reference folds a legacy coupler into the extensions).
 */
export function convertExtensions(
  cfg: SegmentConfig,
  res: Pick<SegmentResult, 'notches' | 'baseOffset'>,
  to: 'tube' | 'base',
): { outerExtension: number; innerExtension: number } {
  const lay = proximalLayout(cfg, res);
  if (to === 'tube') return { outerExtension: round(lay.outer), innerExtension: round(lay.inner) };
  return {
    outerExtension: round(Math.max(0, lay.outer + lay.txBehindBase)),
    innerExtension: round(Math.max(0, lay.inner + lay.txBehindBase)),
  };
}

const round = (v: number) => Math.round(v * 1000) / 1000;
