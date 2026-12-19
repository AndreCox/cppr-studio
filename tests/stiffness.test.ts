import { describe, expect, it } from 'vitest';
import { coplanarPlaneRollDeg, projectTipForce, tipForceUnit, tipForceVector } from '../src/core/cosserat/stiffness';

describe('tip force directions', () => {
  it('maps azimuth and elevation to a unit world vector', () => {
    const x = tipForceUnit({ azimuthDeg: 0, elevationDeg: 0 });
    expect(x[0]).toBeCloseTo(1, 9);
    expect(x[1]).toBeCloseTo(0, 9);
    expect(x[2]).toBeCloseTo(0, 9);
    const y = tipForceUnit({ azimuthDeg: 90, elevationDeg: 0 });
    expect(y[0]).toBeCloseTo(0, 9);
    expect(y[1]).toBeCloseTo(1, 9);
    const z = tipForceUnit({ azimuthDeg: 0, elevationDeg: 90 });
    expect(z[2]).toBeCloseTo(1, 9);
  });

  it('scales the unit direction by the force magnitude', () => {
    const v = tipForceVector({ magnitude: 0.25, azimuthDeg: 90, elevationDeg: 0 });
    expect(v[0]).toBeCloseTo(0, 9);
    expect(v[1]).toBeCloseTo(0.25, 9);
    expect(v[2]).toBeCloseTo(0, 9);
  });
});

describe('planar tip force projection', () => {
  it('projects off-plane forces onto X-Z without renormalizing magnitude', () => {
    const projected = projectTipForce({ magnitude: 2, azimuthDeg: 60, elevationDeg: 0 }, true);
    expect(projected.inPlaneScale).toBeCloseTo(0.5, 9);
    expect(projected.appliedMagnitude).toBeCloseTo(1, 9);
    expect(projected.forceVector[0]).toBeCloseTo(1, 9);
    expect(projected.forceVector[1]).toBeCloseTo(0, 9);
    expect(projected.forceVector[2]).toBeCloseTo(0, 9);
    expect(projected.forceUnit[0]).toBeCloseTo(1, 9);
    expect(projected.forceUnit[1]).toBeCloseTo(0, 9);
    expect(projected.forceUnit[2]).toBeCloseTo(0, 9);
  });

  it('preserves both X and Z components scaled by cos(theta) for oblique forces', () => {
    const f = { magnitude: 1.5, azimuthDeg: 45, elevationDeg: 45 };
    const raw = tipForceUnit(f);
    const projected = projectTipForce(f, true);
    expect(projected.forceVector[0]).toBeCloseTo(raw[0] * f.magnitude, 9);
    expect(projected.forceVector[1]).toBe(0);
    expect(projected.forceVector[2]).toBeCloseTo(raw[2] * f.magnitude, 9);
    expect(projected.appliedMagnitude).toBeCloseTo(Math.hypot(raw[0], raw[2]) * f.magnitude, 9);
    expect(projected.appliedMagnitude).toBeLessThan(f.magnitude);
  });

  it('handles purely out-of-plane forces cleanly with zero applied magnitude', () => {
    const projected = projectTipForce({ magnitude: 1, azimuthDeg: 90, elevationDeg: 0 }, true);
    expect(projected.inPlaneScale).toBe(0);
    expect(projected.appliedMagnitude).toBe(0);
    expect(projected.forceUnit).toEqual([0, 0, 0]);
    expect(projected.forceVector).toEqual([0, 0, 0]);
  });

  it('keeps the full 3D force vector when plan2d is false', () => {
    const projected = projectTipForce({ magnitude: 2, azimuthDeg: 60, elevationDeg: 0 }, false);
    expect(projected.inPlaneScale).toBeCloseTo(1, 9);
    expect(projected.appliedMagnitude).toBeCloseTo(2, 9);
    expect(projected.forceVector[0]).toBeCloseTo(1, 9);
    expect(projected.forceVector[1]).toBeCloseTo(Math.sqrt(3), 9);
    expect(projected.forceVector[2]).toBeCloseTo(0, 9);
  });
});

describe('common bending plane of a segment chain', () => {
  // Segment rolls compose relatively (robot.ts: Q · rotZ(roll)), so the chain is
  // coplanar exactly when every roll after the first is a multiple of 180°.
  it('uses the first roll as the plane and accepts 0°/180° relative rolls', () => {
    expect(coplanarPlaneRollDeg([])).toBe(0);
    expect(coplanarPlaneRollDeg([30])).toBe(30);
    expect(coplanarPlaneRollDeg([30, 0])).toBe(30);
    expect(coplanarPlaneRollDeg([30, 180, -180, 360])).toBe(30);
  });

  it('rejects chains whose relative rolls tilt the plane', () => {
    // 30° then 30° more puts the second segment in the 60° plane
    expect(coplanarPlaneRollDeg([30, 30])).toBeNull();
    expect(coplanarPlaneRollDeg([0, 90])).toBeNull();
  });
});
