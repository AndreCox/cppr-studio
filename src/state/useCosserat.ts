import { useEffect, useState } from 'react';
import type { Project, RobotResult } from '../core/types';
import { solveCosserat, type CosseratResult } from '../core/cosserat/solver';
import { solveTipStiffness, type TipForce, type TipStiffnessResult } from '../core/cosserat/stiffness';

export type CosseratPhysicsMode = 'analytic' | 'cosserat2d' | 'cosserat3d';

export function useCosseratPreview(
  project: Project,
  result: RobotResult,
  opts: {
    enabled: boolean;
    fraction: number;
    planar: boolean;
    gravity: boolean;
  },
) {
  const [cosserat, setCosserat] = useState<CosseratResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const { enabled, fraction, planar, gravity } = opts;

  useEffect(() => {
    if (!enabled) {
      setCosserat(null);
      setError(null);
      setPending(false);
      return;
    }
    if (!result.ok) {
      setCosserat(null);
      setPending(false);
      setError('Resolve segment errors before running the Cosserat solver.');
      return;
    }
    let cancelled = false;
    setPending(true);
    setError(null);
    const delay = planar ? 280 : 380;
    const timer = window.setTimeout(() => {
      solveCosserat(project, result, {
        fraction,
        gravityEnabled: !planar && gravity,
        planar,
      })
        .then((solved) => {
          if (cancelled) return;
          setCosserat(solved);
          setPending(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setCosserat(null);
          setPending(false);
          setError(err instanceof Error ? err.message : String(err));
        });
    }, delay);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, project, result, fraction, planar, gravity]);

  return { cosserat, error, pending };
}

export function useTipStiffness(
  project: Project,
  result: RobotResult,
  opts: {
    enabled: boolean;
    fraction: number;
    force: TipForce;
    plan2d: boolean;
    gravityEnabled: boolean;
  },
) {
  const [stiffness, setStiffness] = useState<TipStiffnessResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const { enabled, fraction, force, plan2d, gravityEnabled } = opts;

  useEffect(() => {
    if (!enabled) return;
    if (!result.ok) {
      setStiffness(null);
      setPending(false);
      setError('Resolve segment errors before solving tip stiffness.');
      return;
    }
    let cancelled = false;
    setPending(true);
    setError(null);
    const timer = window.setTimeout(() => {
      solveTipStiffness(project, result, {
        fraction,
        force,
        plan2d,
        gravityEnabled: !plan2d && gravityEnabled,
      })
        .then((solved) => {
          if (cancelled) return;
          setStiffness(solved);
          setPending(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setStiffness(null);
          setPending(false);
          setError(err instanceof Error ? err.message : String(err));
        });
    }, 220);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [enabled, project, result, fraction, force, plan2d, gravityEnabled]);

  return { stiffness, error, pending };
}
